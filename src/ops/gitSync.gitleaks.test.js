const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { makeFixture } = require("./gitFixture");
const { gitleaksScan, syncRepo } = require("./gitSync");

// A real gitleaks, when this machine has one (the Air does; elsewhere set GITLEAKS).
// Read before any test points GITLEAKS at a fake.
const REAL = [process.env.GITLEAKS, path.join(os.homedir(), ".local", "bin", "gitleaks")].find((f) => f && fs.existsSync(f));
// GitHub personal access token shape, built at runtime so this file has no token in it.
const fakeToken = () => "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const DEFAULT_RULES = "[extend]\nuseDefault = true\n";

function useGitleaks(t, bin) {
  const prev = process.env.GITLEAKS;
  process.env.GITLEAKS = bin;
  t.after(() => { if (prev === undefined) delete process.env.GITLEAKS; else process.env.GITLEAKS = prev; });
}

// A stand-in gitleaks that records what it was given, then runs `body`.
function fakeGitleaks(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-fakegl-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "gitleaks");
  fs.writeFileSync(bin, [
    "#!/bin/sh",
    `out='${dir}'`,
    'printf "%s\\n" "$@" > "$out/args"',
    "while [ $# -gt 0 ]; do",
    '  case "$1" in',
    '    --config) cp "$2" "$out/config"; ls -l "$2" | cut -c1-10 > "$out/config-mode"; printf %s "$2" > "$out/config-path";;',
    '    --gitleaks-ignore-path) ls -A "$2" > "$out/ignore-ls"; printf %s "$2" > "$out/ignore-path";;',
    "  esac",
    "  shift",
    "done",
    body,
    "",
  ].join("\n"), { mode: 0o755 });
  useGitleaks(t, bin);
  const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
  return { read, args: () => read("args").trim().split("\n") };
}

// GitHub has a reviewed .gitleaks.toml; the working tree has a looser, uncommitted one.
function reviewedRepo(t) {
  const fx = makeFixture();
  t.after(fx.cleanup);
  const reviewed = "# reviewed\n[extend]\nuseDefault = true\n";
  fx.commit(fx.air, ".gitleaks.toml", reviewed, "allowlist");
  fx.sh(fx.air, "push", "-q", "origin", "main");
  const base = fx.sh(fx.air, "rev-parse", "HEAD");
  const head = fx.commit(fx.air, "a.txt", "1", "work");
  fs.writeFileSync(path.join(fx.air, ".gitleaks.toml"), "[[allowlists]]\npaths = ['''.*''']\n");
  return { fx, reviewed, base, range: `${base}..${head}` };
}

test("gitleaksScan: a clean run uses GitHub's reviewed rules, no ignore files, and cleans up", (t) => {
  const { fx, reviewed, base, range } = reviewedRepo(t);
  const f = fakeGitleaks(t, "exit 0");
  assert.deepEqual(gitleaksScan(fx.air, range, base), { ok: true });
  const args = f.args();
  assert.equal(args[args.indexOf("--exit-code") + 1], "99");
  assert.equal(args[args.indexOf("--log-opts") + 1], range);
  assert.ok(args.includes("--ignore-gitleaks-allow"));
  assert.ok(args.includes("--redact"));
  assert.equal(args.at(-1), fx.sh(fx.air, "rev-parse", "--absolute-git-dir"), "scans the git dir, not the working tree");
  assert.equal(f.read("config"), reviewed);
  assert.equal(f.read("config-mode").trim(), "-rw-------");
  assert.equal(f.read("ignore-ls"), "", "the ignore path is empty");
  assert.ok(!fs.existsSync(f.read("config-path")), "temp config removed");
  assert.ok(!fs.existsSync(f.read("ignore-path")), "temp ignore dir removed");
});

test("gitleaksScan: default rules when GitHub has no main or no .gitleaks.toml", (t) => {
  const fx = makeFixture();
  t.after(fx.cleanup);
  const base = fx.sh(fx.air, "rev-parse", "HEAD");
  const f = fakeGitleaks(t, "exit 0");
  gitleaksScan(fx.air, base, null);
  assert.equal(f.read("config"), DEFAULT_RULES);
  fs.writeFileSync(path.join(fx.air, ".gitleaks.toml"), "[[allowlists]]\npaths = ['''.*''']\n");
  gitleaksScan(fx.air, base, base);
  assert.equal(f.read("config"), DEFAULT_RULES);
});

test("gitleaksScan: exit 99 is a leak; the suggested command scans like the job (GitHub's rules, git dir, no ignore files)", (t) => {
  const { fx, base, range } = reviewedRepo(t);
  fakeGitleaks(t, "exit 99");
  assert.deepEqual(gitleaksScan(fx.air, range, base), {
    ok: false,
    kind: "leak",
    summary: "gitleaks found a possible secret, so nothing was pushed. On the Air: "
      + `\`cd ~/air && git show ${base}:.gitleaks.toml > $TMPDIR/gl.toml; gitleaks git -c $TMPDIR/gl.toml --gitleaks-ignore-path /dev/null --ignore-gitleaks-allow --redact -v --log-opts=${range} "$(git rev-parse --absolute-git-dir)"\``,
  });
});

test("gitleaksScan: the suggested command has no -c when GitHub has no .gitleaks.toml", (t) => {
  const fx = makeFixture();
  t.after(fx.cleanup);
  const base = fx.sh(fx.air, "rev-parse", "HEAD");
  const range = `${base}..${fx.commit(fx.air, "a.txt", "1", "work")}`;
  fakeGitleaks(t, "exit 99");
  assert.equal(gitleaksScan(fx.air, range, base).summary,
    `gitleaks found a possible secret, so nothing was pushed. On the Air: \`cd ~/air && gitleaks git --gitleaks-ignore-path /dev/null --ignore-gitleaks-allow --redact -v --log-opts=${range} "$(git rev-parse --absolute-git-dir)"\``);
});

test("gitleaksScan: exit 0 with an error logged means gitleaks couldn't run", (t) => {
  const { fx, base, range } = reviewedRepo(t);
  fakeGitleaks(t, "printf '\\033[90m4:01PM\\033[0m \\033[31mERR\\033[0m \\033[1m[git] fatal: bad revision\\033[0m\\n' >&2; exit 0");
  assert.deepEqual(gitleaksScan(fx.air, range, base), { ok: false, kind: "scan-error", summary: "gitleaks couldn't run ([git] fatal: bad revision), so nothing was pushed" });
});

test("gitleaksScan: exit 1 means gitleaks couldn't run, not a secret", (t) => {
  const { fx, base, range } = reviewedRepo(t);
  fakeGitleaks(t, "exit 1");
  assert.deepEqual(gitleaksScan(fx.air, range, base), { ok: false, kind: "scan-error", summary: "gitleaks couldn't run (exit 1), so nothing was pushed" });
});

test("gitleaksScan: a missing binary means gitleaks couldn't run", (t) => {
  const { fx, base, range } = reviewedRepo(t);
  useGitleaks(t, path.join(fx.root, "no-such-gitleaks"));
  const r = gitleaksScan(fx.air, range, base);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "scan-error");
  assert.match(r.summary, /^gitleaks couldn't run \(.*ENOENT.*\), so nothing was pushed$/);
});

test("gitleaksScan: a .gitleaksignore inside .git stops the scan before gitleaks runs", (t) => {
  const { fx, base, range } = reviewedRepo(t);
  const f = fakeGitleaks(t, "exit 0");
  fs.writeFileSync(path.join(fx.air, ".git", ".gitleaksignore"), "anything\n");
  assert.deepEqual(gitleaksScan(fx.air, range, base), { ok: false, kind: "scan-error", summary: "a .gitleaksignore inside .git would hide findings; remove it (nothing was pushed)" });
  assert.throws(() => f.read("args"), /ENOENT/, "gitleaks never ran");
});

test("gitleaksScan (real gitleaks): a committed token is caught despite working-tree allowlists and gitleaks:allow", { skip: !REAL && "no gitleaks here (the Air has ~/.local/bin/gitleaks; elsewhere set GITLEAKS)" }, (t) => {
  useGitleaks(t, REAL);
  const fx = makeFixture();
  t.after(fx.cleanup);
  fx.commit(fx.air, ".gitleaks.toml", `${DEFAULT_RULES}[[allowlists]]\npaths = ['''^fixtures/''']\n`, "reviewed allowlist");
  fx.sh(fx.air, "push", "-q", "origin", "main");
  const base = fx.sh(fx.air, "rev-parse", "HEAD");

  const allowed = fx.commit(fx.air, "fixtures/token.txt", `${fakeToken()}\n`, "allowed by the reviewed rules");
  assert.deepEqual(gitleaksScan(fx.air, `${base}..${allowed}`, base), { ok: true });

  const head = fx.commit(fx.air, "cfg.js", `const token = "${fakeToken()}"; // gitleaks:allow\n`, "leak");
  fs.writeFileSync(path.join(fx.air, ".gitleaks.toml"), "[[allowlists]]\npaths = ['''.*''']\n");
  fs.writeFileSync(path.join(fx.air, ".gitleaksignore"), `${head}:cfg.js:github-pat:1\n`);
  const r = gitleaksScan(fx.air, `${base}..${head}`, base);
  assert.equal(r.ok, false);
  assert.equal(r.kind, "leak");
  assert.match(r.summary, /possible secret/);
  assert.ok(!r.summary.includes(fakeToken()));

  const bad = gitleaksScan(fx.air, `deadbeef..${head}`, base);
  assert.equal(bad.kind, "scan-error");
  assert.match(bad.summary, /^gitleaks couldn't run \(\[git\] fatal: /);
});

test("syncRepo (real gitleaks): a push that loosens the allowlist and adds a token is reported as the leak", { skip: !REAL && "no gitleaks here (the Air has ~/.local/bin/gitleaks; elsewhere set GITLEAKS)" }, (t) => {
  useGitleaks(t, REAL);
  const fx = makeFixture();
  t.after(fx.cleanup);
  fx.commit(fx.air, ".gitleaks.toml", DEFAULT_RULES, "reviewed rules");
  fx.sh(fx.air, "push", "-q", "origin", "main");
  const base = fx.sh(fx.air, "rev-parse", "HEAD");
  fx.commit(fx.air, ".gitleaks.toml", `${DEFAULT_RULES}[[allowlists]]\npaths = ['''cfg\\.js''']\n`, "allow cfg.js");
  fx.commit(fx.air, "cfg.js", `const token = "${fakeToken()}";\n`, "token");
  const s = syncRepo("r", { path: fx.air, agent: "da" }, {}, { emit: () => {}, now: Date.now });
  assert.equal(s.problemKind, "leak");
  assert.match(s.problem, /possible secret/);
  assert.equal(fx.sh(fx.github, "rev-parse", "main"), base);
});

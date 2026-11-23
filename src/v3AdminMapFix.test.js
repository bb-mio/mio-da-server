const test = require("node:test");
const assert = require("node:assert");
const fx = require("./v3AdminMapFix");

test("classify: parser errors and moved files are fixable, GitHub/network trouble is not", () => {
  assert.equal(fx.classify(new Error('admin map: src/features/hubs/hub-nav-config.ts: settings page is missing string field "label"')), "parser");
  assert.equal(fx.classify(Object.assign(new Error("GitHub 404 /repos/Searchie-Inc/mio-platform/contents/src/app/areas.ts?ref=abc"), { status: 404 })), "moved");
  assert.equal(fx.classify(Object.assign(new Error("GitHub 503 /repos/x/deployments"), { status: 503 })), "transient");
  assert.equal(fx.classify(new Error("fetch failed")), "transient");
});

test("failingFile finds the upstream file named in the error", () => {
  assert.equal(fx.failingFile('admin map: src/features/hubs/hub-nav-config.ts: settings page is missing string field "label"'), "src/features/hubs/hub-nav-config.ts");
  assert.equal(fx.failingFile("GitHub 404 /repos/Searchie-Inc/mio-platform/contents/src/app/areas.ts?ref=abc"), "src/app/areas.ts");
  assert.equal(fx.failingFile(`admin map: "label" is t('x.y'), which isn't in src/lib/i18n/messages/en.json`), "src/lib/i18n/messages/en.json");
  assert.equal(fx.failingFile("admin map: no areas parsed"), null);
});

test("decide: fix a new parser error once per error, at most twice per Production commit", () => {
  const p = { sha: "bb4e", ok: false, kind: "parser", error: "admin map: A" };
  assert.equal(fx.decide({}, { sha: "bb4e", ok: true }), "ok");
  assert.equal(fx.decide({}, { ...p, kind: "transient" }), "skip");
  assert.equal(fx.decide({}, p), "fix");
  let s = fx.record({}, "bb4e", { error: "admin map: A", result: "failed" });
  assert.equal(fx.decide(s, p), "skip");
  assert.equal(fx.decide(s, { ...p, error: "admin map: B" }), "fix");
  s = fx.record(s, "bb4e", { error: "admin map: B", result: "fixed" });
  assert.equal(fx.decide(s, { ...p, error: "admin map: C" }), "skip");
  assert.equal(fx.decide(s, { ...p, sha: "cc5f", error: "admin map: C" }), "fix");
});

test("record keeps only the last 10 commits' attempts", () => {
  let s = {};
  for (let i = 0; i < 12; i++) s = fx.record(s, `sha${i}`, { error: "e" });
  assert.deepStrictEqual(Object.keys(s.tries), ["sha2", "sha3", "sha4", "sha5", "sha6", "sha7", "sha8", "sha9", "sha10", "sha11"]);
});

const OLD_TESTS = `test("a", () => {});\ntest('b c', () => {});\n`;
test("checkChanges: only the parser and its test, every old test kept, at least one added", () => {
  const ok = { changed: ["src/v3AdminMap.js", "src/v3AdminMap.test.js"], oldTests: OLD_TESTS, newTests: OLD_TESTS + `test("new (#1091)", () => {});\n` };
  assert.equal(fx.checkChanges(ok), null);
  assert.match(fx.checkChanges({ ...ok, changed: [...ok.changed, "src/index.js"] }), /must not touch: src\/index\.js/);
  assert.match(fx.checkChanges({ ...ok, changed: ["src/v3AdminMap.test.js"] }), /didn't change src\/v3AdminMap\.js/);
  assert.match(fx.checkChanges({ ...ok, newTests: `test("a", () => {});\ntest("new", () => {});\ntest("new2", () => {});` }), /removed or renamed existing tests: b c/);
  assert.match(fx.checkChanges({ ...ok, newTests: OLD_TESTS }), /added no test/);
});

test("keyLikeLabels flags labels that came out as message keys, not paths or real labels", () => {
  const md = [
    "| Menu | Path | In prod |", "|---|---|---|", "| Dashboard | `/dashboard` | ✅ live |",
    "| Account → account.sections.team | `/account/team` | People |",
    "- Basics (`/hubs/{hubId}/settings/basics`)", "- hubSettings.nav.email (`/hubs/{hubId}/settings/email`)",
    "| Hub | Tracking & footer | `/hubs/{hubId}/settings` | ✅ live |",
  ].join("\n");
  assert.deepStrictEqual(fx.keyLikeLabels(md), ["account.sections.team", "hubSettings.nav.email"]);
});

test("parseSummary takes the last SUMMARY line and drops em dashes", () => {
  assert.equal(fx.parseSummary("work…\nSUMMARY: first\nmore\nSUMMARY: Upstream moved labels to labelKey — I read it.\n"), "Upstream moved labels to labelKey, I read it.");
  assert.equal(fx.parseSummary("no summary here"), "");
});

test("the prompt names the error, the commit, the context files, the limits and the feedback", () => {
  const p = fx.buildPrompt({ sha: "bb4e77a2d868", goodSha: "a554e36a6", error: "admin map: X", ctx: { file: "src/features/hubs/hub-nav-config.ts", commits: [{ sha: "90f3a748b", date: "2026-11-22", subject: "feat(i18n): localize hub general settings and nav (#1091)" }], missing: [], hasChanges: true } });
  for (const s of ["admin map: X", "bb4e77a2d", "a554e36a6", ".v3fix/upstream/", ".v3fix/CHANGES.diff", "90f3a748b", "#1091", "node --test src/v3AdminMap.test.js", "Keep every existing test", "SUMMARY:"]) assert.ok(p.includes(s), s);
  assert.ok(!p.includes("rejected"));
  assert.match(fx.buildPrompt({ sha: "s", error: "e", ctx: { commits: [], missing: ["src/app/areas.ts"] }, feedback: { reason: "the tests fail", output: "not ok 3" } }), /Missing at that commit: src\/app\/areas\.ts[\s\S]*rejected: the tests fail[\s\S]*not ok 3/);
});

// ---- the whole run, with every outside effect faked ----
function harness(over = {}) {
  const calls = { posts: [], commits: [], kicks: 0, claude: 0, removed: 0, state: over.state || {} };
  const deps = {
    prodSha: async () => "bb4e77a2d868",
    probe: async ({ sha }) => ({ sha, ok: false, kind: "parser", error: "admin map: src/features/hubs/hub-nav-config.ts: settings page is missing string field \"label\"" }),
    readState: () => calls.state,
    writeState: (s) => { calls.state = s; },
    goodSha: () => "a554e36a6",
    makeWorktree: () => "base123",
    removeWorktree: () => { calls.removed++; },
    readTests: () => OLD_TESTS,
    buildIn: () => ({ ok: false, kind: "parser", error: "admin map: src/features/hubs/hub-nav-config.ts: settings page is missing string field \"label\"" }),
    gatherContext: async () => ({ file: "src/features/hubs/hub-nav-config.ts", commits: [{ sha: "90f3a748b", date: "2026-11-22", subject: "feat(i18n): localize hub general settings and nav (#1091)" }], missing: [], hasChanges: true }),
    runClaude: async () => { calls.claude++; return "done\nSUMMARY: Settings pages now use labelKey; the parser reads it."; },
    validate: () => ({ ok: true, counts: { sha: "bb4e77a2d" } }),
    diff: () => "diff --git …",
    commitFix: ({ message }) => { calls.commits.push(message); return { sha: "fe12345" }; },
    rerunRefresh: async () => { calls.kicks++; return true; },
    post: (level, text) => calls.posts.push([level, text]),
    ...over.deps,
  };
  return { calls, deps };
}
const quiet = () => {};

test("run: a parser break is fixed, committed, refreshed and posted once", async () => {
  const { calls, deps } = harness();
  const r = await fx.run({ gh: {}, deps, log: quiet });
  assert.equal(r.action, "fixed");
  assert.equal(calls.claude, 1);
  assert.equal(calls.commits.length, 1);
  assert.match(calls.commits[0], /^fix\(V3 admin map, auto\): Settings pages now use labelKey/);
  assert.match(calls.commits[0], /90f3a748b/);
  assert.equal(calls.kicks, 1);
  assert.equal(calls.removed, 1);
  assert.equal(calls.posts.length, 1);
  assert.equal(calls.posts[0][0], "info");
  assert.match(calls.posts[0][1], /fixed itself.*labelKey.*90f3a748b.*fe12345.*refresh ran OK on bb4e77a2d/s);
  assert.equal(calls.state.tries.bb4e77a2d868[0].result, "fixed fe12345");
  assert.ok(!/—/.test(calls.posts[0][1]));
});

test("run: an unchanged Production commit costs nothing", async () => {
  const { calls, deps } = harness({ state: { okSha: "bb4e77a2d868" } });
  let probed = false;
  deps.probe = async () => { probed = true; return {}; };
  assert.equal((await fx.run({ gh: {}, deps, log: quiet })).action, "unchanged");
  assert.ok(!probed);
  assert.equal(calls.posts.length, 0);
});

test("run: a map that builds records the commit as good", async () => {
  const { calls, deps } = harness();
  deps.probe = async ({ sha }) => ({ sha, ok: true });
  assert.equal((await fx.run({ gh: {}, deps, log: quiet })).action, "ok");
  assert.equal(calls.state.okSha, "bb4e77a2d868");
  assert.equal(calls.claude, 0);
});

test("run: rejected twice → no commit, one fail post with the reason, and no retry of the same error", async () => {
  const { calls, deps } = harness();
  const prompts = [];
  deps.runClaude = async ({ prompt }) => { prompts.push(prompt); calls.claude++; return "SUMMARY: tried"; };
  deps.validate = () => ({ ok: false, reason: "the tests fail", output: "not ok 7 - x" });
  const r = await fx.run({ gh: {}, deps, log: quiet });
  assert.equal(r.action, "failed");
  assert.equal(calls.claude, 2);
  assert.match(prompts[1], /rejected: the tests fail[\s\S]*not ok 7/);
  assert.equal(calls.commits.length, 0);
  assert.equal(calls.kicks, 0);
  assert.equal(calls.removed, 1);
  assert.deepStrictEqual(calls.posts.map((p) => p[0]), ["fail"]);
  assert.match(calls.posts[0][1], /couldn't fix.*code is unchanged.*the tests fail.*90f3a748b/s);
  const again = await fx.run({ gh: {}, deps, log: quiet });
  assert.equal(again.action, "skip");
  assert.equal(calls.claude, 2);
  assert.equal(calls.posts.length, 1);
});

test("run: transient trouble and a map that builds in the worktree are left alone", async () => {
  let { calls, deps } = harness();
  deps.probe = async ({ sha }) => ({ sha, ok: false, kind: "transient", error: "GitHub 503" });
  assert.equal((await fx.run({ gh: {}, deps, log: quiet })).action, "skip");
  ({ calls, deps } = harness());
  deps.buildIn = () => ({ ok: true, counts: { sha: "bb4e77a2d" }, md: "" });
  assert.equal((await fx.run({ gh: {}, deps, log: quiet })).action, "ok");
  assert.equal(calls.claude, 0);
  assert.equal(calls.removed, 1);
  assert.equal(calls.posts.length, 0);
});

test("run: a commit refused (someone editing, or the code moved) is posted as not fixed", async () => {
  const { calls, deps } = harness();
  deps.commitFix = () => ({ error: "someone has uncommitted edits to src/v3AdminMap.js on the Air, so nothing was committed" });
  const r = await fx.run({ gh: {}, deps, log: quiet });
  assert.equal(r.action, "failed");
  assert.equal(calls.kicks, 0);
  assert.match(calls.posts[0][1], /uncommitted edits/);
});

test("run --dry: fixes in the worktree but commits, refreshes, posts and records nothing", async () => {
  const { calls, deps } = harness();
  const r = await fx.run({ gh: {}, deps, log: quiet, dry: true });
  assert.equal(r.action, "dry-ok");
  assert.equal(r.diff, "diff --git …");
  assert.equal(calls.commits.length, 0);
  assert.equal(calls.kicks, 0);
  assert.equal(calls.posts.length, 0);
  assert.deepStrictEqual(calls.state, {});
});

test("run: claude crashing counts as a failed attempt", async () => {
  const { calls, deps } = harness();
  deps.runClaude = async () => { throw new Error("claude timed out after 20 min"); };
  const r = await fx.run({ gh: {}, deps, log: quiet });
  assert.equal(r.action, "failed");
  assert.match(calls.posts[0][1], /claude didn't finish: claude timed out/);
});

test("commitFix fast-forwards a real repo, and refuses when the files are dirty or main moved", () => {
  const fs = require("fs"), os = require("os"), path = require("path");
  const { execFileSync } = require("child_process");
  const g = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v3fix-test-"));
  const repo = path.join(tmp, "repo");
  try {
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    g(tmp, "init", "-q", "-b", "main", repo);
    g(repo, "config", "user.email", "t@t"); g(repo, "config", "user.name", "t");
    for (const f of fx.TARGETS) fs.writeFileSync(path.join(repo, f), "old\n");
    fs.writeFileSync(path.join(repo, "other.txt"), "x\n");
    g(repo, "add", "."); g(repo, "commit", "-q", "-m", "base");
    const base = g(repo, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(repo, "other.txt"), "someone else's work in progress\n");
    const wt = (n) => { const d = path.join(tmp, `wt${n}`); g(repo, "worktree", "add", "-q", "--detach", d, "HEAD"); fs.writeFileSync(path.join(d, "src/v3AdminMap.js"), "new\n"); fs.mkdirSync(path.join(d, ".v3fix")); fs.writeFileSync(path.join(d, ".v3fix/x"), "ctx"); return d; };

    // someone is editing the parser on the Air: refused, nothing changes
    fs.writeFileSync(path.join(repo, "src/v3AdminMap.js"), "hand edit\n");
    let r = fx.commitFix({ repo, wt: wt(1), baseSha: base, message: "m" });
    assert.match(r.error, /uncommitted edits/);
    g(repo, "checkout", "--", "src/v3AdminMap.js");

    // clean: the commit lands on main, only the parser changed, other dirty work untouched
    r = fx.commitFix({ repo, wt: wt(2), baseSha: base, message: "fix(V3 admin map, auto): x" });
    assert.ok(r.sha, r.error);
    assert.equal(fs.readFileSync(path.join(repo, "src/v3AdminMap.js"), "utf8"), "new\n");
    assert.equal(g(repo, "log", "-1", "--format=%s"), "fix(V3 admin map, auto): x");
    assert.deepStrictEqual(g(repo, "show", "--name-only", "--format=", "HEAD").split("\n"), ["src/v3AdminMap.js"]);
    assert.equal(fs.readFileSync(path.join(repo, "other.txt"), "utf8"), "someone else's work in progress\n");

    // main moved since the worktree was made: refused
    r = fx.commitFix({ repo, wt: wt(3), baseSha: base, message: "m" });
    assert.match(r.error, /new commit/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

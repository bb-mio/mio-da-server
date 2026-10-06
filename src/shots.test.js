const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "shots-"));
process.env.MIODA_SHOT_ROOT = path.join(base, "mioda-shots");
const S = require("./shots");
const touch = (p, ms) => { fs.writeFileSync(p, "img"); if (ms) fs.utimesSync(p, ms / 1000, ms / 1000); };

test("a run's folder: exported to the DA's tools, old runs cleared, removed when done", () => {
  const root = process.env.MIODA_SHOT_ROOT;
  fs.mkdirSync(path.join(root, "run-old"), { recursive: true });
  fs.utimesSync(path.join(root, "run-old"), (Date.now() - 2 * 864e5) / 1000, (Date.now() - 2 * 864e5) / 1000);
  const env = {};
  const dir = S.startRun({ env });
  assert.equal(env.MIODA_SHOT_DIR, dir);
  assert.ok(fs.existsSync(dir) && !fs.existsSync(path.join(root, "run-old")));
  S.finish(dir);
  assert.ok(!fs.existsSync(dir));
  S.finish("/etc"); // never outside the shots root
  assert.ok(fs.existsSync("/etc"));
});

test("collect: every image the run took, in order, with SHOT captions and the tool's details; nothing outside the root", () => {
  const env = {};
  const dir = fs.realpathSync(S.startRun({ env }));
  const root = fs.realpathSync(process.env.MIODA_SHOT_ROOT);
  const t = Date.now();
  // impersonate-view copied a shot whose --out was elsewhere, with its details
  touch(path.join(dir, "2-file.png"), t - 2000);
  fs.writeFileSync(path.join(dir, "2-file.png.json"), JSON.stringify({ page: "https://hub.example.com/file/abc", as: "andy@example.com", ua: "desktop", at: "2026-10-06T14:36:22Z", out: "/tmp/elsewhere.png", title: "Lesson 13" }));
  // a shot saved straight into the run folder, with a click
  touch(path.join(dir, "comments.png"), t - 1000);
  fs.writeFileSync(path.join(dir, "comments.png.json"), JSON.stringify({ page: "https://hub.example.com/file/abc", as: "andy@example.com", click: "Comments", landedUrl: "https://hub.example.com/file/abc (no navigation)", at: "2026-10-06T14:38:02Z", out: path.join(dir, "comments.png") }));
  touch(path.join(root, "loose.png")); // listed by a SHOT line only
  touch(path.join(base, "outside.png"));
  const text = [
    "Findings.",
    `SHOT: ${dir}/comments.png | Comments tab as Andy`,
    `SHOT: ${root}/loose.png | Saved at the root`,
    `SHOT: ${base}/outside.png | Not posted`,
  ].join("\n");
  const got = S.collect(text, { dir });
  assert.deepEqual(got.map((s) => [path.basename(s.path), s.caption]), [["2-file.png", ""], ["comments.png", "Comments tab as Andy"], ["loose.png", "Saved at the root"]]);
  assert.equal(S.strip(text), "Findings.\n");
  assert.equal(S.describe(got[0]), "Lesson 13 · <https://hub.example.com/file/abc|hub.example.com/file/abc> · viewed as andy@example.com · Oct 6, 10:36 AM ET");
  assert.match(S.describe(got[1]), /^Comments tab as Andy · .* · clicked "Comments" → https:\/\/hub\.example\.com\/file\/abc \(no navigation\) · Oct 6, 10:38 AM ET$/);
  assert.match(S.message(got), /^📸 \*Screenshots\* \(3, read-only\)\n1\. Lesson 13 · .*\n2\. Comments tab as Andy · .*\n3\. Saved at the root$/);
  assert.deepEqual(S.collect("nothing", { dir: undefined }), []);
  S.finish(dir);
});

test("post: one message with every image; a failed upload still says so in the thread", async () => {
  const calls = [];
  const slack = { uploadImages: async (a) => calls.push(["up", a]), post: async (a) => calls.push(["post", a]) };
  const shots = [{ path: "/x/1.png", caption: "Overview", meta: {} }, { path: "/x/2.png", caption: "", meta: { title: "Lesson 13" } }];
  await S.post(slack, "1.1", shots);
  assert.equal(calls[0][1].thread_ts, "1.1");
  assert.deepEqual(calls[0][1].files.map((f) => f.title), ["1. Overview", "2. Lesson 13"]);
  assert.match(calls[0][1].comment, /^📸 \*Screenshots\* \(2/);
  await S.post({ uploadImages: async () => { throw new Error("not_in_channel"); }, post: async (a) => calls.push(["post", a]) }, "1.1", shots);
  assert.match(calls[1][1].text, /2 screenshot\(s\) were taken but couldn't be posted \(not_in_channel\)/);
  await S.post(slack, "1.1", []);
  assert.equal(calls.length, 2);
});

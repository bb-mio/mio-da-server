const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "files-test-"));
process.env.MIODA_FILES_ROOT = root;
const files = require("./files");

test("a run's report files are posted with their captions; other kinds and empty files aren't", async () => {
  const env = {};
  const dir = files.startRun({ env });
  assert.equal(env.MIODA_FILES_DIR, dir);
  fs.writeFileSync(path.join(dir, "members.csv"), "email,joined\na@b.com,2026-10-01\n");
  fs.writeFileSync(path.join(dir, "pages.csv"), "page,loads\nHome,2111\n");
  fs.writeFileSync(path.join(dir, "shot.png"), "png");
  fs.writeFileSync(path.join(dir, "empty.csv"), "");
  const answer = `Here it is.\nFILE: ${path.join(dir, "members.csv")} | 242 members with their onboarding answers\nDone.`;
  const list = files.collect(answer, { dir });
  assert.deepEqual(list.map((f) => [path.basename(f.path), f.caption]), [["members.csv", "242 members with their onboarding answers"], ["pages.csv", ""]]);
  assert.equal(files.strip(answer), "Here it is.\nDone.");
  const calls = [];
  await files.post({ uploadImages: async (o) => calls.push(o) }, "1.2", list);
  assert.equal(calls[0].thread_ts, "1.2");
  assert.deepEqual(calls[0].files.map((f) => f.title), ["members.csv", "pages.csv"]);
  assert.match(calls[0].comment, /^📎 \*Files from this answer\*\n1\. `members\.csv`: 242 members with their onboarding answers\n2\. `pages\.csv`$/);
  files.finish(dir);
  assert.equal(fs.existsSync(dir), false);
});

test("a FILE line can't reach outside the files root", () => {
  const dir = files.startRun({ env: {} });
  const outside = path.join(os.tmpdir(), `outside-${process.pid}.csv`);
  fs.writeFileSync(outside, "secret\n");
  assert.deepEqual(files.collect(`FILE: ${outside} | nope`, { dir }), []);
  fs.unlinkSync(outside);
  files.finish(dir);
});

test("in a client's channel the note says where to ask, and there's no DM", () => {
  assert.match(files.elsewhereNote([{ path: "/x/members.csv" }]), /a file for this \(members\.csv\), but files are never posted in a client's channel\. Ask me in #mio-digital-assistant to get it\./);
});

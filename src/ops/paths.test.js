const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { paths, readJson, writeJson } = require("./paths");

test("paths: OPS_HOME is read on every call", () => {
  const prev = process.env.OPS_HOME;
  process.env.OPS_HOME = "/tmp/ops-a";
  assert.equal(paths().EVENTS_DIR, "/tmp/ops-a/events");
  process.env.OPS_HOME = "/tmp/ops-b";
  assert.equal(paths().REPOS_STATE, "/tmp/ops-b/repos-state.json");
  if (prev === undefined) delete process.env.OPS_HOME; else process.env.OPS_HOME = prev;
});

test("paths: writeJson is atomic and owner-only; readJson falls back", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-p-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "sub", "x.json");
  assert.deepEqual(readJson(f, { none: true }), { none: true });
  writeJson(f, { a: 1 });
  assert.deepEqual(readJson(f), { a: 1 });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(f)), ["x.json"]);
});

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { makeFixture } = require("./gitFixture");
const g = require("./git");

test("git: dirtyFiles doesn't rewrite the index (no lock taken in the background)", (t) => {
  const fx = makeFixture();
  t.after(fx.cleanup);
  const index = path.join(fx.air, ".git", "index");
  const old = new Date(Date.now() - 3600e3);
  fs.utimesSync(path.join(fx.air, "README.md"), old, old); // the index's stat info is now stale
  fs.utimesSync(index, old, old);
  const before = fs.statSync(index).mtimeMs;
  fs.writeFileSync(path.join(fx.air, "wip.txt"), "x");
  assert.equal(g.dirtyFiles(fx.air).length, 1);
  assert.equal(fs.statSync(index).mtimeMs, before);
});

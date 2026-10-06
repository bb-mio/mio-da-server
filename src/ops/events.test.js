const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { run } = require("./sh");
const { emit, pending, done } = require("./events");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ops-ev-"));

test("events: emit writes one file each; pending is oldest first; done removes", () => {
  const dir = tmp();
  emit({ agent: "tme", text: "one" }, { dir, now: () => 1000 });
  emit({ agent: "da", level: "fail", text: "two" }, { dir, now: () => 2000 });
  const p = pending({ dir });
  assert.deepEqual(p.map((x) => x.event.text), ["one", "two"]);
  assert.equal(p[0].event.level, "info");
  assert.equal(p[1].event.level, "fail");
  assert.equal(fs.statSync(p[0].file).mode & 0o777, 0o600);
  done(p[0].file);
  assert.equal(pending({ dir }).length, 1);
});

test("events: refuses an event without agent or text", () => {
  assert.throws(() => emit({ agent: "da" }, { dir: tmp() }), /agent and text/);
});

test("events: a corrupt file is set aside, not retried", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "1-x.json"), "{nope");
  assert.equal(pending({ dir }).length, 0);
  assert.ok(fs.existsSync(path.join(dir, "1-x.json.bad")));
});

test("events: CLI emit, for bash callers", () => {
  const home = tmp();
  const r = run(process.execPath, [path.join(__dirname, "events.js"), "emit", "da", "fail", "hello", "world"], { env: { ...process.env, OPS_HOME: home } });
  assert.equal(r.code, 0, r.err);
  const p = pending({ dir: path.join(home, "events") });
  assert.equal(p[0].event.text, "hello world");
  assert.equal(p[0].event.level, "fail");
});

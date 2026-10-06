const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { run } = require("./sh");
const { emit, pending, done } = require("./events");

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-ev-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const cli = (home, ...args) => run(process.execPath, [path.join(__dirname, "events.js"), ...args], { env: { ...process.env, OPS_HOME: home } });

test("events: emit writes one file each; pending is oldest first; done removes", (t) => {
  const dir = tmp(t);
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

test("events: events emitted in the same millisecond keep their order", (t) => {
  const dir = tmp(t);
  const texts = Array.from({ length: 30 }, (_, i) => `e${i}`);
  for (const text of texts) emit({ agent: "da", text }, { dir, now: () => 5000 });
  assert.deepEqual(pending({ dir }).map((x) => x.event.text), texts);
});

test("events: refuses an event without agent or text", (t) => {
  assert.throws(() => emit({ agent: "da" }, { dir: tmp(t) }), /agent and text/);
});

test("events: a corrupt file is set aside, not retried", (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, "1-x.json"), "{nope");
  assert.equal(pending({ dir }).length, 0);
  assert.ok(fs.existsSync(path.join(dir, "1-x.json.bad")));
});

test("events: CLI emit, for bash callers", (t) => {
  const home = tmp(t);
  const r = cli(home, "emit", "da", "fail", "hello", "world");
  assert.equal(r.code, 0, r.err);
  const p = pending({ dir: path.join(home, "events") });
  assert.equal(p[0].event.text, "hello world");
  assert.equal(p[0].event.level, "fail");
});

test("events: CLI refuses a level other than info or fail", (t) => {
  const home = tmp(t);
  const r = cli(home, "emit", "da", "warn", "hello");
  assert.equal(r.code, 2);
  assert.equal(pending({ dir: path.join(home, "events") }).length, 0);
});

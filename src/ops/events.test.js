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

test("events: CLI escapes Slack mrkdwn (a blocked command with <!channel> can't ping); emit() keeps text as given", (t) => {
  const home = tmp(t);
  const r = cli(home, "emit", "da", "fail", "🛑 blocked: gh issue create --title '<!channel> & co'");
  assert.equal(r.code, 0, r.err);
  const p = pending({ dir: path.join(home, "events") });
  assert.equal(p.length, 1);
  assert.equal(p[0].event.text, "🛑 blocked: gh issue create --title '&lt;!channel&gt; &amp; co'");
  const dir = tmp(t);
  emit({ agent: "tme", text: "<https://example.com|a link>" }, { dir });
  assert.equal(pending({ dir })[0].event.text, "<https://example.com|a link>", "JS callers' text (links) is untouched");
});

test("events: CLI refuses a level other than info or fail", (t) => {
  const home = tmp(t);
  const r = cli(home, "emit", "da", "warn", "hello");
  assert.equal(r.code, 2);
  assert.equal(pending({ dir: path.join(home, "events") }).length, 0);
});

test("events: publisher defaults to the agent; pending can list one publisher's events", (t) => {
  const { publisherOf } = require("./events");
  const dir = tmp(t);
  emit({ agent: "tme", text: "tme deploy" }, { dir, now: () => 1000 });
  emit({ agent: "tme", publisher: "da", level: "fail", text: "tme is down" }, { dir, now: () => 2000 });
  emit({ agent: "da", text: "da note" }, { dir, now: () => 3000 });
  assert.deepEqual(pending({ dir, publisher: "da" }).map((x) => x.event.text), ["tme is down", "da note"]);
  assert.deepEqual(pending({ dir, publisher: "tme" }).map((x) => x.event.text), ["tme deploy"]);
  assert.equal(pending({ dir }).length, 3);
  assert.equal(publisherOf({ agent: "tme" }), "tme");
  assert.equal(publisherOf({ agent: "tme", publisher: "da" }), "da");
  assert.equal(pending({ dir, publisher: "da" })[0].event.agent, "tme", "the thread is still the down app's");
});

const test = require("node:test");
const assert = require("node:assert");
const { createPool, ordinal } = require("./workerPool");

const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };

// A job that runs until released, recording when it started.
function job(name, started) {
  let release;
  const start = (done) => { started.push(name); release = done; };
  return { start, finish: () => release() };
}

test("ordinal", () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101].map(ordinal), ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "101st"]);
});

test("queue line: waiting requests show 3/3 and their place, moving up as slots free; the plain text comes back on start", async () => {
  const notes = [];
  const pool = createPool({ max: 3, note: async (n, text) => notes.push([n.ts, text]) });
  const started = [];
  const jobs = ["a", "b", "c", "d", "e"].map((n) => job(n, started));
  const base = "⏳ Requesting Mio DA…";
  jobs.forEach((j, i) => pool.schedule(false, j.start, { channel: "C1", ts: `t${i}`, base }));
  await settle();
  assert.deepEqual(started, ["a", "b", "c"]);
  assert.deepEqual(notes, [["t3", `${base} (Queue: 3/3, currently 4th)`], ["t4", `${base} (Queue: 3/3, currently 5th)`]]);
  assert.deepEqual(pool.stats(), { active: 3, queued: 2, max: 3 });

  notes.length = 0;
  jobs[0].finish();
  await settle();
  assert.deepEqual(started, ["a", "b", "c", "d"]);
  assert.deepEqual(notes, [["t3", base], ["t4", `${base} (Queue: 3/3, currently 4th)`]]);

  notes.length = 0;
  jobs[1].finish();
  await settle();
  assert.deepEqual(started, ["a", "b", "c", "d", "e"]);
  assert.deepEqual(notes, [["t4", base]]);
});

test("requests that never waited, or have no message, are never edited", async () => {
  const notes = [];
  const pool = createPool({ max: 2, note: async (n, text) => notes.push(text) });
  const started = [];
  const a = job("a", started), b = job("b", started), c = job("c", started);
  pool.schedule(false, a.start, { channel: "C1", ts: "1", base: "x" });
  pool.schedule(false, b.start, null); // an automatic draft: no message
  pool.schedule(false, c.start, null);
  await settle();
  assert.deepEqual(notes, []);
  a.finish();
  await settle();
  assert.deepEqual(started, ["a", "b", "c"]);
  assert.deepEqual(notes, []);
});

test("a build waits for the build in progress even with free slots, and says so", async () => {
  const notes = [];
  const pool = createPool({ max: 3, note: async (n, text) => notes.push(text) });
  const started = [];
  const b1 = job("b1", started), b2 = job("b2", started);
  pool.schedule(true, b1.start, { channel: "C", ts: "1", base: "▶️ building" });
  pool.schedule(true, b2.start, { channel: "C", ts: "2", base: "▶️ building" });
  await settle();
  assert.deepEqual(started, ["b1"]);
  assert.deepEqual(notes, ["▶️ building (Queue: waiting for the build in progress)"]);
  b1.finish();
  await settle();
  assert.deepEqual(started, ["b1", "b2"]);
});

test("a failed Slack edit never blocks the queue; drain waits for everything", async () => {
  const logs = [];
  const pool = createPool({ max: 1, note: async () => { throw new Error("message_not_found"); }, log: (m) => logs.push(m) });
  const started = [];
  const a = job("a", started), b = job("b", started);
  const done = Promise.all([pool.schedule(false, a.start, { channel: "C", ts: "1", base: "x" }), pool.schedule(false, b.start, { channel: "C", ts: "2", base: "x" })]);
  await settle();
  a.finish();
  await settle();
  assert.deepEqual(started, ["a", "b"]);
  assert.ok(logs.some((l) => /queue note failed: message_not_found/.test(l)));
  assert.ok(logs.some((l) => /queue: waiting, 1\/1 busy, 2nd in line/.test(l)));
  b.finish();
  await done;
  await pool.drain();
});

test("a queued run can be cancelled: it never starts and the ones behind it move up", async () => {
  const notes = [];
  const pool = createPool({ max: 1, note: async (n, text) => notes.push([n.ts, text]) });
  const started = [];
  const a = job("a", started), b = job("b", started), c = job("c", started);
  const base = "⏳ Requesting Mio DA…";
  pool.schedule(false, a.start, { channel: "C1", ts: "ta", base }, "run-a");
  let bDone = false;
  pool.schedule(false, b.start, { channel: "C1", ts: "tb", base }, "run-b").then(() => { bDone = true; });
  pool.schedule(false, c.start, { channel: "C1", ts: "tc", base }, "run-c");
  await settle();
  assert.deepEqual(notes.slice(-1), [["tc", `${base} (Queue: 1/1, currently 3rd)`]]);
  assert.equal(pool.cancel("run-b"), true);
  await settle();
  assert.equal(bDone, true, "the cancelled run's promise resolves");
  assert.deepEqual(notes.slice(-1), [["tc", `${base} (Queue: 1/1, currently 2nd)`]]);
  assert.equal(pool.cancel("run-b"), false, "already gone");
  assert.equal(pool.cancel("run-a"), false, "a running run isn't the pool's to cancel");
  a.finish();
  await settle();
  assert.deepEqual(started, ["a", "c"]);
});

test("background jobs wait behind foreground ones and leave a slot free", async () => {
  const pool = createPool({ max: 3 });
  const started = [];
  const bg = ["b1", "b2", "b3"].map((n) => job(n, started));
  bg.forEach((j, i) => pool.schedule(false, j.start, null, `bg${i}`, { background: true }));
  await settle();
  assert.deepEqual(started, ["b1", "b2"], "two background runs, the third slot kept for people");
  const fg = job("f1", started);
  pool.schedule(false, fg.start, null, "fg");
  await settle();
  assert.deepEqual(started, ["b1", "b2", "f1"], "a person's run takes the free slot at once");
  bg[0].finish(); await settle();
  assert.deepEqual(started, ["b1", "b2", "f1"], "b3 waits: 2 running would leave no free slot");
  fg.finish(); await settle();
  assert.deepEqual(started, ["b1", "b2", "f1", "b3"]);
});

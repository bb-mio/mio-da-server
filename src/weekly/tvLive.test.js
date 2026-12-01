const test = require("node:test");
const assert = require("node:assert");
const { KEYS, redisSet, tvView, withTestSales, withTestTrain } = require("./tvLive");

test("test toasts join the feed until they expire; no file, no change", () => {
  const fs = require("fs");
  const os = require("os");
  const file = require("path").join(fs.mkdtempSync(require("path").join(os.tmpdir(), "tvtest-")), "t.json");
  const bf = { newCustomers: { total: 1, recent: [{ id: "a", kind: "new" }] }, upgrades: { total: 0, recent: [] } };
  assert.strictEqual(withTestSales(bf, { file }), bf, "no file");
  fs.writeFileSync(file, JSON.stringify([
    { id: "test-1", kind: "new", plan: "Scale", amount: 547, at: "2026-11-16T20:00:00Z", until: "2026-11-16T20:05:00Z" },
    { id: "test-2", kind: "upgrade", plan: "Grow", amount: 714, at: "2026-11-16T20:00:00Z", until: "2026-11-16T20:05:00Z" },
  ]));
  const on = withTestSales(bf, { file, now: Date.parse("2026-11-16T20:01:00Z") });
  assert.deepStrictEqual(on.newCustomers.recent.map((s) => s.id), ["test-1", "a"]);
  assert.deepStrictEqual(on.upgrades.recent, [{ id: "test-2", kind: "upgrade", plan: "Grow", amount: 714, at: "2026-11-16T20:00:00Z" }]);
  assert.strictEqual(on.newCustomers.total, 1, "totals untouched");
  assert.strictEqual(withTestSales(bf, { file, now: Date.parse("2026-11-16T20:06:00Z") }), bf, "expired");
  fs.rmSync(require("path").dirname(file), { recursive: true });
});

test("the TV view drops the per-user rows and keeps everything else", () => {
  const snap = { v: 1, generatedAt: "t", periods: [{ key: "thisWeek", users: 5, table: [{ email: "a@b.c" }] }], bf: { x: 1 } };
  const v = tvView(snap);
  assert.deepStrictEqual(v.periods, [{ key: "thisWeek", users: 5 }]);
  assert.deepStrictEqual(v.bf, { x: 1 });
  assert.ok(!JSON.stringify(v).includes("a@b.c"));
  assert.ok(snap.periods[0].table, "the original snapshot is untouched");
});

test("redisSet sends one SET with the write token and reports Redis errors", async () => {
  let seen;
  const ok = async (url, opts) => { seen = { url, opts }; return { ok: true, status: 200, json: async () => ({ result: "OK" }) }; };
  const cfg = { UPSTASH_REDIS_URL: "https://example.upstash.io", UPSTASH_REDIS_TOKEN: "tok" };
  assert.strictEqual(await redisSet(cfg, KEYS.fast, "cipher", { fetchImpl: ok }), "OK");
  assert.strictEqual(seen.url, "https://example.upstash.io");
  assert.strictEqual(seen.opts.headers.authorization, "Bearer tok");
  assert.deepStrictEqual(JSON.parse(seen.opts.body), ["SET", "tv:fast", "cipher"]);
  const bad = async () => ({ ok: false, status: 401, json: async () => ({ error: "WRONGPASS" }) });
  await assert.rejects(redisSet(cfg, "k", "v", { fetchImpl: bad }), /Redis 401: WRONGPASS/);
  await assert.rejects(redisSet({}, "k", "v", { fetchImpl: ok }), /no UPSTASH/);
});

test("a test train and test tickets join the station data until they expire; no files, no change", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tvtrain-"));
  const files = { train: path.join(dir, "train.json"), tickets: path.join(dir, "tickets.json") };
  const real = { id: "train/real", number: 22, kind: "train", mergedAt: "2026-11-16T16:39:45Z", cutAt: "2026-11-16T16:13:00.000Z", cars: [], keys: [] };
  const train = { checkedAt: "t", queue: [{ key: "MIO-1" }, { key: "MIO-2" }, { key: "PR #9" }], lastTrain: real, departures: [real],
    issued: [{ key: "MIO-5", type: "bug", at: "2026-11-16T19:50:00Z" }], issuedToday: 14 };
  assert.strictEqual(withTestTrain(train, { files }), train, "no files");
  assert.strictEqual(withTestTrain(null, { files }), null, "no station data, nothing to add to");
  fs.writeFileSync(files.train, JSON.stringify({ id: "train/test-1", mergedAt: "2026-11-16T20:00:00Z", cars: [{ repo: "Hub", tag: "v9.9.9" }], keys: ["MIO-1", "PR #9"], until: "2026-11-16T20:05:00Z" }));
  fs.writeFileSync(files.tickets, JSON.stringify([{ key: "MIO-TEST-1", type: "story", at: "2026-11-16T20:00:30Z", until: "2026-11-16T20:05:00Z" }]));
  const on = withTestTrain(train, { files, now: Date.parse("2026-11-16T20:01:00Z") });
  const test = { id: "train/test-1", number: 0, kind: "train", mergedAt: "2026-11-16T20:00:00Z", cutAt: "2026-11-16T20:00:00Z", cars: [{ repo: "Hub", tag: "v9.9.9" }], keys: ["MIO-1", "PR #9"] };
  assert.deepStrictEqual(on.lastTrain, test);
  assert.deepStrictEqual(on.departures, [real, test], "newest last, like the real list");
  assert.deepStrictEqual(on.queue, [{ key: "MIO-2" }], "its passengers have left, as after a real train");
  assert.deepStrictEqual(on.issued, [{ key: "MIO-5", type: "bug", at: "2026-11-16T19:50:00Z" }, { key: "MIO-TEST-1", type: "story", at: "2026-11-16T20:00:30Z" }]);
  assert.strictEqual(on.issuedToday, 15);
  assert.strictEqual(train.queue.length, 3, "the input is untouched");
  fs.rmSync(files.train);
  const ticketsOnly = withTestTrain(train, { files, now: Date.parse("2026-11-16T20:01:00Z") });
  assert.deepStrictEqual([ticketsOnly.lastTrain, ticketsOnly.queue.length, ticketsOnly.issued.length], [real, 3, 2]);
  assert.strictEqual(withTestTrain(train, { files, now: Date.parse("2026-11-16T20:06:00Z") }), train, "expired");
  fs.rmSync(dir, { recursive: true });
});

// The TV's live copy in Upstash Redis (Brandon, 2026-11-16). Vercel Blob on the Hobby plan allows
// 2,000 uploads and 10,000 uncached reads a month, so Blob stays the 30-minute home of the full
// snapshot (with the per-user rows for /users) and Redis carries what the TV shows, more often:
//   tv:snap  every 5 min, the whole TV view (PostHog, Nova from cache, HubSpot, Chargebee), no rows
//   tv:fast  every 1 min, the parts that are instant to read (Black Friday, Connect)
// Both are the same AES-256-GCM envelope as the Blob, so Upstash only ever holds ciphertext. The
// read-write token lives in ~/.config/mio-dashboard.env (UPSTASH_REDIS_URL / UPSTASH_REDIS_TOKEN);
// the dashboard reads with the read-only one.

const KEYS = { snap: "tv:snap", fast: "tv:fast" };

async function redisSet(cfg, key, value, { fetchImpl = fetch } = {}) {
  if (!cfg.UPSTASH_REDIS_URL || !cfg.UPSTASH_REDIS_TOKEN) throw new Error("no UPSTASH_REDIS_URL / UPSTASH_REDIS_TOKEN");
  const r = await fetchImpl(cfg.UPSTASH_REDIS_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.UPSTASH_REDIS_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(["SET", key, value]),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(`Redis ${r.status}${j.error ? `: ${j.error}` : ""}`);
  return j.result;
}

// What the TV gets: the snapshot without the per-user rows (customer emails never leave the Air
// except, encrypted, in the Blob behind /users).
function tvView(snapshot) {
  return { ...snapshot, periods: (snapshot.periods || []).map(({ table, ...p }) => p) };
}

// Test toasts (Brandon, 2026-11-16): sales listed in data/tv-test-sales.json join the Black Friday feed
// until their `until` time, so a toast can be fired on the TV without a real sale. The file is a list
// of { id, kind: "new"|"upgrade", plan, amount, at, until }; it's read by the minute job only, and an
// expired or missing file changes nothing.
const TEST_SALES = require("path").join(__dirname, "..", "..", "data", "tv-test-sales.json");
function withTestSales(bf, { file = TEST_SALES, now = Date.now() } = {}) {
  let tests;
  try { tests = JSON.parse(require("fs").readFileSync(file, "utf8")); } catch { return bf; }
  const live = (Array.isArray(tests) ? tests : []).filter((t) => t && t.id && Date.parse(t.until) > now);
  if (!bf || !live.length) return bf;
  const add = (side, kind) => {
    const extra = live.filter((t) => t.kind === kind).map(({ until, ...t }) => t);
    return side && extra.length ? { ...side, recent: [...extra, ...(side.recent || [])] } : side;
  };
  return { ...bf, newCustomers: add(bf.newCustomers, "new"), upgrades: add(bf.upgrades, "upgrade") };
}

// Test train and test tickets (Brandon, 2026-11-16): the station slide's version of the test toasts.
// data/tv-test-train.json is one departure, { id, kind, mergedAt, cars, keys, until }. Until its `until`
// time it is the newest departure and the last train, and the passengers on its `keys` leave the queue,
// as after a real train. data/tv-test-tickets.json is a list of { key, type, at, until }; they join the
// new tickets and add to the day's count. Read by the minute job only; missing or expired files change nothing.
const TEST_TRAIN = require("path").join(__dirname, "..", "..", "data", "tv-test-train.json");
const TEST_TICKETS = require("path").join(__dirname, "..", "..", "data", "tv-test-tickets.json");
function withTestTrain(train, { files = { train: TEST_TRAIN, tickets: TEST_TICKETS }, now = Date.now() } = {}) {
  if (!train) return train;
  const read = (f) => { try { return JSON.parse(require("fs").readFileSync(f, "utf8")); } catch { return null; } };
  const live = (t) => !!t && Date.parse(t.until) > now;
  const dep = read(files.train);
  const list = read(files.tickets);
  const tickets = (Array.isArray(list) ? list : []).filter((t) => live(t) && t.key).map(({ until, ...t }) => t);
  let out = train;
  if (live(dep) && dep.id && dep.mergedAt) {
    const { until, ...d } = dep;
    const test = { number: 0, kind: "train", cars: [], keys: [], cutAt: d.mergedAt, ...d };
    const gone = new Set(test.keys);
    out = { ...out, lastTrain: test, departures: [...(out.departures || []), test].slice(-5), queue: (out.queue || []).filter((p) => !gone.has(p.key)) };
  }
  if (tickets.length) out = { ...out, issued: [...(out.issued || []), ...tickets], issuedToday: (out.issuedToday || 0) + tickets.length };
  return out;
}

module.exports = { KEYS, redisSet, tvView, withTestSales, withTestTrain };

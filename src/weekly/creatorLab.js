// Creator Lab TV slides (Brandon, 2026-11-23): AI Creator Lab subscriptions (MRR, ARR, subscribers, net new
// MRR, churn), one-time Creator Lab buyers, the latest three labs and the top workshops by revenue (revenue,
// buyers, share who joined Creator Lab) and the next workshops from the hub's home page. tvFast.js publishes it as `creatorLab`.
// Read-only: Stripe GETs through the organization key (CREATOR_LAB_STRIPE_KEY, pinned to the Membership.io
// account by Stripe-Context) and member.dev GETs with the Creator Lab team key (CREATOR_LAB_API_KEY).
// Customer emails are only used to match buyers to subscribers; the cache keeps a sha256 of each, never the
// email, and no name or email leaves this module.
require("../env");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const CACHE = path.join(__dirname, "..", "..", "data", "tv-creatorlab-cache.json");   // creatorlab-cache.json is the DA's
const STRIPE_ACCOUNT = "acct_1F7REYBNy8nQkqEa";
const STRIPE_VERSION = "2025-09-30.clover";      // org keys refuse requests without a version
const CL_PRICE = "price_1UAtgPBNy8nQkqEaPNp7H74f"; // AI Creator Lab, $27 a month: its product is the Creator Lab
const HUB_ID = "019f18d9-8ce8-7be0-a7fe-364159d0ecbb";
const SESSIONS_FROM = Date.parse("2026-04-01T00:00:00Z") / 1000;
const OVERLAP_S = 3600;          // a top-up re-reads the last hour before the newest cached session
const PAGES_PER_RUN = 6;         // a cold cache reads the 1,800 or so sessions since April this many pages a run
const JOIN_GRACE_S = 3600;       // a subscription up to an hour before the purchase still counts as joining after it
const LIVE = new Set(["active", "past_due", "trialing"]);
const NEVER_LIVE = new Set(["incomplete", "incomplete_expired"]);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const iso = (ms) => new Date(ms).toISOString();
const hashEmail = (email) => {
  const e = String(email || "").trim().toLowerCase();
  return e ? crypto.createHash("sha256").update(e).digest("hex") : null;
};

// ---- clients (GET only) ----------------------------------------------------------------------------------
// → get(path, params[]) → JSON. Every request carries the account and the API version.
function stripeClient({ key, fetchImpl = fetch } = {}) {
  return async function get(p, params = []) {
    const vault = key === undefined && require("../billingVault").on(); // the key vault: no key in the DA (2026-11-24)
    const k = vault ? null : key ?? process.env.CREATOR_LAB_STRIPE_KEY;
    if (!k && !vault) throw new Error("no CREATOR_LAB_STRIPE_KEY");
    const q = new URLSearchParams(params).toString();
    const r = await fetchImpl(vault ? require("../billingVault").stripeUrl("mio", `${p}${q ? `?${q}` : ""}`) : `https://api.stripe.com/v1/${p}${q ? `?${q}` : ""}`, { method: "GET",
      headers: { ...(vault ? {} : { authorization: `Bearer ${k}` }), "stripe-context": STRIPE_ACCOUNT, "stripe-version": STRIPE_VERSION }, signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`stripe ${r.status} on ${p}${j?.error?.code ? ` (${j.error.code})` : ""}`);
    return j;
  };
}
// → get(path under /teams/<team>) → JSON.
function hubClient({ key, team, base, fetchImpl = fetch } = {}) {
  return async function get(p) {
    const k = key ?? process.env.CREATOR_LAB_API_KEY, t = team ?? process.env.CREATOR_LAB_TEAM_ID;
    const b = String(base ?? process.env.CREATOR_LAB_API_BASE ?? "").replace(/\/+$/, "");
    if (!k || !t || !b) throw new Error("no CREATOR_LAB_API_KEY / _TEAM_ID / _API_BASE");
    const r = await fetchImpl(`${b}/teams/${t}${p}`, { method: "GET", headers: { authorization: `Bearer ${k}`, accept: "application/json" }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`member.dev ${r.status} on ${p.replace(/\?.*$/, "").replace(/[0-9a-f-]{36}/g, ":id")}`);
    return r.json();
  };
}
async function all(stripe, p, params = [], max = 5000) {
  const out = [];
  let after = null;
  do {
    const j = await stripe(p, [["limit", "100"], ...params, ...(after ? [["starting_after", after]] : [])]);
    const d = j?.data || [];
    out.push(...d);
    after = j?.has_more && d.length ? d[d.length - 1].id : null;
  } while (after && out.length < max);
  return out;
}

// ---- Checkout Sessions -> compact records --------------------------------------------------------------
const productOf = (price) => (typeof price?.product === "string" ? price.product : price?.product?.id) || null;
// "Lead Magnet Lab II + Stu McLaren's 80 Proven AI Prompts" -> "Lead Magnet Lab II".
const baseName = (s) => (s.line_items?.data || []).map((it) => it.description || "").join(" + ").split(" + ")[0].trim();
const isLab = (name) => /\bLab\b/i.test(name) && name.trim().toLowerCase() !== "ai creator lab";
// Rick (2026-11-23): "Top workshops by sales / revenue". A workshop is a Workshop or a Lab, not the Creator Lab
// membership and not a bundle or an upgrade (prompt bundles are already folded into their workshop by baseName).
// Brandon (2026-11-24): leave out the first three workshops, the April series from before Creator Lab
// (Content Multiplier, the Voice Cloner, AI Lead Magnet); the slide says so in a footnote.
const FIRST_SERIES = /content multiplier|voice clon|ai lead magnet/i;
const isWorkshop = (name) => /\b(workshop|lab)\b/i.test(name) && name.trim().toLowerCase() !== "ai creator lab" && !/\b(bundle|upgrade)\b/i.test(name)
  && !FIRST_SERIES.test(name);
const TOP_WORKSHOPS = 7; // the slide: three big cards and four runners-up
// One per completed payment-mode session: { t: created, c: amount_total cents, n: base product name,
// e: sha256 of the buyer's email, cl: 1 when a line item is on the Creator Lab product }.
function compact(s, product) {
  const r = { t: s.created, c: s.amount_total || 0, n: baseName(s) };
  const e = hashEmail(s.customer_details?.email || s.customer_email);
  if (e) r.e = e;
  if ((s.line_items?.data || []).some((it) => productOf(it.price) === product)) r.cl = 1;
  return r;
}
const paymentRecords = (list, product) => list.filter((s) => s.mode === "payment" && s.status === "complete").map((s) => compact(s, product));
const SESSION_PARAMS = [["status", "complete"], ["expand[]", "data.line_items"]];

// The sessions since April. A cold cache reads them newest first, pagesPerRun pages a run, and keeps its
// place (`backfill.after`, a session id) for the next run; backfill null means the read is complete. A warm
// cache tops up: sessions created after the newest cached one less an hour replace the cached ones from then.
// → { sessions, backfill, error? }; pages read before an error are kept.
async function readSessions({ stripe, product, sessions = [], backfill, pagesPerRun = PAGES_PER_RUN }) {
  let recs = sessions.slice();
  let bf = backfill === undefined ? { after: null } : backfill;
  if (backfill !== undefined) {
    const newest = recs.reduce((m, r) => Math.max(m, r.t), SESSIONS_FROM);
    const since = Math.max(SESSIONS_FROM - 1, newest - OVERLAP_S);
    const fresh = await all(stripe, "checkout/sessions", [...SESSION_PARAMS, ["created[gt]", String(since)]]);
    recs = recs.filter((r) => r.t <= since).concat(paymentRecords(fresh, product));
  }
  for (let page = 0; bf && page < pagesPerRun; page++) {
    let j;
    try {
      j = await stripe("checkout/sessions", [["limit", "100"], ...SESSION_PARAMS, ["created[gte]", String(SESSIONS_FROM)], ...(bf.after ? [["starting_after", bf.after]] : [])]);
    } catch (error) { return { sessions: recs, backfill: bf, error }; }
    const d = j?.data || [];
    recs.push(...paymentRecords(d, product));
    bf = j?.has_more && d.length ? { after: d[d.length - 1].id } : null;
  }
  return { sessions: recs, backfill: bf };
}

// ---- the numbers ---------------------------------------------------------------------------------------
const monthStart = (now, back) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1) / 1000; };
// → { mrr, arr, subscribers, oneTime, netNew, churn, labs }, money in whole dollars.
function stripeNumbers({ product, subs, sessions, now, complete = true }) {
  const items = (s) => (s.items?.data || []).filter((it) => it.price?.recurring && productOf(it.price) === product);
  const monthlyOf = (s) => items(s).reduce((m, it) => {
    const per = ((it.price.unit_amount ?? 0) / 100) * (it.quantity || 1);
    const { interval, interval_count: n = 1 } = it.price.recurring;
    return m + (interval === "year" ? per / 12 / n : interval === "month" ? per / n : 0);
  }, 0);
  const isAnnual = (s) => items(s).some((it) => it.price.recurring.interval === "year");
  const real = subs.filter((s) => !NEVER_LIVE.has(s.status));
  const live = real.filter((s) => LIVE.has(s.status));
  const mrr = live.reduce((m, s) => m + monthlyOf(s), 0);
  const nowS = now / 1000, thisStart = monthStart(now, 0), prevStart = monthStart(now, 1);
  const month = (a, b) => {
    const started = real.filter((s) => s.created >= a && s.created < b);
    const ended = real.filter((s) => s.ended_at && s.ended_at >= a && s.ended_at < b);
    const atStart = real.filter((s) => s.created <= a && (!s.ended_at || s.ended_at > a)).length;
    return {
      value: Math.round(started.reduce((m, s) => m + monthlyOf(s), 0) - ended.reduce((m, s) => m + monthlyOf(s), 0)),
      pct: atStart ? Math.round((1000 * ended.length) / atStart) / 10 : null,
    };
  };
  const cur = month(thisStart, nowS + 1), prev = month(prevStart, thisStart);

  // Buyers to subscribers, by email hash: the first Creator Lab subscription of each, and who is live now.
  const firstSub = new Map(), liveHashes = new Set();
  for (const s of real) {
    const h = hashEmail(s.customer?.email);
    if (!h) continue;
    firstSub.set(h, Math.min(firstSub.get(h) ?? Infinity, s.created));
    if (LIVE.has(s.status)) liveHashes.add(h);
  }
  let oneTime = null, labs = [], workshops = [];
  if (complete) {
    const buyers = new Set();
    let anonymous = 0;
    for (const r of sessions) if (r.cl) { if (!r.e) anonymous++; else if (!liveHashes.has(r.e)) buyers.add(r.e); }
    oneTime = buyers.size + anonymous;
    // Per product: sales, revenue, first and last sale, and the share of its buyers who then subscribed.
    const tally = (keep) => {
      const by = new Map();
      for (const r of sessions) {
        if (r.cl || !keep(r.n)) continue;
        const g = by.get(r.n) || { n: 0, cents: 0, first: Infinity, last: 0, bought: new Map(), anonymous: 0 };
        g.n++; g.cents += r.c; g.first = Math.min(g.first, r.t); g.last = Math.max(g.last, r.t);
        if (r.e) g.bought.set(r.e, Math.min(g.bought.get(r.e) ?? Infinity, r.t)); else g.anonymous++;
        by.set(r.n, g);
      }
      return [...by];
    };
    const row = ([name, g]) => {
      const joined = [...g.bought].filter(([h, t]) => firstSub.has(h) && firstSub.get(h) >= t - JOIN_GRACE_S).length;
      const people = g.bought.size + g.anonymous;
      return { name, firstSale: iso(g.first * 1000), lastSale: iso(g.last * 1000), revenue: Math.round(g.cents / 100), buyers: g.n,
        joinedPct: people ? Math.round((100 * joined) / people) : 0 };
    };
    labs = tally(isLab).sort((a, b) => b[1].last - a[1].last).slice(0, 3).map(row);
    workshops = tally(isWorkshop).sort((a, b) => b[1].cents - a[1].cents || b[1].n - a[1].n).slice(0, TOP_WORKSHOPS).map(row);
  }
  const annual = live.filter(isAnnual).length;
  const at = new Date(now);
  return {
    mrr: Math.round(mrr), arr: Math.round(mrr * 12),
    subscribers: { total: live.length, annual, monthly: live.length - annual },
    oneTime,
    netNew: { month: MONTHS[at.getUTCMonth()], value: cur.value, prevMonth: MONTHS[(at.getUTCMonth() + 11) % 12], prev: prev.value },
    churn: { pct: cur.pct, prevPct: prev.pct },
    labs,
    workshops,
  };
}

// ---- the hub's Google Calendar links ------------------------------------------------------------------
const CAL = /https:\/\/(?:www\.)?calendar\.google\.com\/calendar\/[^\s"'<>]+/g;
function calendarLinks(tree) {
  const out = new Set();
  const walk = (v) => {
    if (typeof v === "string") { for (const m of v.match(CAL) || []) out.add(m.replace(/\\u0026/gi, "&").replace(/&amp;/gi, "&").replace(/[),.;]+$/, "")); }
    else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
  };
  walk(tree);
  return [...out];
}
// The wall time in a zone -> epoch ms (two passes settle a DST edge).
function zonedToUtc(parts, tz) {
  const guess = Date.UTC(...parts);
  const offset = (t) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(t).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
  };
  const first = guess - offset(guess);
  return guess - offset(first);
}
// "20261210T200000Z" (UTC), "20261210T150000" (the link's ctz, else UTC) or "20261210" (all day) -> ISO.
function calDate(s, tz) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(String(s || "").trim());
  if (!m) return null;
  const parts = [+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)];
  let t = Date.UTC(...parts);
  if (m[4] && !m[7] && tz) { try { t = zonedToUtc(parts, tz); } catch { /* unknown zone: UTC */ } }
  return Number.isFinite(t) ? iso(t) : null;
}
// "… Topic: Carousel hooks that sell. Join from …" -> "Carousel hooks that sell"; no "Topic:" -> null.
function topicOf(details) {
  const text = String(details || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ");
  const m = /\bTopic\s*(?::|[-–—](?=\s))\s*([^\n\r]*)/i.exec(text);
  if (!m) return null;
  const t = m[1].split(/(?<=[.!?])\s/)[0].trim().replace(/[.!?]+$/, "").trim();
  return t ? t.slice(0, 120) : null;
}
// → [{ start, end, title, topic }], every event in the page, soonest first, one per date and title.
function calendarEvents(tree) {
  const seen = new Map();
  for (const link of calendarLinks(tree)) {
    let u;
    try { u = new URL(link); } catch { continue; }
    const tz = u.searchParams.get("ctz");
    const [a, b] = String(u.searchParams.get("dates") || "").split("/");
    const start = calDate(a, tz), end = calDate(b, tz) || start;
    if (!start) continue;
    const ev = { start, end, title: String(u.searchParams.get("text") || "").trim() || null, topic: topicOf(u.searchParams.get("details")) };
    const key = `${ev.start}|${ev.end}|${ev.title}`;
    if (!seen.has(key) || (!seen.get(key).topic && ev.topic)) seen.set(key, ev);
  }
  return [...seen.values()].sort((x, y) => x.start.localeCompare(y.start));
}
const upcoming = (events, now) => (events || []).filter((e) => Date.parse(e.end) > now).sort((a, b) => a.start.localeCompare(b.start)).slice(0, 4)
  .map(({ start, end, title, topic }) => ({ start, end, title, topic }));

function assemble({ checkedAt, stripe, events, now }) {
  return {
    checkedAt, mrr: stripe?.mrr ?? null, arr: stripe?.arr ?? null, subscribers: stripe?.subscribers ?? null, oneTime: stripe?.oneTime ?? null,
    netNew: stripe?.netNew ?? null, churn: stripe?.churn ?? null, labs: stripe?.labs ?? [], workshops: stripe?.workshops ?? [], next: upcoming(events, now),
  };
}

// → { data: { checkedAt, mrr, arr, subscribers, oneTime, netNew, churn, labs, workshops, next }, error? }.
// Stripe (prices, the ~80 subscriptions in full, new Checkout Sessions) is re-read when older than
// stripeMaxAgeMs, and every run until a cold cache has read all the sessions since April. The hub page is
// re-read when older than hubMaxAgeMs. A side that fails keeps its last good values (the cache file) and is
// retried the next run; `next` drops a workshop once it has ended, between reads too.
async function creatorLab({ stripe = stripeClient(), hub = hubClient(), cache = CACHE, now = Date.now(), stripeMaxAgeMs = 0, hubMaxAgeMs = 0, pagesPerRun = PAGES_PER_RUN } = {}) {
  const cached = (() => { try { return JSON.parse(fs.readFileSync(cache, "utf8")); } catch { return null; } })();
  const errors = [];
  const fail = (side, e) => { const m = `${side}: ${e.message}`; if (!errors.includes(m)) errors.push(m); };
  let numbers = cached?.stripe ?? null, stripeAt = cached?.stripeAt ?? null, product = cached?.product ?? null;
  let sessions = cached?.sessions ?? [], backfill = cached && "backfill" in cached ? cached.backfill : undefined;
  let events = cached?.events ?? null, hubAt = cached?.hubAt ?? null;
  let changed = false;

  const stripeSide = (async () => {
    if (numbers && stripeAt && backfill === null && now - Date.parse(stripeAt) < stripeMaxAgeMs) return;
    try {
      product = productOf(await stripe(`prices/${CL_PRICE}`));
      if (!product) throw new Error("no product on the Creator Lab price");
      const prices = await all(stripe, "prices", [["product", product]]);
      const subs = new Map();
      for (const p of prices.filter((x) => x.recurring)) {
        for (const s of await all(stripe, "subscriptions", [["price", p.id], ["status", "all"], ["expand[]", "data.customer"]])) subs.set(s.id, s);
      }
      const read = await readSessions({ stripe, product, sessions, backfill, pagesPerRun });
      sessions = read.sessions; backfill = read.backfill; changed = true;
      if (read.error) throw read.error;
      const complete = backfill === null;
      const fresh = stripeNumbers({ product, subs: [...subs.values()], sessions, now, complete });
      numbers = complete ? fresh : { ...fresh, oneTime: numbers?.oneTime ?? null, labs: numbers?.labs ?? [], workshops: numbers?.workshops ?? [] };
      if (complete) stripeAt = iso(now);
    } catch (e) { fail("stripe", e); }
  })();

  const hubSide = (async () => {
    if (events && hubAt && now - Date.parse(hubAt) < hubMaxAgeMs) return;
    try {
      const h = await hub(`/hubs/${HUB_ID}`);
      const page = h?.data?.attributes?.homepage?.page_id;
      if (!page) throw new Error("no home page on the hub");
      events = calendarEvents(await hub(`/hubs/${HUB_ID}/pages/${page}/tree?audience=author&resolve=true`));
      hubAt = iso(now);
      changed = true;
    } catch (e) { fail("hub", e); }
  })();

  await Promise.all([stripeSide, hubSide]);
  if (!numbers && !events) return { data: null, error: errors.join("; ") || "no data" };
  const data = assemble({ checkedAt: iso(now), stripe: numbers, events, now });
  // Written only when something was read: a minute inside both max ages changes nothing.
  if (changed) fs.writeFileSync(cache, JSON.stringify({ checkedAt: data.checkedAt, stripeAt, hubAt, product, stripe: numbers, events, sessions, backfill }));   // backfill: undefined (dropped) = never started, null = complete
  return errors.length ? { data, error: errors.join("; ") } : { data };
}

// The last good Creator Lab data, straight from the cache file: what the minute job shows when the reader is slow or throws.
function lastGoodCreatorLab(cache = CACHE, now = Date.now()) {
  try {
    const c = JSON.parse(fs.readFileSync(cache, "utf8"));
    return c.stripe || c.events ? assemble({ checkedAt: c.checkedAt, stripe: c.stripe, events: c.events, now }) : null;
  } catch { return null; }
}

module.exports = { CL_PRICE, HUB_ID, STRIPE_ACCOUNT, STRIPE_VERSION, SESSIONS_FROM, OVERLAP_S, hashEmail, stripeClient, hubClient, all,
  baseName, isLab, isWorkshop, compact, readSessions, stripeNumbers, calendarLinks, calDate, topicOf, calendarEvents, creatorLab, lastGoodCreatorLab };

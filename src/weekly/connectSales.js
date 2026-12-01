// Connect Mastermind sales for the office TV (Jess, for Andrew, 2026-11-10): HubSpot's "Connect - Sales"
// deal pipeline boiled down to totals: closed won in the last 7 days / this month / this quarter,
// deals created this month, and the value sitting in each stage. Read-only (the pipeline's stages
// and a deal search); no deal, company or contact names ever leave this module.
//
// The last good result is kept in data/connect-sales-cache.json, so a HubSpot blip shows the
// previous numbers (with their own time) instead of dropping the slides.

const fs = require("fs");
const path = require("path");

const PIPELINE = "941147973"; // "Connect - Sales"
const API = "https://api.hubapi.com";
const TZ = "America/Toronto";
const CACHE = path.join(__dirname, "..", "..", "data", "connect-sales-cache.json");

// Short stage names, so every bar label fits on one line on the TV (Brandon, 2026-11-10).
const SHORT = {
  "contacted - qualified": "Qualified",
  "payment link sent": "Link Sent",
  "long term deals": "Long Term",
  "closed - won": "Won",
  "closed - lost": "Lost",
};

const etParts = (ms) => Object.fromEntries(
  new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23" })
    .formatToParts(ms).filter((p) => p.type !== "literal").map((p) => [p.type, Number(p.value)]),
);

// 00:00 Eastern on a date (month 1-12). Toronto is UTC-4 or UTC-5, so it's one of those two hours;
// checking both gets daylight-saving days right too.
function etMidnight(y, m, d) {
  for (const h of [4, 5]) {
    const t = Date.UTC(y, m - 1, d, h);
    const p = etParts(t);
    if (p.day === d && p.hour === 0) return t;
  }
  return Date.UTC(y, m - 1, d, 5);
}

async function hs(p, { token, method = "GET", body, fetchImpl = fetch }) {
  const r = await fetchImpl(API + p, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`HubSpot ${r.status} on ${p.split("?")[0]}`);
  return r.json();
}

// The pipeline's stages, and every deal in it with just the four properties the totals need.
async function fetchConnect({ token, fetchImpl }) {
  const pipe = await hs(`/crm/v3/pipelines/deals/${PIPELINE}`, { token, fetchImpl });
  const deals = [];
  let after;
  do {
    const j = await hs("/crm/v3/objects/deals/search", {
      token, fetchImpl, method: "POST",
      body: { filterGroups: [{ filters: [{ propertyName: "pipeline", operator: "EQ", value: PIPELINE }] }], properties: ["amount", "dealstage", "closedate", "createdate"], limit: 100, after },
    });
    for (const d of j.results || []) deals.push({ amount: d.properties.amount, dealstage: d.properties.dealstage, closedate: d.properties.closedate, createdate: d.properties.createdate });
    after = j.paging?.next?.after;
  } while (after && deals.length < 10000);
  return { stages: pipe.stages || [], deals };
}

const isTrue = (v) => v === true || v === "true";

// { stages, deals } → the TV's totals, as of `now`. A closed stage with probability 1 is won, any
// other closed stage lost. Month and quarter start at 00:00 Eastern; "last 7 days" is rolling.
function summarize({ stages, deals }, now = Date.now()) {
  const p = etParts(now);
  const monthStart = etMidnight(p.year, p.month, 1);
  const qMonth = Math.floor((p.month - 1) / 3) * 3 + 1;
  const quarterStart = etMidnight(p.year, qMonth, 1);
  const weekAgo = now - 7 * 864e5;

  const ordered = [...stages].sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0));
  const kindOf = (s) => (isTrue(s.metadata?.isClosed) ? (Number(s.metadata?.probability) >= 1 ? "won" : "lost") : "open");
  const kinds = Object.fromEntries(ordered.map((s) => [s.id, kindOf(s)]));
  const amount = (d) => Number(d.amount) || 0;
  const at = (v) => (v ? Date.parse(v) : NaN);
  const tally = (list) => ({ deals: list.length, amount: Math.round(list.reduce((a, d) => a + amount(d), 0)) });
  const since = (list, prop, t) => list.filter((d) => at(d[prop]) >= t && at(d[prop]) <= now);
  const won = deals.filter((d) => kinds[d.dealstage] === "won");

  const stageRows = ordered.map((s) => {
    const label = String(s.label || "").trim();
    return { id: s.id, label, short: SHORT[label.toLowerCase()] || label, kind: kinds[s.id], ...tally(deals.filter((d) => d.dealstage === s.id)) };
  });
  return {
    checkedAt: new Date(now).toISOString(),
    monthStart: new Date(monthStart).toISOString(),
    monthLabel: new Date(monthStart + 12 * 3600e3).toLocaleDateString("en-US", { month: "long", timeZone: TZ }),
    quarterStart: new Date(quarterStart).toISOString(),
    quarterLabel: `Q${(qMonth - 1) / 3 + 1}`,
    wonWeek: tally(since(won, "closedate", weekAgo)),
    wonMonth: tally(since(won, "closedate", monthStart)),
    wonQuarter: tally(since(won, "closedate", quarterStart)),
    createdMonth: since(deals, "createdate", monthStart).length,
    openAmount: stageRows.filter((s) => s.kind === "open").reduce((a, s) => a + s.amount, 0),
    stages: stageRows,
  };
}

// → { data, error? }: fresh totals (and the cache refreshed), or on any failure the last good
// totals with the error, or no data at all if there's never been a good read.
async function connectSales({ token = process.env.HUBSPOT_TOKEN, cache = CACHE, fetchImpl, now = Date.now() } = {}) {
  const cached = () => { try { return JSON.parse(fs.readFileSync(cache, "utf8")); } catch { return null; } };
  if (!token) return { data: cached(), error: "no HUBSPOT_TOKEN" };
  try {
    const data = summarize(await fetchConnect({ token, fetchImpl }), now);
    fs.writeFileSync(cache, JSON.stringify(data));
    return { data };
  } catch (e) {
    return { data: cached(), error: e.message };
  }
}

module.exports = { connectSales, summarize, etMidnight, PIPELINE };

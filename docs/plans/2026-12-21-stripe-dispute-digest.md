# Monthly Stripe Dispute Digest Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** On the 1st of each month, post last month's Stripe dispute results (won and lost, with tables) into the Support Team group DM `C09PUA2AK6G` through an incoming webhook.

**Architecture:**
- One Node module, `src/weekly/disputeDigest.js`, run daily by launchd (08:00 Eastern).
  1. Each run reads Stripe disputes and `charge.dispute.closed` events through the billing vault (GET only, membership.io account).
  2. It records each decision date in `data/dispute-digest-state.json`.
  3. Once a month it posts last month's digest. A month is marked posted only after Slack answers `ok`.
- Pure functions (dates, capture, message) are unit tested. `run()` takes injected `get` / `sendWebhook` / `sendDm`, so it's tested with fakes.

**Tech stack:**
- Node 20 (`~/.local/node/bin/node`) and `node:test`.
- Block Kit `table` blocks, with an automatic fallback to plain lines if Slack refuses them.
- `@slack/web-api` 7.18, for DMs to Brandon only.
- The existing `src/weekly/dates.js` (Eastern via `America/Toronto`) and `src/billingVault.js`.

**Design:** `docs/plans/2026-12-21-stripe-dispute-digest-design.md` (commit 2ccb9f8). Brandon approved the layout from a month-to-date preview in his DM (ts 1797872175.987049).

**Status of the code below:** the complete module and test file were run on the Air's Node 20 on 2026-12-21 in a throwaway folder. All 21 tests pass.

---

## Ground rules (read before Task 1)

- **Where.** The code lives on the MacBook Air at `~/mio-da-server`, reached with `ssh mio-air-ts`. Over ssh, `node` isn't on PATH, so always use `~/.local/node/bin/node`.
- **Editing.** Write files locally, then push each one with
  `ssh mio-air-ts 'cat > ~/mio-da-server/<path>' < <local file>`.
  Use the full file contents as given in the task.
- **Committing: others have uncommitted work in this repo.** Several files are already staged by other people.
  - Never use `git add -A`, `git add .` or `git commit -a`.
  - Always commit with explicit paths:
    `git add <your paths> && git commit -m "<msg>" -- <your paths>`
    The `--` pathspec commits only those paths and leaves others' staged changes alone.
  - End every commit message with `Co-Authored-By: claude-flow <ruv@ruv.net>`.
- **Run one test file:**
  `ssh mio-air-ts 'cd ~/mio-da-server && ~/.local/node/bin/node --test src/weekly/disputeDigest.test.js 2>&1 | tail -15'`
- **Never post to the webhook** (the Support Team DM) unless Brandon says so in this session. Test sends go to Brandon's DM with `--dm`, and only after he says yes.
- **Never print** `DISPUTE_DIGEST_WEBHOOK_URL`, `SLACK_BOT_TOKEN` or any customer email in terminal output you report.
- **Don't restart `com.mioda.server`.** This job is separate and nothing in the running server changes.
- **Don't `launchctl kickstart` the new job.** From January on, a kickstart posts to the team.

---

### Task 1: Eastern month windows

**Files:**
- Create: `src/weekly/disputeDigest.js`
- Create: `src/weekly/disputeDigest.test.js`

**Step 1: Write the failing tests.** `src/weekly/disputeDigest.test.js` (the header and helpers are used by later tasks too):

```js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const dd = require("./disputeDigest");

const ms = (s) => Date.parse(s);
const sec = (s) => Date.parse(s) / 1000;
const dispute = (id, status, amount, { reason = "fraudulent", submissions = 1, reversal = null } = {}) => ({
  id, status, amount, currency: "usd", reason, charge: `ch_${id}`, evidence_details: { submission_count: submissions },
  balance_transactions: reversal
    ? [{ reporting_category: "dispute", created: sec("2026-10-01T12:00:00Z") }, { reporting_category: "dispute_reversal", created: sec(reversal) }]
    : [] });
const closed = (d, at) => ({ type: "charge.dispute.closed", created: sec(at), data: { object: d } });
const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dd-")), "state.json");

function fakeGet({ events = [], disputes = [], charges = {}, fail = null }) {
  const get = async (p) => {
    if (fail) throw new Error(fail);
    if (p === "events") return { data: events, has_more: false };
    if (p === "disputes") return { data: disputes, has_more: false };
    if (p.startsWith("charges/")) return charges[p.slice(8)] || { billing_details: { email: `${p.slice(8)}@example.com` } };
    throw new Error(`unexpected ${p}`);
  };
  return get;
}
function sender(results = []) {
  const f = async (payload) => {
    f.sent.push(payload);
    return results.shift() || { ok: true, status: 200, body: "ok" };
  };
  f.sent = [];
  return f;
}
const quiet = () => {};

// ---- dates ----
test("monthWindow: Eastern month, half-open, labelled like Brandon's header", () => {
  const w = dd.monthWindow("2026-11");
  assert.strictEqual(w.startMs, ms("2026-11-01T04:00:00Z")); // midnight EDT (DST ends at 2 AM that day)
  assert.strictEqual(w.endMs, ms("2026-12-01T05:00:00Z")); // midnight EST
  assert.strictEqual(w.label, "November 1, 2026 to December 1, 2026");
  assert.strictEqual(dd.monthWindow("2026-12").label, "December 1, 2026 to January 1, 2027");
});

test("toDateWindow: the 1st of this month to now", () => {
  const now = ms("2026-12-21T17:00:00Z");
  const w = dd.toDateWindow(now);
  assert.deepStrictEqual(w, { startMs: ms("2026-12-01T05:00:00Z"), endMs: now, label: "December 1, 2026 to December 21, 2026" });
});

test("prevYm / nextYm cross the year", () => {
  assert.strictEqual(dd.prevYm("2027-01"), "2026-12");
  assert.strictEqual(dd.nextYm("2026-12"), "2027-01");
  assert.strictEqual(dd.prevYm("2026-12"), "2026-11");
});
```

**Step 2: Run the tests and watch them fail.**
Expected: FAIL with `Cannot find module './disputeDigest'`.

**Step 3: Write the minimal implementation.** `src/weekly/disputeDigest.js`:

```js
// disputeDigest: the monthly Stripe dispute digest for the Support Team group DM (C09PUA2AK6G).
// Design: docs/plans/2026-12-21-stripe-dispute-digest-design.md. Runs daily (launchd com.mioda.dispute-digest, 08:00
// Eastern): records when each dispute is decided, then posts last month's digest once, through an incoming webhook.
//   node src/weekly/disputeDigest.js                       → capture, then post last month if it's due (scheduled run)
//   node src/weekly/disputeDigest.js --capture             → capture only (seeding); never posts
//   node src/weekly/disputeDigest.js --dry [--month YYYY-MM | --to-date]  → print the message, send nothing
//   node src/weekly/disputeDigest.js --dm  [--month YYYY-MM | --to-date]  → post to Brandon's DM only (tests)
// Stripe is read through the billing vault (GET only), membership.io account only. Customer emails are fetched
// when a message is built and never written to disk.
"use strict";
const fs = require("fs");
const path = require("path");
const { TZ, ymdInTz, zonedMidnightMs } = require("./dates");

const STATE_PATH = path.join(__dirname, "..", "..", "data", "dispute-digest-state.json");
const BRANDON = "U07EHN238HZ";
const OPEN = new Set(["needs_response", "under_review", "warning_needs_response", "warning_under_review"]);
const DECIDED = new Set(["won", "lost"]);
const LATE_DAY = 4; // still unposted on this day of the month → DM Brandon once
const EVENT_DAYS = 30; // Stripe keeps events for 30 days
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const REASONS = {
  fraudulent: "Fraudulent", subscription_canceled: "Subscription canceled", product_unacceptable: "Product unacceptable",
  product_not_received: "Product not received", credit_not_processed: "Credit not processed", duplicate: "Duplicate",
  unrecognized: "Unrecognized", general: "General",
};

// ---- dates (Eastern) ----------------------------------------------------------------------------------------
const ymOf = (ymd) => ymd.slice(0, 7);
function nextYm(ym) {
  const [y, m] = ym.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}
function prevYm(ym) {
  const [y, m] = ym.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}
function longDate(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
}
// A calendar month, half-open: [midnight on the 1st, midnight on the next 1st).
function monthWindow(ym, tz = TZ) {
  const end = nextYm(ym);
  return { startMs: zonedMidnightMs(`${ym}-01`, tz), endMs: zonedMidnightMs(`${end}-01`, tz),
    label: `${longDate(`${ym}-01`)} to ${longDate(`${end}-01`)}` };
}
// This month so far: [midnight on the 1st, now).
function toDateWindow(nowMs, tz = TZ) {
  const today = ymdInTz(new Date(nowMs), tz);
  const first = `${ymOf(today)}-01`;
  return { startMs: zonedMidnightMs(first, tz), endMs: nowMs, label: `${longDate(first)} to ${longDate(today)}` };
}

module.exports = { STATE_PATH, OPEN, monthWindow, toDateWindow, prevYm, nextYm };
```

**Step 4: Run the tests and watch them pass.** Expected: `# pass 3`, `# fail 0`.

**Step 5: Commit.**
```bash
ssh mio-air-ts 'cd ~/mio-da-server && git add src/weekly/disputeDigest.js src/weekly/disputeDigest.test.js && git commit -q -m "feat(dispute digest): Eastern month windows

Co-Authored-By: claude-flow <ruv@ruv.net>" -- src/weekly/disputeDigest.js src/weekly/disputeDigest.test.js && git log --oneline -1'
```

---

### Task 2: Capturing decision dates

**Files:**
- Modify: `src/weekly/disputeDigest.js` (add a section before `module.exports`, extend the exports)
- Modify: `src/weekly/disputeDigest.test.js` (append)

**Step 1: Append the failing tests:**

```js
// ---- capture ----
test("capture, seeding run: events date exactly, wins fall back to the reversal, other history stays undated", () => {
  const now = ms("2026-12-21T13:00:00Z");
  const A = dispute("du_A", "lost", 4700), B = dispute("du_B", "won", 49000, { reversal: "2026-11-09T10:00:00Z" });
  const C = dispute("du_C", "lost", 3900), D = dispute("du_D", "under_review", 11900), W = dispute("du_W", "warning_closed", 11900);
  const s = dd.capture(dd.emptyState(now), { events: [closed(A, "2026-12-02T15:00:00Z")], disputes: [A, B, C, D, W] }, now);
  assert.strictEqual(s.firstMonth, "2026-12");
  assert.strictEqual(s.decided.du_A.decidedAt, ms("2026-12-02T15:00:00Z"));
  assert.strictEqual(s.decided.du_B.decidedAt, ms("2026-11-09T10:00:00Z"));
  assert.strictEqual(s.decided.du_C.decidedAt, null);
  assert.ok(!s.decided.du_D && !s.decided.du_W);
  assert.strictEqual(s.seededAt, now);
  assert.ok(!("email" in s.decided.du_A), "no customer email on disk");
});

test("capture, later run: an undated new decision gets this run's time; recorded dates never move", () => {
  const t0 = ms("2026-12-21T13:00:00Z"), t1 = ms("2026-12-22T13:00:00Z");
  const A = dispute("du_A", "lost", 4700);
  const s = dd.capture(dd.emptyState(t0), { events: [closed(A, "2026-12-02T15:00:00Z")], disputes: [A] }, t0);
  const E = dispute("du_E", "lost", 800, { submissions: 0 });
  dd.capture(s, { events: [closed(A, "2026-12-03T15:00:00Z")], disputes: [A, E] }, t1);
  assert.strictEqual(s.decided.du_A.decidedAt, ms("2026-12-02T15:00:00Z"));
  assert.strictEqual(s.decided.du_E.decidedAt, t1);
});

test("decidedIn: 23:30 ET on the last day is that month; 00:10 ET on the 1st is the next", () => {
  const s = dd.emptyState(ms("2026-12-21T13:00:00Z"));
  s.decided = {
    du_late: { status: "lost", amount: 1, decidedAt: ms("2026-12-01T04:30:00Z") },
    du_early: { status: "won", amount: 1, decidedAt: ms("2026-12-01T05:10:00Z") },
    du_old: { status: "lost", amount: 1, decidedAt: null },
  };
  assert.deepStrictEqual(dd.decidedIn(s, dd.monthWindow("2026-11")).map((r) => r.id), ["du_late"]);
  assert.deepStrictEqual(dd.decidedIn(s, dd.monthWindow("2026-12")).map((r) => r.id), ["du_early"]);
});

test("pendingCount counts open disputes and inquiries only", () => {
  const ds = ["needs_response", "under_review", "warning_needs_response", "warning_under_review", "won", "lost", "warning_closed", "prevented"]
    .map((st, i) => dispute(`du_${i}`, st, 100));
  assert.strictEqual(dd.pendingCount(ds), 4);
});
```

**Step 2: Run the tests.** Expected: the 4 new tests FAIL with `dd.capture is not a function` (or similar).

**Step 3: Implement.** Insert before `module.exports`:

```js
// ---- state: when each dispute was decided -------------------------------------------------------------------
const emptyState = (nowMs, tz = TZ) => ({ firstMonth: ymOf(ymdInTz(new Date(nowMs), tz)), seededAt: null,
  decided: {}, posted: {}, lateAlerted: {}, lastError: null });
const record = (d, decidedAt) => ({ status: d.status, amount: d.amount, currency: d.currency, reason: d.reason,
  submissions: (d.evidence_details && d.evidence_details.submission_count) || 0, charge: d.charge, decidedAt });
function reversalMs(d) {
  const bt = (d.balance_transactions || []).find((b) => b.reporting_category === "dispute_reversal");
  return bt ? bt.created * 1000 : null;
}
// Merge one read of Stripe into the state. A charge.dispute.closed event dates a decision exactly. A decided dispute
// with no event in range is dated by its dispute_reversal (wins); otherwise by this run, except on the seeding run,
// where it's history from before the job existed and stays undated (never counted in any month).
function capture(state, { events, disputes }, nowMs) {
  const seeding = !state.seededAt;
  for (const e of events) {
    const d = e.data && e.data.object;
    if (!d || !DECIDED.has(d.status)) continue;
    const prev = state.decided[d.id];
    if (!prev || prev.decidedAt == null) state.decided[d.id] = record(d, e.created * 1000);
  }
  for (const d of disputes) {
    if (!DECIDED.has(d.status) || state.decided[d.id]) continue;
    state.decided[d.id] = record(d, reversalMs(d) ?? (seeding ? null : nowMs));
  }
  state.seededAt = state.seededAt || nowMs;
  return state;
}
const decidedIn = (state, { startMs, endMs }) => Object.entries(state.decided)
  .filter(([, r]) => r.decidedAt != null && r.decidedAt >= startMs && r.decidedAt < endMs)
  .map(([id, r]) => ({ id, ...r }));
const pendingCount = (disputes) => disputes.filter((d) => OPEN.has(d.status)).length;
```

Replace the exports line with:
```js
module.exports = { STATE_PATH, OPEN, monthWindow, toDateWindow, prevYm, nextYm, emptyState, capture, decidedIn, pendingCount };
```

**Step 4: Run the tests.** Expected: `# pass 7`, `# fail 0`.

**Step 5: Commit** (same command as Task 1, message `feat(dispute digest): capture decision dates`).

---

### Task 3: The message (Brandon's layout plus the fallback)

**Files:** modify both files, as in Task 2.

**Step 1: Append the failing tests:**

```js
// ---- message ----
test("labels: verdict, reason, money", () => {
  assert.strictEqual(dd.verdict({ status: "won", submissions: 1 }), "Won");
  assert.strictEqual(dd.verdict({ status: "lost", submissions: 1 }), "Lost, evidence sent");
  assert.strictEqual(dd.verdict({ status: "lost", submissions: 0 }), "Lost, no response");
  assert.strictEqual(dd.reasonLabel("subscription_canceled"), "Subscription canceled");
  assert.strictEqual(dd.reasonLabel("brand_new_reason"), "Brand new reason");
  assert.strictEqual(dd.money(122688), "$1,226.88");
});

const rows = [
  dd.toRow({ id: "du_1", status: "won", amount: 11900, reason: "fraudulent", submissions: 1 }, "a@example.com"),
  dd.toRow({ id: "du_2", status: "won", amount: 49000, reason: "fraudulent", submissions: 1 }, "b@example.com"),
  dd.toRow({ id: "du_3", status: "lost", amount: 4700, reason: "duplicate", submissions: 0 }, "c@example.com"),
];

test("message: Brandon's layout, wins and losses sorted by amount, two tables", () => {
  const m = dd.message({ label: "November 1, 2026 to December 1, 2026", pending: 6, rows });
  const b = m.blocks;
  assert.strictEqual(b[0].text.text, "Stripe Disputes - November 1, 2026 to December 1, 2026");
  assert.strictEqual(b[1].text.text, "Currently Opened/Pending: 6");
  assert.strictEqual(b[2].text.text, "*Win: 2 of 3 (67%) - $609.00 recovered*");
  assert.strictEqual(b[3].type, "table");
  assert.deepStrictEqual(b[3].rows.slice(1).map((r) => r[0].text), ["b@example.com", "a@example.com"]);
  assert.strictEqual(b[4].text.text, "*Loss: 1 of 3 (33%) - $47.00 refunded*");
  assert.deepStrictEqual(b[5].rows[1].slice(0, 4).map((c) => c.text), ["c@example.com", "$47.00", "Duplicate", "Lost, no response"]);
  const link = b[5].rows[1][4].elements[0].elements[0];
  assert.deepStrictEqual(link, { type: "link", url: "https://dashboard.stripe.com/disputes/du_3", text: "View in Stripe" });
  assert.match(m.text, /2 won, 1 lost, 6 pending/);
});

test("message: an empty side says so; an empty month is 0 of 0", () => {
  const m = dd.message({ label: "x", pending: 5, rows: rows.slice(2) });
  assert.strictEqual(m.blocks[3].type, "context");
  assert.match(m.blocks[3].elements[0].text, /No disputes won/);
  const e = dd.message({ label: "x", pending: 0, rows: [] });
  assert.strictEqual(e.blocks[2].text.text, "*Win: 0 of 0 (0%) - $0.00 recovered*");
});

test("message fallback: lines with a clickable link, no tables", () => {
  const m = dd.message({ label: "x", pending: 1, rows }, { tables: false });
  assert.ok(!m.blocks.some((b) => b.type === "table"));
  assert.match(m.blocks[5].text.text, /c@example\.com · \$47\.00 · Duplicate · Lost, no response · <https:\/\/dashboard\.stripe\.com\/disputes\/du_3\|View in Stripe>/);
});
```

**Step 2: Run the tests.** Expected: the new tests FAIL. The file won't even load, because `dd.toRow` is called at the top level, so every test fails. That's expected.

**Step 3: Implement.** Insert before `module.exports`:

```js
// ---- the message ---------------------------------------------------------------------------------------------
const money = (cents) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const reasonLabel = (r) => REASONS[r] || String(r || "unknown").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const verdict = (r) => (r.status === "won" ? "Won" : r.submissions > 0 ? "Lost, evidence sent" : "Lost, no response");
const toRow = (rec, email) => ({ status: rec.status, amount: rec.amount, email, reason: reasonLabel(rec.reason),
  verdict: verdict(rec), url: `https://dashboard.stripe.com/disputes/${rec.id}` });

function summary(rows) {
  const byAmount = (a, b) => b.amount - a.amount;
  const won = rows.filter((r) => r.status === "won").sort(byAmount);
  const lost = rows.filter((r) => r.status === "lost").sort(byAmount);
  const total = won.length + lost.length;
  const pct = (n) => `${total ? Math.round((100 * n) / total) : 0}%`;
  const sum = (rs) => money(rs.reduce((s, r) => s + r.amount, 0));
  return { won, lost, total,
    winLine: `Win: ${won.length} of ${total} (${pct(won.length)}) - ${sum(won)} recovered`,
    lossLine: `Loss: ${lost.length} of ${total} (${pct(lost.length)}) - ${sum(lost)} refunded` };
}

const raw = (text) => ({ type: "raw_text", text });
const rich = (el) => ({ type: "rich_text", elements: [{ type: "rich_text_section", elements: [el] }] });
const HEAD = ["Customer", "Amount", "Reason", "Verdict", "Link"].map((h) => rich({ type: "text", text: h, style: { bold: true } }));
const table = (rs) => ({ type: "table", column_settings: [{ is_wrapped: true }, { align: "right" }, {}, {}, {}],
  rows: [HEAD, ...rs.map((r) => [raw(r.email), raw(money(r.amount)), raw(r.reason), raw(r.verdict),
    rich({ type: "link", url: r.url, text: "View in Stripe" })])] });
// Fallback when Slack refuses tables: one line per dispute, link still clickable.
const lines = (rs) => ({ type: "section", text: { type: "mrkdwn",
  text: rs.map((r) => `• ${r.email} · ${money(r.amount)} · ${r.reason} · ${r.verdict} · <${r.url}|View in Stripe>`).join("\n") } });
const section = (md) => ({ type: "section", text: { type: "mrkdwn", text: md } });

function message({ label, pending, rows }, { tables = true } = {}) {
  const s = summary(rows);
  const none = (what) => ({ type: "context", elements: [{ type: "mrkdwn", text: `_No disputes ${what} in this period._` }] });
  const part = (rs, what) => (rs.length ? (tables ? table(rs) : lines(rs)) : none(what));
  const title = `Stripe Disputes - ${label}`;
  return {
    text: `${title}: ${s.won.length} won, ${s.lost.length} lost, ${pending} pending`,
    blocks: [
      { type: "header", text: { type: "plain_text", text: title } },
      section(`Currently Opened/Pending: ${pending}`),
      section(`*${s.winLine}*`), part(s.won, "won"),
      section(`*${s.lossLine}*`), part(s.lost, "lost"),
    ],
  };
}
```

Replace the exports line with:
```js
module.exports = { STATE_PATH, OPEN, monthWindow, toDateWindow, prevYm, nextYm, emptyState, capture, decidedIn, pendingCount,
  money, reasonLabel, verdict, toRow, summary, message };
```

**Step 4: Run the tests.** Expected: `# pass 11`, `# fail 0`.

**Step 5: Commit** (message `feat(dispute digest): message layout with table fallback`).

---

### Task 4: Delivery (webhook, with a retry as lines on refusal)

**Files:** modify both files.

**Step 1: Append the failing tests:**

```js
// ---- delivery ----
test("deliver: a refused message is sent once more as lines; ok, network errors and 5xx are not", async () => {
  const s1 = sender([{ ok: false, status: 400, body: "invalid_blocks" }, { ok: true, status: 200, body: "ok" }]);
  const r1 = await dd.deliver(s1, { n: 1 }, { n: 2 });
  assert.deepStrictEqual(s1.sent, [{ n: 1 }, { n: 2 }]);
  assert.ok(r1.ok && r1.fellBack && r1.firstError === "invalid_blocks");
  for (const first of [{ ok: true, status: 200, body: "ok" }, { ok: false, status: 0, body: "x" }, { ok: false, status: 503, body: "x" }]) {
    const s = sender([first]);
    await dd.deliver(s, { n: 1 }, { n: 2 });
    assert.strictEqual(s.sent.length, 1);
  }
});

test("postWebhook: only 200 + 'ok' is success", async () => {
  const fetchOk = async () => ({ ok: true, status: 200, text: async () => "ok" });
  const fetchBad = async () => ({ ok: false, status: 400, text: async () => "invalid_blocks" });
  assert.deepStrictEqual(await dd.postWebhook("https://hooks.example/x", {}, fetchOk), { ok: true, status: 200, body: "ok" });
  assert.deepStrictEqual(await dd.postWebhook("https://hooks.example/x", {}, fetchBad), { ok: false, status: 400, body: "invalid_blocks" });
});
```

**Step 2: Run the tests.** Expected: the 2 new tests FAIL (`dd.deliver is not a function`).

**Step 3: Implement.** Insert before `module.exports`:

```js
// ---- delivery ------------------------------------------------------------------------------------------------
// Incoming webhook: Slack answers 200 "ok", or a 4xx with a short error such as invalid_blocks.
async function postWebhook(url, payload, fetchImpl = fetch) {
  const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
  const body = (await r.text()).trim();
  return { ok: r.ok && body === "ok", status: r.status, body: body.slice(0, 200) };
}
// Tables first; if Slack refuses the message (a 4xx), once more as plain lines. No retry on a network error
// (status 0) or a Slack outage (5xx): the next daily run tries again.
async function deliver(send, msg, fallbackMsg) {
  const first = await send(msg);
  if (first.ok || !first.status || first.status >= 500) return first;
  const second = await send(fallbackMsg);
  return { ...second, fellBack: true, firstError: first.body };
}
```

Add `postWebhook, deliver` to `module.exports`.

**Step 4: Run the tests.** Expected: `# pass 13`, `# fail 0`.

**Step 5: Commit** (message `feat(dispute digest): webhook delivery with fallback`).

---

### Task 5: Stripe reads through the vault, and the state file

**Files:** modify both files.

**Step 1: Append the failing tests:**

```js
// ---- Stripe reads ----
test("listAll follows has_more with starting_after", async () => {
  const pages = { "": { data: [{ id: "a" }, { id: "b" }], has_more: true }, b: { data: [{ id: "c" }], has_more: false } };
  const seen = [];
  const get = async (p, params) => {
    const after = (params.find(([k]) => k === "starting_after") || [, ""])[1];
    seen.push(after);
    return pages[after];
  };
  assert.deepStrictEqual((await dd.listAll(get, "disputes")).map((d) => d.id), ["a", "b", "c"]);
  assert.deepStrictEqual(seen, ["", "b"]);
});

test("emailFor: billing email, then the customer's, then the receipt email", async () => {
  const charges = {
    ch_1: { billing_details: { email: "bill@x.com" }, customer: { email: "cust@x.com" } },
    ch_2: { billing_details: { email: null }, customer: { email: "cust@x.com" } },
    ch_3: { billing_details: {}, customer: "cus_123", receipt_email: "rcpt@x.com" },
    ch_4: { billing_details: {}, customer: null },
  };
  const get = fakeGet({ charges });
  assert.strictEqual(await dd.emailFor(get, "ch_1"), "bill@x.com");
  assert.strictEqual(await dd.emailFor(get, "ch_2"), "cust@x.com");
  assert.strictEqual(await dd.emailFor(get, "ch_3"), "rcpt@x.com");
  assert.strictEqual(await dd.emailFor(get, "ch_4"), "unknown");
});
```

**Step 2: Run the tests.** Expected: the 2 new tests FAIL.

**Step 3: Implement.** Insert before `module.exports`:

```js
// ---- Stripe (through the vault, GET only) --------------------------------------------------------------------
function vaultGet(fetchImpl = fetch) {
  const bv = require("../billingVault");
  if (!bv.on()) throw new Error("BILLING_VAULT_URL not set: the digest reads Stripe only through the vault");
  return async function get(p, params = []) {
    const q = new URLSearchParams(params).toString();
    const r = await fetchImpl(bv.stripeUrl("mio", `${p}${q ? `?${q}` : ""}`), { method: "GET", signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`stripe ${r.status} on ${p}${j && j.error && j.error.code ? ` (${j.error.code})` : ""}`);
    return j;
  };
}
async function listAll(get, p, params = []) {
  const out = [];
  for (let after = null; ;) {
    const j = await get(p, [...params, ["limit", "100"], ...(after ? [["starting_after", after]] : [])]);
    out.push(...j.data);
    if (!j.has_more || !j.data.length) return out;
    after = j.data[j.data.length - 1].id;
  }
}
async function fetchStripe(get, nowMs) {
  const since = Math.floor(nowMs / 1000) - EVENT_DAYS * 86400;
  const [events, disputes] = await Promise.all([
    listAll(get, "events", [["type", "charge.dispute.closed"], ["created[gte]", String(since)]]),
    listAll(get, "disputes"),
  ]);
  return { events, disputes };
}
async function emailFor(get, chargeId) {
  const ch = await get(`charges/${chargeId}`, [["expand[]", "customer"]]);
  const cust = ch.customer && typeof ch.customer === "object" ? ch.customer : {};
  return (ch.billing_details && ch.billing_details.email) || cust.email || ch.receipt_email || "unknown";
}

// ---- state file ----------------------------------------------------------------------------------------------
function loadState(p, nowMs) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return emptyState(nowMs);
    throw e;
  }
}
function saveState(p, state) {
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, p);
}
```

Add `listAll, fetchStripe, emailFor, loadState, saveState` to `module.exports`.

**Step 4: Run the tests.** Expected: `# pass 15`, `# fail 0`.

**Step 5: Commit** (message `feat(dispute digest): vault reads and state file`).

---

### Task 6: One run (scheduled, capture, dry, DM) and the CLI

**Files:** modify both files.

**Step 1: Append the failing tests:**

```js
// ---- run ----
function seeded(statePath, decided, extra = {}) {
  dd.saveState(statePath, { ...dd.emptyState(ms("2026-12-21T13:00:00Z")), seededAt: ms("2026-12-21T13:00:00Z"), decided, ...extra });
}
const DEC = {
  du_A: { status: "lost", amount: 4700, reason: "fraudulent", submissions: 1, charge: "ch_A", decidedAt: ms("2026-12-02T15:00:00Z") },
  du_B: { status: "won", amount: 49000, reason: "fraudulent", submissions: 1, charge: "ch_B", decidedAt: ms("2026-12-10T15:00:00Z") },
};
const JAN1 = ms("2027-01-01T13:00:00Z");

test("run, scheduled on the 1st: posts last month once, marks it posted, the next run skips", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const hook = sender(), dm = sender();
  const get = fakeGet({ disputes: [dispute("du_P", "under_review", 100)] });
  const r1 = await dd.run({ nowMs: JAN1, get, sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r1.action, "posted");
  assert.strictEqual(hook.sent.length, 1);
  assert.strictEqual(hook.sent[0].blocks[0].text.text, "Stripe Disputes - December 1, 2026 to January 1, 2027");
  assert.strictEqual(hook.sent[0].blocks[1].text.text, "Currently Opened/Pending: 1");
  assert.ok(dd.loadState(statePath).posted["2026-12"]);
  const r2 = await dd.run({ nowMs: JAN1 + 3600e3, get, sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r2.action, "skip");
  assert.strictEqual(hook.sent.length, 1);
  assert.strictEqual(dm.sent.length, 0);
});

test("run never posts a month from before the job started recording", async () => {
  const statePath = tmpState(); // no file: the first run seeds; firstMonth = 2026-12
  const hook = sender();
  const r = await dd.run({ nowMs: ms("2026-12-22T13:00:00Z"), get: fakeGet({}), sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
  assert.strictEqual(r.action, "skip");
  assert.strictEqual(hook.sent.length, 0);
  assert.strictEqual(dd.loadState(statePath).firstMonth, "2026-12");
});

test("run: a failed post is not marked posted; from the 4th, Brandon gets one DM", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const fail = () => sender([{ ok: false, status: 404, body: "no_service" }, { ok: false, status: 404, body: "no_service" }]);
  const dm = sender();
  const r1 = await dd.run({ nowMs: JAN1, get: fakeGet({}), sendWebhook: fail(), sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r1.action, "failed");
  assert.ok(!dd.loadState(statePath).posted["2026-12"]);
  assert.strictEqual(dm.sent.length, 0, "not late yet on the 1st");
  const day4 = ms("2027-01-04T13:00:00Z");
  await dd.run({ nowMs: day4, get: fakeGet({}), sendWebhook: fail(), sendDm: dm, statePath, log: quiet });
  await dd.run({ nowMs: day4 + 86400e3, get: fakeGet({}), sendWebhook: fail(), sendDm: dm, statePath, log: quiet });
  assert.strictEqual(dm.sent.length, 1);
  assert.match(dm.sent[0].text, /December 1, 2026 to January 1, 2027.*no_service/);
});

test("run: a Stripe/vault failure on a due month also counts toward the late DM", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const dm = sender();
  const r = await dd.run({ nowMs: ms("2027-01-05T13:00:00Z"), get: fakeGet({ fail: "stripe 502 on events" }), sendWebhook: sender(), sendDm: dm, statePath, log: quiet });
  assert.strictEqual(r.action, "failed");
  assert.strictEqual(dm.sent.length, 1);
});

test("run --dry and --dm never touch the webhook or mark a month posted", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC);
  const hook = sender(), dm = sender();
  const dry = await dd.run({ args: ["--dry", "--month", "2026-12"], nowMs: JAN1, get: fakeGet({}), sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(dry.action, "dry");
  const viaDm = await dd.run({ args: ["--dm", "--month", "2026-12"], nowMs: JAN1, get: fakeGet({}), sendWebhook: hook, sendDm: dm, statePath, log: quiet });
  assert.strictEqual(viaDm.action, "dm");
  assert.strictEqual(hook.sent.length, 0);
  assert.strictEqual(dm.sent.length, 1);
  assert.ok(!dd.loadState(statePath).posted["2026-12"]);
});

test("run --capture records and never posts; --to-date refuses to run unattended", async () => {
  const statePath = tmpState();
  const hook = sender();
  const r = await dd.run({ args: ["--capture"], nowMs: JAN1, get: fakeGet({ disputes: [dispute("du_X", "lost", 100)] }), sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
  assert.strictEqual(r.action, "captured");
  assert.strictEqual(hook.sent.length, 0);
  await assert.rejects(dd.run({ args: ["--to-date"], nowMs: JAN1, get: fakeGet({}), sendWebhook: hook, sendDm: sender(), statePath, log: quiet }), /--to-date/);
});
```

**Step 2: Run the tests.** Expected: the 6 new tests FAIL (`dd.run is not a function`).

**Step 3: Implement.** Insert before `module.exports`:

```js
// ---- one run -------------------------------------------------------------------------------------------------
// → { action: "captured" | "skip" | "dry" | "dm" | "posted" | "failed", ... }
async function run({ args = [], nowMs = Date.now(), get, sendWebhook, sendDm, statePath = STATE_PATH, log = console.log }) {
  const has = (f) => args.includes(f);
  const monthArg = has("--month") ? args[args.indexOf("--month") + 1] : null;
  if (has("--month") && !/^\d{4}-\d{2}$/.test(String(monthArg))) throw new Error("--month needs YYYY-MM");
  const manual = has("--dry") || has("--dm");
  if (has("--to-date") && !manual) throw new Error("--to-date only goes with --dry or --dm");
  const today = ymdInTz(new Date(nowMs));
  const ym = has("--to-date") ? null : monthArg || prevYm(ymOf(today));
  const win = ym ? monthWindow(ym) : toDateWindow(nowMs);
  const state = loadState(statePath, nowMs);

  // The scheduled run: a month is due once, and never one from before the job started recording.
  const due = !manual && !has("--capture") && ym >= state.firstMonth && !state.posted[ym];
  async function failed(error) {
    state.lastError = `${ym}: ${error}`;
    if (due && Number(today.slice(8, 10)) >= LATE_DAY && !state.lateAlerted[ym]) {
      await sendDm({ text: `The dispute digest for ${win.label} hasn't posted yet. Last error: ${state.lastError}` });
      state.lateAlerted[ym] = nowMs;
    }
    saveState(statePath, state);
    log(`failed: ${state.lastError}`);
    return { action: "failed", error: state.lastError };
  }

  let disputes;
  try {
    const read = await fetchStripe(get, nowMs);
    disputes = read.disputes;
    capture(state, read, nowMs);
    saveState(statePath, state);
  } catch (e) {
    if (manual || has("--capture")) throw e;
    return failed(e.message);
  }
  if (has("--capture")) {
    log(`captured: ${Object.keys(state.decided).length} decided disputes on record`);
    return { action: "captured" };
  }
  if (!manual && !due) {
    const reason = ym < state.firstMonth ? `${ym} is before ${state.firstMonth}, the first month on record` : `${ym} already posted`;
    log(`skip: ${reason}`);
    return { action: "skip", reason };
  }

  let msg, fallback;
  try {
    const rows = [];
    for (const rec of decidedIn(state, win)) rows.push(toRow(rec, await emailFor(get, rec.charge)));
    const input = { label: win.label, pending: pendingCount(disputes), rows };
    msg = message(input);
    fallback = message(input, { tables: false });
  } catch (e) {
    if (manual) throw e;
    return failed(e.message);
  }
  if (has("--dry")) {
    log(JSON.stringify(msg, null, 2));
    return { action: "dry", msg };
  }
  if (has("--dm")) {
    const res = await deliver(sendDm, msg, fallback);
    log(`dm: ${JSON.stringify(res)}`);
    return { action: "dm", res };
  }
  const res = await deliver(sendWebhook, msg, fallback);
  if (!res.ok) return failed(`webhook ${res.status} ${res.body}`);
  state.posted[ym] = { at: nowMs, fellBack: Boolean(res.fellBack) };
  state.lastError = null;
  saveState(statePath, state);
  log(`posted ${ym}${res.fellBack ? ` (as lines: tables refused with ${res.firstError})` : ""}`);
  return { action: "posted", res };
}

async function main() {
  require("../env");
  const { WebClient } = require("@slack/web-api");
  const web = new WebClient(process.env.SLACK_BOT_TOKEN);
  const hook = process.env.DISPUTE_DIGEST_WEBHOOK_URL;
  const sendWebhook = (payload) => (hook ? postWebhook(hook, payload)
    : Promise.resolve({ ok: false, status: 0, body: "DISPUTE_DIGEST_WEBHOOK_URL not set" }));
  const sendDm = async (payload) => {
    try {
      await web.chat.postMessage({ channel: BRANDON, unfurl_links: false, unfurl_media: false, ...payload });
      return { ok: true, status: 200, body: "ok" };
    } catch (e) {
      return { ok: false, status: 400, body: (e.data && e.data.error) || e.message };
    }
  };
  const res = await run({ args: process.argv.slice(2), get: vaultGet(), sendWebhook, sendDm });
  if (res.action === "failed") process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`dispute digest: ${e.stack || e}`);
    process.exitCode = 1;
  });
}
```

Replace the exports line with the final one:
```js
module.exports = { STATE_PATH, OPEN, monthWindow, toDateWindow, prevYm, nextYm, emptyState, capture, decidedIn,
  pendingCount, money, reasonLabel, verdict, toRow, summary, message, postWebhook, deliver, listAll, fetchStripe,
  emailFor, loadState, saveState, run };
```

**Step 4: Run the tests.** Expected: `# tests 21`, `# pass 21`, `# fail 0`.

**Step 5: Run the whole suite** to make sure nothing else broke:
`ssh mio-air-ts 'cd ~/mio-da-server && PATH=$HOME/.local/node/bin:$PATH npm test 2>&1 | grep -E "^# (tests|pass|fail)"'`
Expected: `# fail 0`. If anything outside `disputeDigest.test.js` fails, it's someone else's in-progress file, since this task touches nothing else. Report which test fails and don't fix it.

**Step 6: Commit** (message `feat(dispute digest): scheduled run, capture, dry and DM modes`).

---

### Task 7: Confirm the webhook URL is stored (no printing)

**Step 1:**
```bash
ssh mio-air-ts 'grep -c "^DISPUTE_DIGEST_WEBHOOK_URL=https://hooks.slack.com/services/" ~/mio-da-server/.env'
```
Expected: `1`. If it's `0`, stop and ask Brandon to run the clipboard one-liner from the session (it writes the URL to the Air's `.env` without it appearing in chat).

---

### Task 8: Seed the state and check live numbers (read-only, sends nothing)

**Step 1: Seed.**
```bash
ssh mio-air-ts 'cd ~/mio-da-server && ~/.local/node/bin/node src/weekly/disputeDigest.js --capture'
```
Expected: `captured: N decided disputes on record`. N is roughly the account's whole decided history: 48 decided in the last year alone.

**Step 2: Check the state file without printing emails** (it holds none anyway):
```bash
ssh mio-air-ts 'cd ~/mio-da-server && ~/.local/node/bin/node -e "
const s=require(\"./data/dispute-digest-state.json\");
const dec=Object.values(s.decided).filter(r=>r.decidedAt && r.decidedAt>=Date.parse(\"2026-12-01T05:00:00Z\"));
console.log(\"firstMonth\",s.firstMonth,\"| december decided\",dec.length, dec.map(r=>r.status+\" \"+r.amount));"'
```
Expected: `firstMonth 2026-12 | december decided 3 [ 'lost 800', 'lost 4900', 'lost 4700' ]` (in any order), matching the preview Brandon saw, plus anything decided since Dec 21.

**Step 3: Dry run, month to date.** Print the summary lines only, no emails:
```bash
ssh mio-air-ts 'cd ~/mio-da-server && ~/.local/node/bin/node src/weekly/disputeDigest.js --dry --to-date | ~/.local/node/bin/node -e "
let t=\"\";process.stdin.on(\"data\",d=>t+=d).on(\"end\",()=>{const m=JSON.parse(t);m.blocks.filter(b=>b.type===\"header\"||b.type===\"section\").forEach(b=>console.log(b.text.text.split(\"\\n\")[0]))})"'
```
Expected:
```
Stripe Disputes - December 1, 2026 to December <today>, 2026
Currently Opened/Pending: 5   (or the current count)
*Win: 0 of 3 (0%) - $0.00 recovered*
*Loss: 3 of 3 (100%) - $104.00 refunded*
```

---

### Task 9: DM render check (ASK BRANDON FIRST)

**Step 1:** Ask Brandon: "Send the real job's month-to-date digest to your DM once, to confirm it matches the preview?" Only continue on a clear yes.

**Step 2:**
```bash
ssh mio-air-ts 'cd ~/mio-da-server && ~/.local/node/bin/node src/weekly/disputeDigest.js --dm --to-date'
```
Expected: `dm: {"ok":true,"status":200,"body":"ok"}`, and in Brandon's DM, the same layout as the approved preview.

**Note on two tables:** December has no wins, so this can't show two tables at once. That's covered without a team-visible test: if Slack refuses the tables on Jan 1, `deliver()` resends at once as lines with clickable links and logs `posted 2026-12 (as lines: …)`.

---

### Task 10: Schedule it (launchd, daily 08:00 ET)

**Files:**
- Create: `launchd/com.mioda.dispute-digest.plist` (the repo copy)
- Install: `~/Library/LaunchAgents/com.mioda.dispute-digest.plist`

**Step 1: Write the plist:**

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/Users/brandon/.local/node/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
	</dict>
	<key>Label</key>
	<string>com.mioda.dispute-digest</string>
	<key>ProgramArguments</key>
	<array>
		<string>/Users/brandon/.local/node/bin/node</string>
		<string>/Users/brandon/mio-da-server/src/weekly/disputeDigest.js</string>
	</array>
	<key>RunAtLoad</key>
	<false/>
	<key>StandardErrorPath</key>
	<string>/Users/brandon/mio-da-server/data/dispute-digest.log</string>
	<key>StandardOutPath</key>
	<string>/Users/brandon/mio-da-server/data/dispute-digest.log</string>
	<key>StartCalendarInterval</key>
	<dict>
		<key>Hour</key>
		<integer>8</integer>
		<key>Minute</key>
		<integer>0</integer>
	</dict>
	<key>WorkingDirectory</key>
	<string>/Users/brandon/mio-da-server</string>
</dict>
</plist>
```

The Air's clock is set to `America/Toronto` (checked 2026-12-21: `EST -0500`), so `Hour 8` is 08:00 Eastern year-round.

**Step 2: Install and load.** Don't kickstart.
```bash
ssh mio-air-ts 'cp ~/mio-da-server/launchd/com.mioda.dispute-digest.plist ~/Library/LaunchAgents/ && plutil -lint ~/Library/LaunchAgents/com.mioda.dispute-digest.plist && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.mioda.dispute-digest.plist && launchctl print gui/$(id -u)/com.mioda.dispute-digest | grep -E "state =|Hour|Minute"'
```
Expected: `OK`, then `state = not running` and the Hour 8 / Minute 0 lines.

**Step 3: Commit the plist** (message `feat(dispute digest): daily launchd job`).

**What happens next:**
- **Dec 22 to 31:** each daily run captures, then logs `skip: 2026-11 is before 2026-12, the first month on record`.
- **Jan 1, 08:00 ET:** the first post (December) goes to the Support Team DM.
- **Check after Jan 1:** `ssh mio-air-ts 'tail -5 ~/mio-da-server/data/dispute-digest.log'`.

---

### Task 11: Record it

**Step 1:** Write a project memory on the Mac:
- Path: `~/.claude/projects/-Users-brandon-Documents-Projects/memory/project_stripe_dispute_digest.md`.
- Content:
  - What it is and where it lives: job, state file, log.
  - The webhook route, and why there's no thread.
  - The first post date (2027-01-01).
  - How to test: `--dry` / `--dm`, only on Brandon's ask.
  - "never kickstart".
  - Link to [[reference_slack_bot_group_dm_split]].
- Add a one-line pointer in `MEMORY.md` next to that memory.

**Step 2:** The plan and design docs are already committed. Nothing gets pushed as part of this plan. Report back to Brandon:
- the commits;
- the seeded December numbers;
- the first scheduled post time.

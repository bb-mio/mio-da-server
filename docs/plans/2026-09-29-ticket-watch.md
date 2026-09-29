# Ticket Watch Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace the DA's rarely-firing SLA pass with a ticket watch that notes escalations, auto-closes thank-you reopens (shadow mode first), re-pings breached tickets every 4 business hours, and answers the weekly Bug Report Request with the dev-stage ticket list and urgency.

**Architecture:** New pure-logic modules (`opsHours`, `thankYou`, `escalation`, `ticketWatch.decide`, `bugReport.urgencyFor/formatReport`) plus thin I/O wrappers (`hubspotTickets`, `runTicketWatch`, `pollBugReportOnce`) with injected dependencies, so everything is unit-testable offline. `src/index.js` gets only a small wiring hunk, committed on its own. Design: `docs/plans/2026-09-29-ticket-watch-design.md`.

**Tech Stack:** Node 22 CommonJS, `node --test`, `@slack/web-api` (WebClient), `@slack/bolt` (button handler), `axios` (HubSpot REST), `better-sqlite3` store (`getMeta`/`setMeta`).

---

## Ground rules (read first)

- **Where:** everything runs on the Air: `ssh mio-air-ts`, then `cd ~/mio-da-server && export PATH=$HOME/.local/node/bin:$PATH`.
- **Other work in progress:** `src/index.js`, `src/hubspotClient.js`, `src/hubspotClient.test.js`, `src/successRunner.js`, `success/CLAUDE.md`, `mio-va/membership-io-hub-editor-api.md` and `src/successPreview*.js` hold another session's uncommitted work. **Never `git add -A` or `git commit -a`.** Add files by name. `index.js` changes are committed with the patch technique in Task 12. Do not edit `hubspotClient.js`.
- **Commits:** write the message to a file and `git commit -F <file>`. End every message with `Co-Authored-By: claude-flow <ruv@ruv.net>`.
- **Network:** any command that calls HubSpot or Slack from the Air: `node --network-family-autoselection-attempt-timeout=5000 …` (the Air's LAN latency trips Node's 250ms default).
- **Tests:** `node --test src/<name>.test.js` for one file; `npm test` for all (224 passing before this work).
- **Verified facts this plan relies on (2026-09-29):**
  - `hubspot.fetchOpenTickets({cap})` returns `{ id, subject, createdAt, priority, pipelineId, stageId, pipelineName, stageName, ownerEmail, lastCustomerResponseAt, url }`.
  - The store has `get("ticket", id)` → thread ts, `getMeta(k)`, `setMeta(k, v)`.
  - The ticket Slack client `ticketSlack.post({ text, thread_ts, blocks })` posts to `SLACK_TICKET_CHANNEL` (`C0BER0XHD2S`).
  - `sla.js` exports `slaStatusFor`, `stageIsOurCourt`, `mapPriority`, `Priority`, `toEst`, `businessHoursDeadline`, `warningReply`, `breachReply`, `fmtEst`, `PRIORITY_LABEL`.
  - The Escalate button confirms with `🚨 Escalated to <#CHANNEL>` and optionally ` — <permalink|view the escalation>`.
  - HubSpot `hs_timestamp` on emails is an ISO string. `hs_v2_date_entered_current_stage` exists on tickets. Every pipeline has exactly one stage with `metadata.ticketState === "CLOSED"`.
  - `SLACK_USER_TOKEN` has `search:read`. The bot token has `channels:history` and is in `C069EHJBV8W`.
  - The Bug Report Request bot id is `B076J3B6W1L`.

---

### Task 1: Posting window (`opsHours.js`)

**Files:**
- Create: `src/opsHours.js`
- Test: `src/opsHours.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const { canPostNow } = require("./opsHours");

test("Mon-Fri 08:00-18:00 America/New_York (EDT)", () => {
  assert.equal(canPostNow(new Date("2026-09-28T11:59:00Z")), false); // Mon 07:59 EDT
  assert.equal(canPostNow(new Date("2026-09-28T12:00:00Z")), true);  // Mon 08:00
  assert.equal(canPostNow(new Date("2026-09-28T21:59:00Z")), true);  // Mon 17:59
  assert.equal(canPostNow(new Date("2026-09-28T22:00:00Z")), false); // Mon 18:00
});

test("weekends are off", () => {
  assert.equal(canPostNow(new Date("2026-10-03T16:00:00Z")), false); // Sat noon
  assert.equal(canPostNow(new Date("2026-10-04T16:00:00Z")), false); // Sun noon
});

test("winter (EST) uses the same wall clock", () => {
  assert.equal(canPostNow(new Date("2026-12-07T12:30:00Z")), false); // Mon 07:30 EST
  assert.equal(canPostNow(new Date("2026-12-07T13:30:00Z")), true);  // Mon 08:30 EST
});
```

**Step 2: Run it to verify it fails**

Run: `node --test src/opsHours.test.js`
Expected: FAIL, `Cannot find module './opsHours'`

**Step 3: Write the implementation**

```js
// Posting window for the ticket watch and bug report: Mon-Fri 08:00-18:00
// America/New_York (Brandon, 2026-09-29: standard hours plus 2). The SLA *clock*
// stays sla.js's 09:00-17:00; this only gates when the DA may post.
const TZ = "America/New_York";
const START = Number(process.env.OPS_START_HOUR || 8);
const END = Number(process.env.OPS_END_HOUR || 18);

function nyParts(date) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour12: false, weekday: "short", hour: "2-digit" })
    .formatToParts(date).reduce((a, x) => ((a[x.type] = x.value), a), {});
  return { dow: p.weekday, hour: Number(p.hour === "24" ? 0 : p.hour) };
}

function canPostNow(now = new Date(), { start = START, end = END } = {}) {
  const { dow, hour } = nyParts(now instanceof Date ? now : new Date(now));
  if (dow === "Sat" || dow === "Sun") return false;
  return hour >= start && hour < end;
}

module.exports = { canPostNow };
```

**Step 4: Run it to verify it passes**

Run: `node --test src/opsHours.test.js`
Expected: PASS (3 tests)

**Step 5: Commit**

```bash
git add src/opsHours.js src/opsHours.test.js
printf '%s\n' "ticket watch: posting window Mon-Fri 8-6 ET (opsHours)" "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 2: Thank-you detector (`thankYou.js`)

**Files:**
- Create: `src/thankYou.js`
- Test: `src/thankYou.test.js`

**Step 1: Write the failing test** (real messages from the 2026-09-29 sample are marked)

```js
const test = require("node:test");
const assert = require("node:assert");
const { stripReply, isThankYouOnly } = require("./thankYou");

test("strips quoted history, quoted lines and Sent-from", () => {
  assert.equal(stripReply("Ok all done Marcus, thanks! On Mon, Sep 28, 2026 at 7:45 PM Marcus Cohoon from Membership.io < mobile@membership.io> wrote: > Hi Ginny, > In regard"), "Ok all done Marcus, thanks!");
  assert.equal(stripReply("Great, thanks!\nSent from my iPhone"), "Great, thanks!");
  assert.equal(stripReply("Merci !\n> old text\n> more"), "Merci !");
});

test("keeps the sign-off (it can be the thanks) but drops the signature below it", () => {
  assert.equal(stripReply("Thank you so much for your help!\n\nBest,\nSarah\nSarah Smith Coaching\n555-123-4567"), "Thank you so much for your help! Best,");
});

test("closes: pure thank-yous", () => {
  for (const t of [
    "Ok all done Marcus, thanks! On Mon, Sep 28, 2026 at 7:45 PM Marcus Cohoon from Membership.io < mobile@membership.io> wrote: > Hi Ginny", // real
    "Thank you so much for your help!\n\nBest,\nSarah\nSarah Smith Coaching\n555-123-4567",
    "Perfect, that worked. Have a great weekend!",
    "Great, thanks!\nSent from my iPhone",
  ]) assert.equal(isThankYouOnly(t).match, true, t);
});

test("stays open: new details, problems, questions, waiting", () => {
  const cases = [
    ["Thank you for checking this! The last digits on the card are: 2769 Other mail addresses possible are: info@lebenmithunden.eu", "details"], // real
    ["I still have not received a response on this. Please advise. Thank you, Liz Rocker Assistant", "still"],                                 // real
    ["Thanks! Quick question though, how do I add a second admin?", "question"],
    ["Thanks but it's still not working", "but"],
    ["No worries, I'll wait. Thanks", "wait"],
    ["Thanks, I'll try that and let you know", "try"],
    ["", "empty"],
    ["Sounds good.", "no thanks phrase"],
  ];
  for (const [t, why] of cases) assert.equal(isThankYouOnly(t).match, false, `${why}: ${t}`);
});

test("long messages never close", () => {
  const long = "Thanks! " + "word ".repeat(40);
  assert.match(isThankYouOnly(long).reason, /too long/);
});
```

**Step 2: Run it to verify it fails**

Run: `node --test src/thankYou.test.js`
Expected: FAIL, `Cannot find module './thankYou'`

**Step 3: Write the implementation**

```js
// thankYou — is a customer's latest email JUST a thank-you (safe to auto-close)?
// Deliberately strict: a false "yes" closes a real customer's open question.
// Anything borderline returns false and the ticket falls under normal SLA.

const QUOTE_MARKERS = [
  /\bOn\s(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|\d{1,2}[\/.-]|[A-Z][a-z]{2,8}\s\d)[^\n]{0,240}?\bwrote:/i, // "On Mon, Sep 28, 2026 at … wrote:"
  /^\s*From:\s/im,
  /-{2,}\s*Original Message\s*-{2,}/i,
  /\bLe\s[^\n]{0,160}?a écrit\s*:/i,
  /\bEl\s[^\n]{0,160}?escribió\s*:/i,
  /^\s*Sent from my\b/im,
  /^_{5,}\s*$/m,
];
const SIGN_OFF = /^(?:thanks|thank you|many thanks|thanks again|cheers|best|regards|kind regards|warm regards|warmly|sincerely|xo+|with gratitude)[\s,!.]*$/i;

function stripReply(text) {
  let s = String(text || "").replace(/\r\n?/g, "\n");
  let cut = s.length;
  for (const re of QUOTE_MARKERS) { const m = re.exec(s); if (m && m.index < cut) cut = m.index; }
  s = s.slice(0, cut);
  let lines = s.split("\n").filter((l) => !/^\s*>/.test(l)).map((l) => l.trim());
  const dash = lines.findIndex((l) => l === "--" || l === "-- ");
  if (dash >= 0) lines = lines.slice(0, dash);
  const off = lines.findIndex((l) => SIGN_OFF.test(l));
  if (off >= 0) lines = lines.slice(0, off + 1); // keep the sign-off line, drop name/phone/links below it
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

const THANKS = /\b(?:thanks|thank\s?you|thx|ty|cheers|appreciate(?:d| it)?|grateful|all set|all good|all done|that worked|works now|working now|perfect|sorted|resolved|got it|brilliant|awesome)\b/i;
const BLOCK = /\?|n't\b|\b(?:still|not|no longer|never|issues?|problems?|errors?|broken|bug|but|however|although|also|another|questions?|please advise|how|when|why|where|can you|could you|would you|will you|urgent|asap|refund|cancel|wait|waiting|pending|updates?|let me know|let you know|hear back|hear from|look forward|try|trying|test|testing|see if|follow up|soon)\b/i;
const DETAILS = /https?:\/\/|www\.|\S+@\S+\.\S+|\d{3,}/i;
const MAX_WORDS = 30;

function isThankYouOnly(raw) {
  const text = stripReply(raw);
  if (!text) return { match: false, reason: "empty" };
  const words = text.split(/\s+/).length;
  if (words > MAX_WORDS) return { match: false, reason: `too long (${words} words)` };
  if (!THANKS.test(text)) return { match: false, reason: "no thanks/closure phrase" };
  const b = text.match(BLOCK);
  if (b) return { match: false, reason: `contains "${b[0]}"` };
  if (DETAILS.test(text)) return { match: false, reason: "new details (link, email or number)" };
  return { match: true, reason: "thanks only", text };
}

module.exports = { stripReply, isThankYouOnly };
```

**Step 4: Run it to verify it passes**

Run: `node --test src/thankYou.test.js`
Expected: PASS (5 tests). If a real-sample case fails, fix the regex, not the test: those strings are the calibration set from the design.

**Step 5: Commit**

```bash
git add src/thankYou.js src/thankYou.test.js
printf '%s\n' "ticket watch: strict thank-you detector (thankYou)" "" "Calibrated on the 2026-09-29 in-our-court sample: \"Ok all done Marcus, thanks!\" closes; card digits and \"still ... please advise\" stay open." "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 3: HubSpot helpers (`hubspotTickets.js`)

Own module because `hubspotClient.js` is another session's WIP, and its `getTicketEmails` returns `ts: 0` for every email (it does `Number()` on an ISO string).

**Files:**
- Create: `src/hubspotTickets.js`
- Test: `src/hubspotTickets.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const { createHubspotTickets } = require("./hubspotTickets");

function fakeHttp(routes) {
  const calls = [];
  const h = (method) => async (url, a) => {
    calls.push({ method, url, body: method === "get" ? undefined : a });
    for (const [re, fn] of routes) if (re.test(`${method.toUpperCase()} ${url}`)) return { data: fn(url, a) };
    throw new Error(`no route ${method} ${url}`);
  };
  return { calls, get: h("get"), post: h("post"), patch: h("patch") };
}

test("emails: ISO timestamps parsed, sorted oldest-first, inbound flagged, last N ids", async () => {
  const http = fakeHttp([
    [/GET .*tickets\/77\/associations\/emails/, () => ({ results: [{ toObjectId: 1 }, { toObjectId: 2 }, { toObjectId: 3 }] })],
    [/POST .*emails\/batch\/read/, (u, body) => ({ results: body.inputs.map(({ id }) => ({ id, properties: {
      hs_email_direction: id === "3" ? "INCOMING_EMAIL" : "EMAIL", hs_email_text: `t${id}`, hs_email_from_email: "x@y.co",
      hs_timestamp: { 2: "2026-09-27T10:00:00Z", 3: "2026-09-28T10:00:00Z" }[id] } })) })],
  ]);
  const hs = createHubspotTickets({ token: "t", http });
  const e = await hs.emails("77", 2);
  assert.deepEqual(e.map((x) => x.id), ["2", "3"]);
  assert.equal(e[1].inbound, true);
  assert.equal(e[1].ts, Date.parse("2026-09-28T10:00:00Z"));
  assert.equal(http.calls[1].body.inputs.length, 2);
});

test("stageEnteredAt, closedStageFor, setStage", async () => {
  const http = fakeHttp([
    [/GET .*tickets\/77\?properties=hs_v2_date_entered_current_stage/, () => ({ properties: { hs_v2_date_entered_current_stage: "2026-09-15T12:00:00Z" } })],
    [/GET .*pipelines\/tickets/, () => ({ results: [{ id: "p1", stages: [{ id: "s1", metadata: { ticketState: "OPEN" } }, { id: "s9", metadata: { ticketState: "CLOSED" } }] }] })],
    [/PATCH .*tickets\/77$/, () => ({})],
  ]);
  const hs = createHubspotTickets({ token: "t", http });
  assert.equal(await hs.stageEnteredAt("77"), Date.parse("2026-09-15T12:00:00Z"));
  assert.equal(await hs.closedStageFor("p1"), "s9");
  assert.equal(await hs.closedStageFor("nope"), null);
  await hs.setStage("77", "s9");
  assert.deepEqual(http.calls.at(-1).body, { properties: { hs_pipeline_stage: "s9" } });
});

test("a ticket with no emails returns []", async () => {
  const http = fakeHttp([[/GET .*associations\/emails/, () => ({ results: [] })]]);
  assert.deepEqual(await createHubspotTickets({ token: "t", http }).emails("1"), []);
});
```

**Step 2: Run it to verify it fails**

Run: `node --test src/hubspotTickets.test.js`
Expected: FAIL, `Cannot find module './hubspotTickets'`

**Step 3: Write the implementation**

```js
// hubspotTickets — the few HubSpot calls the ticket watch and bug report need,
// kept out of hubspotClient.js (another session's WIP). Emails come back with
// REAL timestamps: hs_timestamp is an ISO string, so it is Date.parse'd.
// The only write is setStage (auto-close and its Reopen button).
const API = "https://api.hubapi.com";

function createHubspotTickets({ token = process.env.HUBSPOT_TOKEN, http = require("axios") } = {}) {
  const auth = () => ({ headers: { Authorization: `Bearer ${token}` }, timeout: 20000 });
  let closedByPipeline = null;

  async function emails(ticketId, limit = 10) {
    const a = await http.get(`${API}/crm/v4/objects/tickets/${ticketId}/associations/emails`, auth());
    const ids = ((a.data && a.data.results) || []).map((r) => String(r.toObjectId)).slice(-limit); // ids grow over time
    if (!ids.length) return [];
    const b = await http.post(`${API}/crm/v3/objects/emails/batch/read`, {
      properties: ["hs_email_text", "hs_email_direction", "hs_timestamp", "hs_email_from_email"],
      inputs: ids.map((id) => ({ id })),
    }, auth());
    return ((b.data && b.data.results) || []).map((e) => {
      const p = e.properties || {};
      return { id: String(e.id), direction: p.hs_email_direction || "", inbound: /INCOMING/i.test(p.hs_email_direction || ""),
        text: p.hs_email_text || "", from: p.hs_email_from_email || "", ts: Date.parse(p.hs_timestamp) || 0 };
    }).sort((x, y) => x.ts - y.ts);
  }

  async function stageEnteredAt(ticketId) {
    const r = await http.get(`${API}/crm/v3/objects/tickets/${ticketId}?properties=hs_v2_date_entered_current_stage`, auth());
    return Date.parse(((r.data && r.data.properties) || {}).hs_v2_date_entered_current_stage) || null;
  }

  async function closedStageFor(pipelineId) {
    if (!closedByPipeline) {
      const r = await http.get(`${API}/crm/v3/pipelines/tickets`, auth());
      closedByPipeline = {};
      for (const p of (r.data && r.data.results) || []) {
        const s = (p.stages || []).find((x) => (x.metadata || {}).ticketState === "CLOSED");
        if (s) closedByPipeline[String(p.id)] = String(s.id);
      }
    }
    return closedByPipeline[String(pipelineId)] || null;
  }

  async function setStage(ticketId, stageId) {
    await http.patch(`${API}/crm/v3/objects/tickets/${ticketId}`, { properties: { hs_pipeline_stage: String(stageId) } }, auth());
  }

  return { emails, stageEnteredAt, closedStageFor, setStage };
}

module.exports = { createHubspotTickets };
```

**Step 4: Run it to verify it passes**

Run: `node --test src/hubspotTickets.test.js`
Expected: PASS (3 tests)

**Step 5: Commit**

```bash
git add src/hubspotTickets.js src/hubspotTickets.test.js
printf '%s\n' "ticket watch: HubSpot helpers with real email timestamps (hubspotTickets)" "" "hubspotClient.getTicketEmails returns ts 0 for every email (Number() on an ISO string); this module Date.parses it. hubspotClient.js is another session's WIP, so it is not touched." "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 4: Escalation finder (`escalation.js`)

**Files:**
- Create: `src/escalation.js`
- Test: `src/escalation.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const { findEscalation } = require("./escalation");

const T = { id: "48729293202", stageName: "Waiting on us", url: "https://app.hubspot.com/contacts/23365482/record/0-5/48729293202" };

test("the DA Escalate button's confirmation wins", async () => {
  const msgs = [{ text: "hi" }, { text: "🚨 Escalated to <#C069EHJBV8W> — <https://x.slack.com/p1|view the escalation>." }];
  assert.deepEqual(await findEscalation({ ticket: T, threadMessages: msgs }), { source: "da-escalate", where: "<#C069EHJBV8W>", link: "https://x.slack.com/p1" });
});

test("the dev-team HubSpot stage counts as escalated", async () => {
  const r = await findEscalation({ ticket: { ...T, stageName: "Waiting on Development Team Action" } });
  assert.equal(r.source, "stage");
});

test("Slack search: a hit outside the DA channel counts, the DA channel doesn't", async () => {
  const hits = [
    { channelId: "C0BER0XHD2S", permalink: "p-own", text: `ticket ${T.id}` },
    { channelId: "C069EHJBV8W", permalink: "p-eng", text: `see ${T.url}` },
  ];
  const r = await findEscalation({ ticket: T, searchSlack: async () => hits, ownChannel: "C0BER0XHD2S" });
  assert.deepEqual(r, { source: "slack", where: "<#C069EHJBV8W>", link: "p-eng" });
  assert.equal(await findEscalation({ ticket: T, searchSlack: async () => [hits[0]], ownChannel: "C0BER0XHD2S" }), null);
});

test("nothing found → null (and no search when none is given)", async () => {
  assert.equal(await findEscalation({ ticket: T }), null);
});
```

**Step 2: Run it to verify it fails**

Run: `node --test src/escalation.test.js`
Expected: FAIL, `Cannot find module './escalation'`

**Step 3: Write the implementation**

```js
// escalation — has this ticket been escalated anywhere? First hit wins:
//   1. the DA's Escalate button confirmation in the ticket's thread
//   2. a HubSpot "Waiting on Development Team Action" stage
//   3. Slack search (user token) finding the ticket id/link in another channel
const DA_ESCALATE = /🚨 Escalated to <#([A-Z0-9]+)(?:\|[^>]*)?>(?: — <([^|>]+)\|view the escalation>)?/;
const DEV_STAGE = /Development Team Action/i;

async function findEscalation({ ticket, threadMessages = [], searchSlack = null, ownChannel = "" }) {
  for (const m of threadMessages) {
    const x = DA_ESCALATE.exec(String((m && m.text) || ""));
    if (x) return { source: "da-escalate", where: `<#${x[1]}>`, link: x[2] || null };
  }
  if (DEV_STAGE.test(ticket.stageName || "")) return { source: "stage", where: `HubSpot (${ticket.stageName})`, link: ticket.url || null };
  if (searchSlack) {
    const id = String(ticket.id);
    const hit = ((await searchSlack(id)) || []).find((h) => h.channelId && h.channelId !== ownChannel && String(h.text || "").includes(id));
    if (hit) return { source: "slack", where: `<#${hit.channelId}>`, link: hit.permalink || null };
  }
  return null;
}

module.exports = { findEscalation, DEV_STAGE };
```

**Step 4: Run it to verify it passes**

Run: `node --test src/escalation.test.js`
Expected: PASS (4 tests)

**Step 5: Commit**

```bash
git add src/escalation.js src/escalation.test.js
printf '%s\n' "ticket watch: escalation finder (DA escalate, dev stage, Slack search)" "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 5: The per-ticket decision (`ticketWatch.decide`)

**Files:**
- Create: `src/ticketWatch.js`
- Test: `src/ticketWatch.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const { decide } = require("./ticketWatch");

const MON_0900 = "2026-09-28T13:00:00Z"; // Mon 09:00 EDT
const at = (iso) => new Date(iso);
const ticket = (over = {}) => ({ id: "1", stageName: "Waiting on us", stageId: "s-us", pipelineId: "p1", priority: "MEDIUM", ...over });
const res = (status) => ({ status, priority: "P3", tier: "grow", deadlineEst: 0, overdueMinutes: 30 });
const ours = { id: "e1", inbound: false }, theirs = { id: "e2", inbound: true };
const types = (d) => d.actions.map((a) => a.type + (a.level ? ":" + a.level : ""));

test("escalation: one note, then silence (no SLA pings)", () => {
  const esc = { source: "stage", where: "HubSpot", link: null };
  const d1 = decide({ ticket: ticket(), state: {}, now: at(MON_0900), escalation: esc, slaRes: res("breached") });
  assert.deepEqual(types(d1), ["escalated"]);
  const d2 = decide({ ticket: ticket(), state: d1.state, now: at(MON_0900), escalation: esc, slaRes: res("breached") });
  assert.deepEqual(types(d2), []);
});

test("thank-you after our reply: shadow by default, close when on, never twice for the same email", () => {
  const base = { ticket: ticket(), state: {}, now: at(MON_0900), escalation: null, emails: [ours, theirs], thankYou: { match: true, text: "thanks!" }, slaRes: res("breached") };
  assert.deepEqual(types(decide(base)), ["shadow-close"]);
  const on = decide({ ...base, autoclose: "on" });
  assert.deepEqual(types(on), ["close"]);
  assert.equal(on.actions[0].fromStage, "s-us");
  assert.deepEqual(types(decide({ ...base, autoclose: "on", state: on.state })), ["sla:breached"]); // same email: no re-close
  assert.deepEqual(types(decide({ ...base, autoclose: "off" })), ["sla:breached"]);
});

test("thank-you with nothing of ours before it is not a reopen", () => {
  const d = decide({ ticket: ticket(), state: {}, now: at(MON_0900), emails: [{ id: "a", inbound: true }, theirs], thankYou: { match: true, text: "thanks" }, slaRes: res("ok"), autoclose: "on" });
  assert.deepEqual(types(d), []);
});

test("SLA: warning once, breach once, re-ping every 4 business hours", () => {
  const w = decide({ ticket: ticket(), state: {}, now: at(MON_0900), slaRes: res("warning") });
  assert.deepEqual(types(w), ["sla:warning"]);
  assert.deepEqual(types(decide({ ticket: ticket(), state: w.state, now: at(MON_0900), slaRes: res("warning") })), []);
  const b = decide({ ticket: ticket(), state: w.state, now: at(MON_0900), slaRes: res("breached") });
  assert.deepEqual(types(b), ["sla:breached"]);
  assert.deepEqual(types(decide({ ticket: ticket(), state: b.state, now: at("2026-09-28T16:59:00Z"), slaRes: res("breached") })), []); // 12:59
  const r = decide({ ticket: ticket(), state: b.state, now: at("2026-09-28T17:00:00Z"), slaRes: res("breached") });            // 13:00
  assert.deepEqual(types(r), ["sla:reping"]);
  assert.equal(r.state.lastPingAt, "2026-09-28T17:00:00.000Z");
});

test("customer replies (ok) or ball leaves our court → state resets", () => {
  const st = { sla: "breached", lastPingAt: MON_0900 };
  assert.equal(decide({ ticket: ticket(), state: st, now: at(MON_0900), slaRes: res("ok") }).state.sla, "");
  assert.equal(decide({ ticket: ticket({ stageName: "Waiting on contact" }), state: st, now: at(MON_0900), slaRes: null }).state.sla, "");
});
```

**Step 2: Run it to verify it fails**

Run: `node --test src/ticketWatch.test.js`
Expected: FAIL, `Cannot find module './ticketWatch'`

**Step 3: Write the implementation** (`src/ticketWatch.js`, first part)

```js
// ticketWatch — one pass over open tickets (six mapped owners only): note
// escalations, auto-close thank-you reopens (shadow mode first), and SLA pings
// (75% warning, breach, re-ping every 4 business hours). Replaces pollSlaOnce.
// Design: docs/plans/2026-09-29-ticket-watch-design.md
const sla = require("./sla");

const REPING_HOURS = Number(process.env.SLA_REPING_BUSINESS_HOURS || 4);

// Pure: what should happen to this ticket now? Returns { actions, state }.
// Order matters: escalated → nothing else; a thank-you close → no SLA ping.
function decide({ ticket, state = {}, now, escalation = null, emails = [], thankYou = null, slaRes = null, autoclose = "shadow" }) {
  const next = { ...state };
  const actions = [];

  if (escalation) {
    if (!state.escalated) { actions.push({ type: "escalated", ...escalation }); next.escalated = escalation.where; }
    return { actions, state: next };
  }

  const ourCourt = sla.stageIsOurCourt(ticket.stageName);
  if (ourCourt && autoclose !== "off") {
    const latest = emails[emails.length - 1], before = emails[emails.length - 2];
    if (latest && latest.inbound && before && !before.inbound && thankYou && thankYou.match && state.closedEmailId !== latest.id) {
      actions.push({ type: autoclose === "on" ? "close" : "shadow-close", emailId: latest.id, quote: thankYou.text, fromStage: ticket.stageId });
      next.closedEmailId = latest.id;
      return { actions, state: next };
    }
  }

  if (!ourCourt || !slaRes) {
    if (state.sla) { next.sla = ""; next.lastPingAt = null; }
    return { actions, state: next };
  }
  const stamp = now.toISOString();
  if (slaRes.status === "breached") {
    if (state.sla !== "breached") {
      actions.push({ type: "sla", level: "breached", res: slaRes }); next.sla = "breached"; next.lastPingAt = stamp;
    } else if (state.lastPingAt && sla.toEst(now) >= sla.businessHoursDeadline(state.lastPingAt, REPING_HOURS)) {
      actions.push({ type: "sla", level: "reping", res: slaRes }); next.lastPingAt = stamp;
    }
  } else if (slaRes.status === "warning") {
    if (!state.sla) { actions.push({ type: "sla", level: "warning", res: slaRes }); next.sla = "warning"; next.lastPingAt = stamp; }
  } else if (state.sla) {
    next.sla = ""; next.lastPingAt = null; // customer replied: clock restarted
  }
  return { actions, state: next };
}

module.exports = { decide };
```

**Step 4: Run it to verify it passes**

Run: `node --test src/ticketWatch.test.js`
Expected: PASS (5 tests)

**Step 5: Commit**

```bash
git add src/ticketWatch.js src/ticketWatch.test.js
printf '%s\n' "ticket watch: per-ticket decision (escalated > thank-you close > SLA)" "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 6: Thread messages (`ticketWatch.messageFor`)

**Files:**
- Modify: `src/ticketWatch.js` (add `messageFor`, `mentionFor`; extend `module.exports`)
- Test: `src/ticketWatch.test.js` (append)

**Step 1: Append the failing test**

```js
const { messageFor, mentionFor } = require("./ticketWatch");

test("messages: owner mention in text (that's what notifies), Reopen button on a real close", () => {
  const t = ticket({ ownerEmail: "Remshar@searchie.io" });
  const mention = mentionFor(t, { "remshar@searchie.io": "U123" });
  assert.equal(mention, "<@U123>");
  assert.equal(mentionFor(ticket({ ownerEmail: "kat.b@membership.io" }), { "remshar@searchie.io": "U123" }), "");

  const close = messageFor({ type: "close", quote: "Ok all done, thanks!", fromStage: "s-us" }, { ticket: t, mention });
  assert.match(close.text, /Closed as resolved.*<@U123>/);
  assert.match(close.text, /> Ok all done, thanks!/);
  const btn = close.blocks.at(-1).elements[0];
  assert.equal(btn.action_id, "ticket_reopen");
  assert.equal(btn.value, "1|s-us");

  assert.match(messageFor({ type: "shadow-close", quote: "thanks!" }, { ticket: t, mention }).text, /Would close as resolved/);
  assert.match(messageFor({ type: "escalated", where: "<#C1>", link: "https://p" }, { ticket: t, mention }).text, /Escalated.*<#C1>.*SLA pings are paused/);
  const rp = messageFor({ type: "sla", level: "reping", res: { priority: "P3", tier: "grow", deadlineEst: Date.UTC(2026, 8, 28, 17), overdueMinutes: 245 } }, { ticket: t, mention });
  assert.match(rp.text, /Still past SLA.*<@U123>.*4h 5m overdue/);
});
```

**Step 2: Run it to verify it fails**

Run: `node --test src/ticketWatch.test.js`
Expected: FAIL, `messageFor is not a function`

**Step 3: Add to `src/ticketWatch.js`** (above `module.exports`, and export the two functions)

```js
function mentionFor(ticket, mapping = {}) {
  const id = ticket.ownerEmail && mapping[String(ticket.ownerEmail).toLowerCase()];
  return id ? `<@${id}>` : "";
}
const quoteOf = (s) => String(s || "").slice(0, 300).split("\n").map((l) => `> ${l}`).join("\n");
const overdue = (m) => (m < 60 ? `${m}m overdue` : `${Math.floor(m / 60)}h ${m % 60}m overdue`);

// Slack only notifies on mentions in `text`, so the mention always lives there.
function messageFor(action, { ticket, mention }) {
  switch (action.type) {
    case "escalated":
      return { text: `📌 *Escalated* in ${action.where}${action.link ? ` (<${action.link}|view>)` : ""}. SLA pings are paused for this ticket.` };
    case "shadow-close":
      return { text: `🧪 *Would close as resolved* (test mode, nothing changed in HubSpot). The customer's latest reply looks like a thank-you:\n${quoteOf(action.quote)}` };
    case "close": {
      const text = `✅ *Closed as resolved* ${mention}: the customer's latest reply was a thank-you.\n${quoteOf(action.quote)}`;
      return { text, blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "↩️ Reopen", emoji: true }, action_id: "ticket_reopen", value: `${ticket.id}|${action.fromStage}` }] },
      ] };
    }
    case "sla": {
      const r = { ...action.res, mention };
      if (action.level === "warning") return { text: sla.warningReply(r) };
      if (action.level === "breached") return { text: sla.breachReply(r) };
      return { text: `⏰ *Still past SLA* ${mention}: this ${sla.PRIORITY_LABEL[r.priority]} ticket was due *${sla.fmtEst(r.deadlineEst)}* (${overdue(r.overdueMinutes)}). I'll remind again in ${REPING_HOURS} business hours unless it's answered or escalated.` };
    }
    default:
      throw new Error(`unknown action ${action.type}`);
  }
}
```

Change the export line to: `module.exports = { decide, messageFor, mentionFor };`

**Step 4: Run it to verify it passes**

Run: `node --test src/ticketWatch.test.js`
Expected: PASS (6 tests)

**Step 5: Commit**

```bash
git add src/ticketWatch.js src/ticketWatch.test.js
printf '%s\n' "ticket watch: thread messages + Reopen button" "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 7: The pass itself (`runTicketWatch`)

**Files:**
- Modify: `src/ticketWatch.js` (add `loadState`, `saveState`, `runTicketWatch`; export `runTicketWatch`)
- Test: `src/ticketWatch.test.js` (append)

**Step 1: Append the failing test**

```js
const { runTicketWatch } = require("./ticketWatch");

function world({ tickets, emails = {}, threads = {} }) {
  const meta = new Map(), posts = [], stages = [];
  const store = { get: (s, id) => threads[id], getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v), set: (s, id, ts) => { threads[id] = ts; } };
  return {
    meta, posts, stages, store,
    hubspot: { fetchOpenTickets: async () => tickets, fetchTierAcv: async () => null },
    hsTickets: { emails: async (id) => emails[id] || [], closedStageFor: async () => "closed-1", setStage: async (id, s) => stages.push([id, s]) },
    slack: { post: async (m) => { posts.push(m); return { ts: "9.9" }; } },
  };
}
const OLD = "2026-09-20T12:00:00Z"; // a week before: breached by Monday

test("run: only mapped owners, outside hours does nothing, state saved after posting", async () => {
  const w = world({
    tickets: [
      { id: "1", stageName: "Waiting on us", ownerEmail: "zyra@membership.io", createdAt: OLD, priority: "MEDIUM" },
      { id: "2", stageName: "Waiting on us", ownerEmail: "kat.b@membership.io", createdAt: OLD, priority: "MEDIUM" },
    ],
    threads: { 1: "1.1", 2: "2.2" },
  });
  const deps = { ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900) };
  assert.deepEqual(await runTicketWatch({ ...deps, canPost: () => false }), { skipped: "outside hours", posts: 0 });
  const r = await runTicketWatch({ ...deps, canPost: () => true });
  assert.equal(r.posts, 1);
  assert.equal(w.posts[0].thread_ts, "1.1");
  assert.match(w.posts[0].text, /SLA breach.*<@UZ>/);
  assert.equal(JSON.parse(w.meta.get("watch:1")).sla, "breached");
  assert.equal(w.meta.get("watch:2"), undefined); // kat.b is not one of the six
  assert.equal((await runTicketWatch({ ...deps, canPost: () => true })).posts, 0); // no double ping
});

test("run: live close moves the HubSpot stage BEFORE posting; a failed stage change posts nothing", async () => {
  const tickets = [{ id: "5", stageName: "Waiting on us", stageId: "s-us", pipelineId: "p1", ownerEmail: "zyra@membership.io", createdAt: OLD }];
  const emails = { 5: [{ id: "e1", inbound: false, text: "Here's the fix" }, { id: "e2", inbound: true, text: "Ok all done, thanks!" }] };
  const w = world({ tickets, emails, threads: { 5: "5.5" } });
  await runTicketWatch({ ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true, autoclose: "on" });
  assert.deepEqual(w.stages, [["5", "closed-1"]]);
  assert.match(w.posts[0].text, /Closed as resolved/);

  const w2 = world({ tickets, emails, threads: { 5: "5.5" } });
  w2.hsTickets.setStage = async () => { throw new Error("403"); };
  await runTicketWatch({ ...w2, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true, autoclose: "on", log: () => {} });
  assert.equal(w2.posts.length, 0);
  assert.equal(w2.meta.get("watch:5"), undefined); // retried next poll
});

test("run: Slack search only when about to ping; a hit becomes an escalation note instead", async () => {
  const w = world({ tickets: [{ id: "7", stageName: "Waiting on us", ownerEmail: "zyra@membership.io", createdAt: OLD }], threads: { 7: "7.7" } });
  let searches = 0;
  const searchSlack = async () => { searches++; return [{ channelId: "C069EHJBV8W", permalink: "p", text: "ticket 7" }]; };
  await runTicketWatch({ ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true, searchSlack, ownChannel: "C0BER0XHD2S" });
  assert.equal(searches, 1);
  assert.match(w.posts[0].text, /Escalated.*<#C069EHJBV8W>/);
});

test("run: legacy sla:<id> state is honored (no re-ping storm on rollout)", async () => {
  const w = world({ tickets: [{ id: "8", stageName: "Waiting on us", ownerEmail: "zyra@membership.io", createdAt: OLD }], threads: { 8: "8.8" } });
  w.meta.set("sla:8", "breached");
  await runTicketWatch({ ...w, mapping: { "zyra@membership.io": "UZ" }, now: at(MON_0900), canPost: () => true });
  assert.equal(w.posts.length, 0);
});
```

**Step 2: Run it to verify it fails**

Run: `node --test src/ticketWatch.test.js`
Expected: FAIL, `runTicketWatch is not a function`

**Step 3: Add to `src/ticketWatch.js`**

```js
const { canPostNow } = require("./opsHours");
const { findEscalation } = require("./escalation");
const { isThankYouOnly } = require("./thankYou");

// State per ticket in meta `watch:<id>`. The old pass used `sla:<id>` (a bare
// status); read it once so tickets it already pinged aren't pinged again, and
// start their re-ping clock at rollout.
function loadState(store, id, now) {
  let s = {};
  try { s = JSON.parse(store.getMeta(`watch:${id}`) || "{}"); } catch {}
  if (!("sla" in s)) {
    const legacy = store.getMeta(`sla:${id}`) || "";
    s.sla = legacy;
    if (legacy) s.lastPingAt = now.toISOString();
  }
  return s;
}
const saveState = (store, id, s) => store.setMeta(`watch:${id}`, JSON.stringify(s));

async function runTicketWatch({
  hubspot, hsTickets, slack, store, mapping = {}, readThread = async () => [], searchSlack = null, ownChannel = "",
  postCard = null, log = () => {}, now = new Date(), autoclose = process.env.TICKET_AUTOCLOSE || "shadow", canPost = canPostNow,
}) {
  if (!canPost(now)) return { skipped: "outside hours", posts: 0 };
  const open = await hubspot.fetchOpenTickets({ cap: 500 });
  let posts = 0;
  for (const t of open) {
    const mention = mentionFor(t, mapping);
    if (!mention) continue; // the six mapped owners only (Brandon, 2026-09-29)
    try {
      const state = loadState(store, t.id, now);
      let thread_ts = store.get("ticket", t.id) || null;
      const threadMessages = thread_ts ? await readThread(thread_ts) : [];
      let escalation = await findEscalation({ ticket: t, threadMessages, ownChannel });
      const ourCourt = sla.stageIsOurCourt(t.stageName);

      let emails = [], thankYou = null;
      if (ourCourt && autoclose !== "off" && !escalation) {
        emails = await hsTickets.emails(t.id, 4);
        const latest = emails[emails.length - 1];
        if (latest && latest.inbound) thankYou = isThankYouOnly(latest.text);
      }
      let slaRes = null;
      if (ourCourt) {
        const pr = sla.mapPriority(t.priority);
        const acv = pr === sla.Priority.P1 || pr === sla.Priority.P2 ? await hubspot.fetchTierAcv(t.id).catch(() => null) : null;
        slaRes = sla.slaStatusFor({ createdAt: t.createdAt, lastCustomerResponseAt: t.lastCustomerResponseAt, hsPriority: t.priority, acv }, now);
      }

      let d = decide({ ticket: t, state, now, escalation, emails, thankYou, slaRes, autoclose });
      // Slack search is rate-limited: only look when an SLA ping is about to go out.
      if (!escalation && searchSlack && d.actions.some((a) => a.type === "sla")) {
        escalation = await findEscalation({ ticket: t, searchSlack, ownChannel });
        if (escalation) d = decide({ ticket: t, state, now, escalation, emails, thankYou, slaRes, autoclose });
      }
      if (!d.actions.length) { saveState(store, t.id, d.state); continue; }

      if (!thread_ts && postCard) { await postCard(t); thread_ts = store.get("ticket", t.id) || null; }
      if (!thread_ts) { log(`ticket watch: no thread for ${t.id}, skipped`); continue; }
      for (const a of d.actions) {
        if (a.type === "close") {
          const closed = await hsTickets.closedStageFor(t.pipelineId);
          if (!closed) throw new Error(`no closed stage for pipeline ${t.pipelineId}`);
          await hsTickets.setStage(t.id, closed); // before posting: never announce a close that didn't happen
        }
        await slack.post({ ...messageFor(a, { ticket: t, mention }), thread_ts });
        posts++;
        log(`ticket watch: ${a.type}${a.level ? ":" + a.level : ""} on ${t.id} (${t.ownerEmail})`);
      }
      saveState(store, t.id, d.state); // only after every post succeeded
    } catch (e) {
      log(`ticket watch: ${t.id} skipped (${e.message})`);
    }
  }
  return { posts };
}
```

Change the export line to: `module.exports = { decide, messageFor, mentionFor, runTicketWatch };`

**Step 4: Run it to verify it passes**

Run: `node --test src/ticketWatch.test.js`
Expected: PASS (10 tests)

**Step 5: Commit**

```bash
git add src/ticketWatch.js src/ticketWatch.test.js
printf '%s\n' "ticket watch: the pass (six owners, hours gate, close-before-post, lazy Slack search, legacy sla: state)" "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 8: Reopen button + wiring helpers

**Files:**
- Modify: `src/ticketWatch.js` (add `register`, `depsFromEnv`, `parseMapping`; export them)
- Test: `src/ticketWatch.test.js` (append)

**Step 1: Append the failing test**

```js
const { register } = require("./ticketWatch");

test("Reopen: restores the stage, replaces the button with who reopened", async () => {
  let handler; const stages = [], updates = [];
  register({ action: (id, fn) => { assert.equal(id, "ticket_reopen"); handler = fn; } }, { hsTickets: { setStage: async (id, s) => stages.push([id, s]) }, log: () => {} });
  const client = { chat: { update: async (m) => updates.push(m), postEphemeral: async () => {} } };
  await handler({ ack: async () => {}, client, body: {
    actions: [{ value: "5|s-us" }], user: { id: "U1" }, channel: { id: "C1" },
    message: { ts: "5.6", text: "✅ Closed", blocks: [{ type: "section", text: { type: "mrkdwn", text: "✅ Closed" } }, { type: "actions", elements: [] }] },
  } });
  assert.deepEqual(stages, [["5", "s-us"]]);
  assert.equal(updates[0].blocks.some((b) => b.type === "actions"), false);
  assert.match(updates[0].blocks.at(-1).elements[0].text, /Reopened by <@U1>/);
});
```

**Step 2: Run it to verify it fails**

Run: `node --test src/ticketWatch.test.js`
Expected: FAIL, `register is not a function`

**Step 3: Add to `src/ticketWatch.js`**

```js
// ↩️ Reopen on an auto-close. closedEmailId stays in state, so the same
// thank-you is never auto-closed again after a human reopens it.
function register(boltApp, { hsTickets, log = () => {} }) {
  boltApp.action("ticket_reopen", async ({ ack, body, client }) => {
    await ack();
    const [ticketId, stageId] = String((body.actions && body.actions[0] && body.actions[0].value) || "").split("|");
    const by = body.user && body.user.id, channel = body.channel && body.channel.id, msg = body.message || {};
    try {
      await hsTickets.setStage(ticketId, stageId);
      const note = `↩️ Reopened by <@${by}>`;
      await client.chat.update({ channel, ts: msg.ts, text: `${msg.text || ""}\n${note}`,
        blocks: [...(msg.blocks || []).filter((b) => b.type !== "actions"), { type: "context", elements: [{ type: "mrkdwn", text: note }] }] });
      log(`ticket_reopen ${ticketId} -> ${stageId} by ${by}`);
    } catch (e) {
      log(`ticket_reopen error: ${e.message}`);
      if (channel && by) await client.chat.postEphemeral({ channel, user: by, thread_ts: msg.thread_ts || msg.ts, text: `Couldn't reopen: ${String(e.message).slice(0, 150)}` }).catch(() => {});
    }
  });
}

function parseMapping(raw) {
  try {
    const obj = JSON.parse(String(raw || "{}").replace(/^'|'$/g, ""));
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k.toLowerCase(), v]));
  } catch { return {}; }
}

// Real dependencies for index.js (keeps the index.js hunk to a few lines).
function depsFromEnv({ hubspot, slack, store, mapping, log }) {
  const { WebClient } = require("@slack/web-api");
  const { createHubspotTickets } = require("./hubspotTickets");
  const { handleTicketEvent } = require("./ticket");
  const bot = new WebClient(process.env.SLACK_BOT_TOKEN);
  const ownChannel = process.env.SLACK_TICKET_CHANNEL;
  const user = process.env.SLACK_USER_TOKEN && process.env.TICKET_ESCALATION_SEARCH !== "0" ? new WebClient(process.env.SLACK_USER_TOKEN) : null;
  const readThread = async (ts) => ((await bot.conversations.replies({ channel: ownChannel, ts, limit: 200 })).messages || []);
  const searchSlack = user ? async (q) => {
    const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
    const r = await user.search.messages({ query: `${q} after:${since}`, count: 20 });
    return (((r.messages || {}).matches) || []).map((m) => ({ channelId: m.channel && m.channel.id, permalink: m.permalink, text: m.text, ts: m.ts }));
  } : null;
  return { hubspot, hsTickets: createHubspotTickets(), slack, store, mapping, readThread, searchSlack, ownChannel,
    postCard: (t) => handleTicketEvent(t, { slack, store }), log };
}
```

Change the export line to: `module.exports = { decide, messageFor, mentionFor, runTicketWatch, register, depsFromEnv, parseMapping };`

**Step 4: Run it to verify it passes**

Run: `node --test src/ticketWatch.test.js`
Expected: PASS (11 tests)

**Step 5: Commit**

```bash
git add src/ticketWatch.js src/ticketWatch.test.js
printf '%s\n' "ticket watch: Reopen button + real dependencies (depsFromEnv)" "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 9: Replay CLI (`node src/ticketWatch.js --dry-run`)

Prints what the pass would post for every open ticket right now, without posting, closing or saving state. Brandon reviews this before Task 12.

**Files:**
- Modify: `src/ticketWatch.js` (append a `require.main` block)

**Step 1: Append to the end of `src/ticketWatch.js`**

```js
if (require.main === module) {
  require("./env");
  const argv = process.argv.slice(2);
  if (!argv.includes("--dry-run")) { console.log("usage: node src/ticketWatch.js --dry-run [--autoclose=on|shadow|off]"); process.exit(2); }
  (async () => {
    const path = require("path");
    const { createHubspotClient } = require("./hubspotClient");
    const { createStore } = require("./store");
    const real = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
    const mem = new Map();
    const store = { get: (s, id) => real.get(s, id), set: () => {}, getMeta: (k) => (mem.has(k) ? mem.get(k) : real.getMeta(k)), setMeta: (k, v) => mem.set(k, v) };
    const deps = depsFromEnv({ hubspot: createHubspotClient(), slack: null, store, mapping: parseMapping(process.env.SLACK_USER_MAPPING), log: () => {} });
    const slack = { post: async (m) => { console.log(`\n[thread ${m.thread_ts}]\n${m.text}`); return { ts: "dry" }; } };
    const autoclose = (argv.find((a) => a.startsWith("--autoclose=")) || "--autoclose=shadow").split("=")[1];
    const r = await runTicketWatch({ ...deps, slack, store, postCard: null, canPost: () => true, autoclose,
      hsTickets: { ...deps.hsTickets, setStage: async () => {} }, log: (s) => console.log("  ·", s) });
    console.log(`\n${r.posts} post(s) would go out. Nothing was posted, closed or saved.`);
    real.close();
  })().catch((e) => { console.error("dry run failed:", e.message); process.exit(1); });
}
```

**Step 2: Run it**

Run: `node --network-family-autoselection-attempt-timeout=5000 src/ticketWatch.js --dry-run`
Expected: one block per would-be post (escalation notes, "Would close as resolved", SLA warning/breach/re-ping), then `N post(s) would go out. Nothing was posted, closed or saved.`

**Step 3: Verify nothing changed**

Run: `sqlite3 -readonly data/state.db "select count(*) from meta where key like 'watch:%'"`
Expected: `0`

**Step 4: Commit**

```bash
git add src/ticketWatch.js
printf '%s\n' "ticket watch: --dry-run replay (posts, closes and saves nothing)" "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 10: Bug report content (`bugReport.js`: urgency, collect, format)

**Files:**
- Create: `src/bugReport.js`
- Test: `src/bugReport.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const { urgencyFor, srchKeys, collectDevTickets, formatReport } = require("./bugReport");

const NOW = new Date("2026-09-28T13:20:00Z"); // Mon 09:20 EDT
const DAY = 864e5;

test("urgency is by how often the customer wrote in the last 14 days", () => {
  assert.equal(urgencyFor({ inbound14: 2, priority: null }), "high");
  assert.equal(urgencyFor({ inbound14: 1, priority: "HIGH" }), "high");
  assert.equal(urgencyFor({ inbound14: 1, priority: "MEDIUM" }), "medium");
  assert.equal(urgencyFor({ inbound14: 0, priority: "HIGH" }), "low");
});

test("SRCH keys from subject and thread, placeholder SRCH-1234 ignored", () => {
  assert.deepEqual(srchKeys("[SRCH-6635] SRCH-6635 | Transcript", "see SRCH-1234 and SRCH-7690"), ["SRCH-6635", "SRCH-7690"]);
});

test("collect: dev-stage tickets only, days in stage, 14-day customer messages, sorted by urgency", async () => {
  const tickets = [
    { id: "1", stageName: "Waiting on Development Team Action", subject: "[SRCH-7665] My List broken", ownerEmail: "remshar@searchie.io", priority: null, url: "u1" },
    { id: "2", stageName: "Waiting on Development Team Action", subject: "Old bug", ownerEmail: "zyra@membership.io", priority: "HIGH", url: "u2" },
    { id: "3", stageName: "Waiting on us", subject: "not dev", url: "u3" },
  ];
  const emails = {
    1: [{ inbound: true, ts: NOW - 1 * DAY }, { inbound: true, ts: NOW - 3 * DAY }, { inbound: false, ts: NOW - 2 * DAY }],
    2: [{ inbound: true, ts: NOW - 130 * DAY }],
  };
  const rows = await collectDevTickets({
    hubspot: { fetchOpenTickets: async () => tickets },
    hsTickets: { stageEnteredAt: async (id) => (id === "1" ? NOW - 0.5 * DAY : NOW - 126 * DAY), emails: async (id) => emails[id] || [] },
    now: NOW,
  });
  assert.deepEqual(rows.map((r) => [r.id, r.urgency, r.daysInStage, r.inbound14]), [["1", "high", 0, 2], ["2", "low", 126, 0]]);
  assert.deepEqual(rows[0].srch, ["SRCH-7665"]);
  assert.equal(rows[1].daysSinceCustomer, 130);
});

test("format: grouped, linked, owner names without pings", () => {
  const text = formatReport([
    { id: "1", url: "u1", subject: "[SRCH-7665] My List broken", owner: "remshar@searchie.io", urgency: "high", daysInStage: 0, inbound14: 2, daysSinceCustomer: 1, srch: ["SRCH-7665"] },
    { id: "2", url: "u2", subject: "Old bug", owner: "zyra@membership.io", urgency: "low", daysInStage: 126, inbound14: 0, daysSinceCustomer: 130, srch: [] },
  ], NOW);
  assert.match(text, /Bug tickets waiting on the dev team: 2/);
  assert.match(text, /🔴 \*High \(1\)\*\n• <u1\|My List broken> · SRCH-7665 · 0d in dev · 2 customer messages in 14d, last 1d ago · Remshar/);
  assert.match(text, /⚪ \*Low \(1\)\*/);
  assert.doesNotMatch(text, /<@/);
});
```

**Step 2: Run it to verify it fails**

Run: `node --test src/bugReport.test.js`
Expected: FAIL, `Cannot find module './bugReport'`

**Step 3: Write the implementation**

```js
// bugReport — answers the weekly "Bug Report Request" (C069EHJBV8W, Mondays
// 09:15 ET) with every ticket waiting on the dev team, how long it has waited,
// and an urgency read from how often the customer is writing in.
// Design: docs/plans/2026-09-29-ticket-watch-design.md
const { DEV_STAGE } = require("./escalation");
const DAY = 864e5;
const PLACEHOLDER = new Set(["SRCH-1234"]);

function srchKeys(...texts) {
  const keys = [];
  for (const t of texts) for (const k of String(t || "").match(/SRCH-\d{3,5}/g) || []) if (!PLACEHOLDER.has(k) && !keys.includes(k)) keys.push(k);
  return keys;
}

// 14 days, not "since escalation": customers almost never write after a ticket
// moves to the dev stage (0 for all 23 on 2026-09-29); the 14-day count is what
// separates them.
function urgencyFor({ inbound14, priority }) {
  if (inbound14 >= 2 || (inbound14 >= 1 && /HIGH|CRITICAL|URGENT/i.test(priority || ""))) return "high";
  if (inbound14 === 1) return "medium";
  return "low";
}

async function collectDevTickets({ hubspot, hsTickets, readThread = async () => [], threadOf = () => null, now = new Date() }) {
  const t0 = now instanceof Date ? now.getTime() : Number(now);
  const open = await hubspot.fetchOpenTickets({ cap: 500 });
  const rows = [];
  for (const t of open.filter((x) => DEV_STAGE.test(x.stageName || ""))) {
    const [entered, emails] = await Promise.all([
      hsTickets.stageEnteredAt(t.id).catch(() => null),
      hsTickets.emails(t.id, 40).catch(() => []),
    ]);
    const inbound = emails.filter((e) => e.inbound && e.ts);
    const inbound14 = inbound.filter((e) => e.ts >= t0 - 14 * DAY).length;
    const lastInbound = inbound.length ? Math.max(...inbound.map((e) => e.ts)) : null;
    const ts = threadOf(t.id);
    const thread = ts ? await readThread(ts).catch(() => []) : [];
    rows.push({
      id: t.id, url: t.url, subject: t.subject, owner: t.ownerEmail, priority: t.priority,
      daysInStage: entered ? Math.floor((t0 - entered) / DAY) : null,
      inbound14, daysSinceCustomer: lastInbound ? Math.floor((t0 - lastInbound) / DAY) : null,
      srch: srchKeys(t.subject, ...thread.map((m) => m.text)),
      urgency: urgencyFor({ inbound14, priority: t.priority }),
    });
  }
  const order = { high: 0, medium: 1, low: 2 };
  return rows.sort((a, b) => order[a.urgency] - order[b.urgency] || b.inbound14 - a.inbound14 || (b.daysInStage || 0) - (a.daysInStage || 0));
}

const nameOf = (email) => { const n = String(email || "").split("@")[0].split(/[._]/)[0]; return n ? n[0].toUpperCase() + n.slice(1) : "Unassigned"; };
const cleanSubject = (s) => String(s || "(no subject)").replace(/\[?SRCH-\d+\]?\s*\|?\s*/g, "").trim().slice(0, 70) || "(no subject)";
const ago = (d) => (d === 0 ? "today" : `${d}d ago`);

function line(r) {
  const bits = [`<${r.url}|${cleanSubject(r.subject)}>`];
  if (r.srch && r.srch.length) bits.push(r.srch.join(", "));
  bits.push(r.daysInStage != null ? `${r.daysInStage}d in dev` : "time in dev unknown");
  if (r.inbound14) bits.push(`${r.inbound14} customer message${r.inbound14 === 1 ? "" : "s"} in 14d, last ${ago(r.daysSinceCustomer)}`);
  bits.push(nameOf(r.owner));
  return `• ${bits.join(" · ")}`;
}

function formatReport(rows, now = new Date()) {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric" }).format(now);
  const out = [`*Bug tickets waiting on the dev team: ${rows.length}* (Waiting on Development Team Action, as of ${day})`,
    "_Urgency is by how often the customer has written in the last 14 days._"];
  const groups = [["high", "🔴 *High"], ["medium", "🟠 *Medium"], ["low", "⚪ *Low"]];
  for (const [key, label] of groups) {
    const g = rows.filter((r) => r.urgency === key);
    if (!g.length) continue;
    out.push("", `${label} (${g.length})*${key === "low" ? ": no customer messages in 14+ days" : ""}`, ...g.map(line));
  }
  if (!rows.length) out.push("", "Nothing is waiting on the dev team right now. 🎉");
  return out.join("\n");
}

module.exports = { urgencyFor, srchKeys, collectDevTickets, formatReport };
```

**Step 4: Run it to verify it passes**

Run: `node --test src/bugReport.test.js`
Expected: PASS (4 tests)

**Step 5: Commit**

```bash
git add src/bugReport.js src/bugReport.test.js
printf '%s\n' "bug report: dev-stage tickets, days in stage, urgency by customer messages in 14d" "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 11: Bug report trigger + reply (`pollBugReportOnce`, CLI)

**Files:**
- Modify: `src/bugReport.js` (add `pollBugReportOnce`, `depsFromEnv`, CLI)
- Test: `src/bugReport.test.js` (append)

**Step 1: Append the failing test**

```js
const { pollBugReportOnce } = require("./bugReport");

test("replies once, in the thread, only to the Bug Report Request bot's message", async () => {
  const meta = new Map(), posted = [];
  const store = { getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v) };
  const history = [
    { ts: "1790601303.005709", bot_id: "B076J3B6W1L", text: "<!subteam^S07F3LY1659> Please provide your weekly Bug Report." },
    { ts: "1790601400.000001", user: "U9", text: "weekly Bug Report is mine" },
  ];
  const web = { conversations: { history: async () => ({ messages: history }) }, chat: { postMessage: async (m) => { posted.push(m); return { ok: true }; } } };
  const deps = { web, channel: "C069EHJBV8W", botId: "B076J3B6W1L", store, collect: async () => [], now: NOW, log: () => {} };
  assert.equal(await pollBugReportOnce(deps), 1);
  assert.equal(posted[0].thread_ts, "1790601303.005709");
  assert.match(posted[0].text, /Bug tickets waiting on the dev team: 0/);
  assert.equal(await pollBugReportOnce(deps), 0); // dedup
});

test("a collect failure posts nothing and retries next poll", async () => {
  const meta = new Map();
  const store = { getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v) };
  const web = { conversations: { history: async () => ({ messages: [{ ts: "5.1", bot_id: "B076J3B6W1L", text: "weekly Bug Report" }] }) }, chat: { postMessage: async () => assert.fail("no post") } };
  await assert.rejects(pollBugReportOnce({ web, channel: "C", botId: "B076J3B6W1L", store, collect: async () => { throw new Error("hubspot down"); }, now: NOW }));
  assert.equal(meta.get("bugreport:5.1"), undefined);
});
```

**Step 2: Run it to verify it fails**

Run: `node --test src/bugReport.test.js`
Expected: FAIL, `pollBugReportOnce is not a function`

**Step 3: Add to `src/bugReport.js`** (above `module.exports`; then export `pollBugReportOnce, depsFromEnv` too)

```js
const TRIGGER = /weekly Bug Report/i;

// Called on every poll. Reads the channel since the last seen message; the first
// run looks back one day, so an old request is never answered late.
async function pollBugReportOnce({ web, channel, botId, store, collect, now = new Date(), log = () => {} }) {
  const key = `bugreport:lastTs:${channel}`;
  const oldest = store.getMeta(key) || String(Math.floor((now.getTime() - DAY) / 1000));
  const r = await web.conversations.history({ channel, oldest, limit: 50 });
  const msgs = (r.messages || []).slice().sort((a, b) => Number(a.ts) - Number(b.ts));
  let replied = 0;
  for (const m of msgs) {
    if (m.bot_id !== botId || !TRIGGER.test(String(m.text || ""))) continue;
    if (store.getMeta(`bugreport:${m.ts}`)) continue;
    const rows = await collect(); // throws → nothing posted, lastTs not advanced, retried next poll
    await web.chat.postMessage({ channel, thread_ts: m.ts, text: formatReport(rows, now) });
    store.setMeta(`bugreport:${m.ts}`, now.toISOString());
    replied++;
    log(`bug report posted in ${channel} thread ${m.ts} (${rows.length} tickets)`);
  }
  if (msgs.length) store.setMeta(key, msgs[msgs.length - 1].ts);
  return replied;
}

function depsFromEnv({ hubspot, store, log }) {
  const { WebClient } = require("@slack/web-api");
  const { createHubspotTickets } = require("./hubspotTickets");
  const web = new WebClient(process.env.SLACK_BOT_TOKEN);
  const hsTickets = createHubspotTickets();
  const ticketChannel = process.env.SLACK_TICKET_CHANNEL;
  const readThread = async (ts) => ((await web.conversations.replies({ channel: ticketChannel, ts, limit: 200 })).messages || []);
  return {
    web, store, log,
    channel: process.env.BUG_REPORT_CHANNEL || "C069EHJBV8W",
    botId: process.env.BUG_REPORT_BOT_ID || "B076J3B6W1L",
    collect: () => collectDevTickets({ hubspot, hsTickets, readThread, threadOf: (id) => store.get("ticket", id) }),
  };
}

if (require.main === module) {
  require("./env");
  if (!process.argv.includes("--dry-run")) { console.log("usage: node src/bugReport.js --dry-run"); process.exit(2); }
  (async () => {
    const path = require("path");
    const { createHubspotClient } = require("./hubspotClient");
    const { createStore } = require("./store");
    const store = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
    const deps = depsFromEnv({ hubspot: createHubspotClient(), store, log: () => {} });
    console.log(formatReport(await deps.collect(), new Date()));
    store.close();
  })().catch((e) => { console.error("dry run failed:", e.message); process.exit(1); });
}
```

Change the export line to: `module.exports = { urgencyFor, srchKeys, collectDevTickets, formatReport, pollBugReportOnce, depsFromEnv };`

**Step 4: Run tests, then the live dry run**

Run: `node --test src/bugReport.test.js`
Expected: PASS (6 tests)

Run: `node --network-family-autoselection-attempt-timeout=5000 src/bugReport.js --dry-run`
Expected: the report for today's ~23 dev-stage tickets, grouped High / Medium / Low, nothing posted.

**Step 5: Commit**

```bash
git add src/bugReport.js src/bugReport.test.js
printf '%s\n' "bug report: reply in the weekly Bug Report Request thread (+ --dry-run)" "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
```

---

### Task 12: Wire into `index.js`, deploy, restart

Only the three hunks below are committed; the rest of `index.js` is another session's WIP.

**Files:**
- Modify: `src/index.js` (tick: replace the `pollSlaOnce` block, add the bug report; register the Reopen button next to `spamActions`)

**Step 1: Stop and get Brandon's go-ahead** on the Task 9 replay output (what would post) and the Task 11 dry run.

**Step 2: Write the patch script** `/tmp/patch-index-watch.js`

```js
const fs = require("fs");
const [file] = process.argv.slice(2);
let s = fs.readFileSync(file, "utf8");
if (s.includes('require("./ticketWatch")')) { console.log("already patched"); process.exit(0); }
const once = (re, what) => { const n = (s.match(new RegExp(re.source, "g")) || []).length; if (n !== 1) { console.error(`${what}: matched ${n}, refusing`); process.exit(1); } };

const slaBlock = /      \/\/ SLA alerts: reply into the ticket's thread \+ ping the owner at 75% \/ breach\.\n      if \(slaMapping && process\.env\.SLA_ALERTS !== "0"\) \{\n        try \{\n          await pollSlaOnce\(\{ hubspot, slack: ticketSlack, store, mapping: slaMapping, log \}\);\n        \} catch \(e\) \{\n          log\("SLA poll error:", e\.message\);\n        \}\n      \}\n/;
once(slaBlock, "SLA block");
s = s.replace(slaBlock, `      // Ticket watch: escalation notes, thank-you auto-close, SLA pings + 4h re-pings,
      // six mapped owners, Mon-Fri 8-6 ET (src/ticketWatch.js; replaces pollSlaOnce).
      if (slaMapping && process.env.SLA_ALERTS !== "0" && process.env.TICKET_WATCH !== "0") {
        try {
          const tw = require("./ticketWatch");
          await tw.runTicketWatch(tw.depsFromEnv({ hubspot, slack: ticketSlack, store, mapping: slaMapping, log }));
        } catch (e) {
          log("ticket watch error:", e.message);
        }
      }
      // Weekly Bug Report Request (C069EHJBV8W) → threaded reply (src/bugReport.js).
      if (process.env.BUG_REPORT !== "0") {
        try {
          const br = require("./bugReport");
          await br.pollBugReportOnce(br.depsFromEnv({ hubspot, store, log }));
        } catch (e) {
          log("bug report poll error:", e.message);
        }
      }
`);

const spamReg = /      require\("\.\/spamActions"\)\.register\(boltApp, \{ store, log, usage \}\);\n/;
once(spamReg, "spamActions register");
s = s.replace(spamReg, (m) => m + `      // ↩️ Reopen on ticket-watch auto-closes (src/ticketWatch.js).
      require("./ticketWatch").register(boltApp, { hsTickets: require("./hubspotTickets").createHubspotTickets(), log });
`);
fs.writeFileSync(file, s);
console.log("patched");
```

**Step 3: Build the HEAD-only patch and check it applies**

```bash
git diff --cached --quiet || { echo "INDEX NOT EMPTY"; exit 1; }
git show HEAD:src/index.js > /tmp/idx_head.js && cp /tmp/idx_head.js /tmp/idx_mine.js
node /tmp/patch-index-watch.js /tmp/idx_mine.js && node --check /tmp/idx_mine.js
diff -u --label a/src/index.js --label b/src/index.js /tmp/idx_head.js /tmp/idx_mine.js > /tmp/watch-index.patch; true
git apply --cached --check /tmp/watch-index.patch && echo "PATCH APPLIES TO INDEX"
```
Expected: `patched` then `PATCH APPLIES TO INDEX`.

**Step 4: Apply to the working tree, test, set the mode**

```bash
cp src/index.js src/index.js.bak-ticketwatch-$(date +%Y%m%dT%H%M%S)
node /tmp/patch-index-watch.js src/index.js && node --check src/index.js
npm test 2>&1 | grep -E "^# (tests|pass|fail)"
grep -q '^TICKET_AUTOCLOSE=' .env || echo 'TICKET_AUTOCLOSE=shadow' >> .env
```
Expected: all tests pass (224 + the new ones). `.env` has `TICKET_AUTOCLOSE=shadow`.

**Step 5: Restart when no DA run is in progress**

```bash
busy() { ps -axo command | grep -E "(askWorker|engineerWorker|draftWorker|secondOpinionWorker)\.js|claude -p|codex exec" | grep -v grep >/dev/null; }
for i in $(seq 1 100); do busy || break; sleep 5; done
busy && echo "STILL BUSY, not restarting" || launchctl kickstart -k gui/$(id -u)/com.mioda.server
sleep 10 && grep -a "^20" data/server.log | tail -6
```
Expected: the startup lines, then (inside 08:00-18:00 ET on a weekday) `ticket watch:` lines within 5 minutes and no `ticket watch error` or `bug report poll error`.

**Step 6: Commit only these hunks**

```bash
git apply --cached /tmp/watch-index.patch
git diff --cached --stat   # expect: src/index.js only, ~20 lines
printf '%s\n' "ticket watch: wire into the poll loop (replaces pollSlaOnce) + weekly bug report + Reopen" "" "Only these hunks of index.js are committed; the rest is another session's WIP." "" "Co-Authored-By: claude-flow <ruv@ruv.net>" > /tmp/m && git commit -q -F /tmp/m
rm -f /tmp/watch-index.patch /tmp/idx_head.js /tmp/idx_mine.js /tmp/patch-index-watch.js /tmp/m
```

---

### Task 13: Go-live checklist (auto-close)

Shadow mode is on after Task 12. Before `TICKET_AUTOCLOSE=on`:

1. **Watch shadow posts for a few business days.** `grep -a "ticket watch: shadow-close" data/server.log` and read each "🧪 Would close" in Slack. Every one should be a real thank-you. Any miss: add it to `src/thankYou.test.js` as a stays-open case, fix the rule, commit.
2. **Check HubSpot's side effects of closing** (Brandon, in HubSpot settings): is a satisfaction survey or a "ticket closed" email sent to the customer when a ticket moves to Closed? If yes, decide whether that's wanted before going live.
3. **Prove the write path on one ticket with Brandon's OK.** Pick a real ticket that should be closed, set `TICKET_AUTOCLOSE=on`, restart, confirm it moves to Closed in HubSpot and the ✅ post appears, press ↩️ Reopen and confirm it returns to its previous stage. If the PATCH returns 403, the HubSpot token lacks ticket write scope: stop and tell Brandon.
4. **Flip on** (`TICKET_AUTOCLOSE=on` in `.env`) and restart as in Task 12 Step 5.

**Kill switches** (in `.env`, then restart): `TICKET_WATCH=0` (whole pass), `TICKET_AUTOCLOSE=off|shadow|on`, `TICKET_ESCALATION_SEARCH=0`, `BUG_REPORT=0`, `SLA_ALERTS=0`.

---

### Task 14: Record it

**Files:**
- Modify: `docs/plans/2026-09-29-ticket-watch-design.md` (add "Status: shipped <date>, commits …")
- Memory (Mac): `~/.claude/projects/-Users-brandon-Documents-Projects/memory/`, add `reference_da_ticket_watch.md` + one `MEMORY.md` line: modules, env switches, shadow/live state, the `getTicketEmails` ts-0 bug.

**Step 1:** Append the status line to the design doc, commit it (`git add docs/plans/2026-09-29-ticket-watch-design.md` only).

**Step 2:** Write the memory file and index line.

**Step 3:** Tell the other session's owner (Brandon) about the `getTicketEmails` fix (`Date.parse(p.hs_timestamp) || 0` in `hubspotClient.js`).

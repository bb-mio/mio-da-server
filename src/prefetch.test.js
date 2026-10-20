const test = require("node:test");
const assert = require("node:assert");
process.env.JEV_API_KEY = process.env.JEV_API_KEY || "test-key";
delete process.env.MIODA_USAGE_ID;
const { prefetch, requestState, customerEmail, readKind, render, statusLine } = require("./prefetch");

const TICKET = `A support agent mentioned me in this Slack thread and asked / forwarded: "check billing and generate an escalation"
Use the thread below as context — summarize the issue, answer the question / do the analysis, and give a clear recommendation or next steps.

--- THREAD ---
<@U07EHN238HZ>: 🎫 *Mio* — <https://app.hubspot.com/contacts/1/record/0-5/2|open in HubSpot> 👤 *From:* Scott Mills · scott@scottwmills.com *Subject:* Cancellation requested &gt; Hi, call me on +1 (555) 010-2030
--- END THREAD ---`;

test("requestState drops our wrapper and Slack markup, and redacts", () => {
  const s = requestState(TICKET);
  assert.doesNotMatch(s, /support agent mentioned me|Use the thread below|THREAD ---|<@U/);
  assert.match(s, /check billing and generate an escalation/);
  assert.match(s, /open in HubSpot https:\/\/app\.hubspot\.com\/…/);
  assert.doesNotMatch(s, /scott@|555/);
  assert.match(s, /Cancellation requested > Hi/);
});

test("customerEmail skips our own addresses and robots", () => {
  assert.equal(customerEmail("From: team+scraper@membership.io, hello-6@northresults.hs-inbox.com, noreply@x.com, then <mailto:Kerri@Gmail.com|Kerri@Gmail.com>."), "kerri@gmail.com");
  assert.equal(customerEmail("nothing here"), null);
  assert.equal(customerEmail("karleigh@membership.io only"), null);
});

test("readKind takes the choice and its probability", () => {
  assert.deepEqual(readKind({ kind: { choice: "billing", probabilities: { billing: 0.91, other: 0.09 } } }), { type: "billing", confidence: 0.91, probs: { billing: 0.91, other: 0.09 } });
  assert.equal(readKind({ kind: { choice: "nonsense" } }), null);
  assert.equal(readKind(null), null);
});

test("render: a confident set type names its row; low confidence names nothing", () => {
  const hi = render({ kind: { type: "billing", confidence: 0.9 }, minConfidence: 0.6, email: "a@b.com", accountText: "Account lookup for a@b.com: ..." });
  assert.match(hi, /Investigation type: "Billing, cancel, refund" \(Jev 90%\)/);
  assert.match(hi, /don't run it again for this email/);
  const lo = render({ kind: { type: "billing", confidence: 0.4 }, minConfidence: 0.6, email: null });
  assert.doesNotMatch(lo, /Investigation type/);
  const other = render({ kind: { type: "other", confidence: 0.8 }, minConfidence: 0.6 });
  assert.match(other, /none of the set paths/);
  assert.match(render({ kind: null, minConfidence: 0.6, email: "a@b.com", accountError: "Nova: Unauthenticated." }), /failed \(Nova: Unauthenticated\.\); run lookup\.js yourself/);
});

const fakeLookup = (delay = 10) => ({
  lookupAccount: async (email) => { await new Promise((r) => setTimeout(r, delay)); return { email, teamHubs: [{ team: { id: 7, f: { name: "Team Seven" } }, hubs: [] }] }; },
  format: (r) => `Account lookup for ${r.email}: fake`,
});
const fileRow = (id, title, up, tc) => ({ fields: [["id", id], ["title", title], ["status_upload", up], ["status_transcode", tc], ["status_transcription", null], ["created_at", "2026-10-14 10:00:00"]].map(([attribute, value]) => ({ attribute, value })) });
const nova = async (p) => { assert.match(p, /viaResource=teams&viaResourceId=7&/); return { resources: [fileRow(1, "Call recording", "media_uploading", null), fileRow(2, "Intro", "media_processed", "transcoding_processed"), fileRow(3, "From Vimeo", null, null)] }; };
const decideAs = (choice, p = 0.88, plan = {}) => async (state, q) => {
  assert.ok(q.kind && q.kind.criteria.files);
  for (const k of ["lookup_only", "billing", "history"]) assert.equal(q[k].type, "noul", `plan question ${k}`);
  assert.doesNotMatch(state, /@/);
  const a = { kind: { choice, probabilities: { [choice]: p } } };
  for (const [k, v] of Object.entries(plan)) a[k] = { noul: v };
  return a;
};
const capOk = () => true;

test("prefetch: files type brings the account and the recent files, flagging unprocessed ones", async () => {
  const r = await prefetch("my upload is grey, customer jo@studio.com", { decide: decideAs("files"), nova, lookup: fakeLookup(), capCheck: capOk });
  assert.equal(r.kind.type, "files");
  assert.equal(r.email, "jo@studio.com");
  assert.match(r.block, /"Upload, import, processing"/);
  assert.match(r.block, /Account lookup for jo@studio\.com: fake/);
  assert.match(r.block, /1 "Call recording" · media_uploading \/ null \/ null .*⚠️ not fully processed/);
  assert.doesNotMatch(r.block, /2 "Intro".*⚠️/);
  assert.match(r.block, /3 "From Vimeo" · null \/ null \/ null .*⚠️ never processed: all statuses empty/);
  assert.equal(statusLine(r), "🧭 Looks like: Upload, import, processing · account looked up");
});

test("prefetch: other types don't fetch files; no email means no lookup", async () => {
  let novaCalls = 0;
  const r = await prefetch("how do I post in a space?", { decide: decideAs("other"), nova: async () => { novaCalls++; return {}; }, lookup: fakeLookup(), capCheck: capOk });
  assert.equal(r.email, null);
  assert.equal(novaCalls, 0);
  assert.match(r.block, /none of the set paths/);
  assert.doesNotMatch(r.block, /Account lookup/);
});

test("prefetch never waits past its cap: a slow lookup is left to the DA", async () => {
  const t0 = Date.now();
  const r = await prefetch("refund for jo@studio.com", { decide: decideAs("billing"), nova, lookup: fakeLookup(2000), capCheck: capOk, timeoutMs: 200 });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(r.kind.type, "billing");
  assert.match(r.block, /lookup for jo@studio\.com failed \(not back within 0s\); run lookup\.js yourself/);
});

test("prefetch survives Jev failing, and is off with PREFETCH=0", async () => {
  const r = await prefetch("refund for jo@studio.com", { decide: async () => { throw new Error("Jev 500: boom"); }, nova, lookup: fakeLookup(), capCheck: capOk });
  assert.equal(r.kind, null);
  assert.match(r.block, /Account lookup for jo@studio\.com: fake/);
  assert.equal(await prefetch("how do I post?", { decide: async () => null, capCheck: capOk }), null);
  process.env.PREFETCH = "0";
  try { assert.equal(await prefetch("refund for jo@studio.com", { decide: decideAs("billing"), lookup: fakeLookup(), capCheck: capOk }), null); } finally { delete process.env.PREFETCH; }
});

test("prefetch respects the daily cap (no Jev call past it)", async () => {
  let called = false;
  const r = await prefetch("how do I post?", { decide: async () => { called = true; return null; }, capCheck: () => false });
  assert.equal(called, false);
  assert.equal(r, null);
});

// --- tool plan + fast lane (2026-10-16) ---
const { srchKeys, readPlan } = require("./prefetch");
const acctWithBilling = (delay = 10) => ({
  lookupAccount: async (email) => { await new Promise((r) => setTimeout(r, delay)); return { email, teamHubs: [], billing: { kind: "one", customer: { id: "cus_1" } } }; },
  format: (r) => `Account lookup for ${r.email}: fake`,
});

test("srchKeys and readPlan", () => {
  assert.deepEqual(srchKeys("has SRCH-7674 shipped? also SRCH-7674 and SRCH-1, MIO-5"), ["SRCH-7674", "SRCH-1"]);
  assert.deepEqual(readPlan({ kind: { choice: "billing", probabilities: { billing: 0.9 } }, lookup_only: { noul: 0.2 }, billing: { noul: 0.95 } }),
    { kind: { type: "billing", confidence: 0.9, probs: { billing: 0.9 } }, lookupOnly: 0.2, billing: 0.95, history: null, contentExport: null });
});

test("fast lane: only when Jev is sure, the account came back, and no SRCH key is involved", async () => {
  const yes = await prefetch("is jo@studio.com on Scale?", { decide: decideAs("billing", 0.9, { lookup_only: 0.93 }), lookup: fakeLookup(), capCheck: capOk });
  assert.equal(yes.fastLane, true);
  assert.match(yes.accountText, /Account lookup for jo@studio\.com/);
  const unsure = await prefetch("is jo@studio.com on Scale?", { decide: decideAs("billing", 0.9, { lookup_only: 0.6 }), lookup: fakeLookup(), capCheck: capOk });
  assert.equal(unsure.fastLane, false);
  const jira = await prefetch("is jo@studio.com affected by SRCH-7674?", { decide: decideAs("other", 0.9, { lookup_only: 0.95 }), lookup: fakeLookup(), capCheck: capOk, deps: { jira: async (k) => `${k} [Closed]` } });
  assert.equal(jira.fastLane, false);
  const failed = await prefetch("is jo@studio.com on Scale?", { decide: decideAs("billing", 0.9, { lookup_only: 0.95 }), lookup: { lookupAccount: async () => { throw new Error("Nova down"); }, format: () => "" }, capCheck: capOk });
  assert.equal(failed.fastLane, false);
});

test("the plan pulls billing records and email history only when Jev asks for them", async () => {
  const calls = [];
  const deps = {
    chargebee: () => ({ recentBilling: async (id) => { calls.push(`cb:${id}`); return { invoices: [{ id: "inv_9", date: 1791800000, total: 219, currency: "USD", status: "paid" }], credits: [{ id: "cn_1", date: 1791900000, total: 49, refunded: 49, status: "refunded", reason: "Product Unsatisfactory", invoice: "inv_8" }] }; } }),
    hubspot: () => ({ contactHistoryByEmail: async (e) => { calls.push(`hs:${e}`); return { found: true, emails: [{ ts: Date.parse("2026-09-01"), direction: "INCOMING_EMAIL", subject: "Cancel please", text: "Please cancel my plan" }] }; } }),
  };
  const r = await prefetch("jo@studio.com says she was refunded twice", { decide: decideAs("billing", 0.9, { billing: 0.92, history: 0.81, lookup_only: 0.1 }), lookup: acctWithBilling(), capCheck: capOk, deps });
  assert.deepEqual(calls.sort(), ["cb:cus_1", "hs:jo@studio.com"]);
  assert.match(r.block, /Also fetched because the request needs them: billing records \(Jev 92%\), earlier emails \(Jev 81%\)/);
  assert.match(r.block, /invoice inv_9 2026-10-1\d: 219 USD · paid/);
  assert.match(r.block, /credit note cn_1 .*refunded 49 · Product Unsatisfactory · for invoice inv_8/);
  assert.match(r.block, /2026-09-01 from them · "Cancel please": Please cancel my plan/);
  calls.length = 0;
  await prefetch("what plan is jo@studio.com on?", { decide: decideAs("billing", 0.9, { billing: 0.3, history: 0.2 }), lookup: acctWithBilling(), capCheck: capOk, deps });
  assert.deepEqual(calls, []);
  await prefetch("jo@studio.com refund. THIS CONTACT'S EARLIER EMAILS (OTHER threads): ...", { decide: decideAs("billing", 0.9, { history: 0.95 }), lookup: acctWithBilling(), capCheck: capOk, deps });
  assert.deepEqual(calls, [], "a ticket that already carries the history isn't fetched twice");
});

test("a SRCH key gets its Jira status and deploy line, even with no email", async () => {
  const r = await prefetch("has SRCH-7674 been resolved?", { decide: decideAs("other", 0.9), capCheck: capOk, deps: { jira: async (k) => `● ${k} [Closed]\nProduction deploy (deploy watch): LIVE, shipped in #962` } });
  assert.match(r.block, /JIRA \(jira\.js, with production deploy status\):\n● SRCH-7674 \[Closed\]\nProduction deploy/);
  assert.equal(r.fastLane, false);
});

# Dispute Digest: Plan + HubSpot Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Every digest row shows the customer's HubSpot contact (a linked email), the plan the disputed charge was for, and up to 2 HubSpot tickets from around the charge.

**Architecture:**
- Three best-effort readers: `chargeFacts`, which replaces `emailFor`; `planFor`, which uses Chargebee through the vault or the Stripe-direct product; and `hubspotFor`, which reads the contact and the tickets near the charge.
- `run()` takes `cbGet` and `hubspot` as injected parameters. Both default to `null`, which renders "-", so existing tests need no network.
- The tables gain Plan and Tickets columns, and the fallback lines carry the same details, escaped.

**Tech stack:** Node 20, `node:test`, the existing `src/weekly/disputeDigest.js`.

**Design:** `docs/plans/2026-12-22-dispute-digest-plan-hubspot-design.md`.

---

## Ground rules

These are the same as in `2026-12-22-dispute-loss-reasons.md`:

- **Work only in the worktree** `~/mio-da-server-wt/loss-reasons`, on branch `dispute-loss-reasons`, currently at `8e7e231`. Never touch the live tree `~/mio-da-server`, whose HEAD must stay `c3f62e0`.
- **Commit only the two files, by explicit path,** with `Co-Authored-By: claude-flow <ruv@ruv.net>`.
- **Never run the CLI.** Don't touch launchd, `.env` or `data/`, and don't push.
- **Test command:** `ssh mio-air-ts 'cd ~/mio-da-server-wt/loss-reasons && ~/.local/node/bin/node --test src/weekly/disputeDigest.test.js 2>&1 | tail -12'`

---

### Task 1: `chargeFacts` replaces `emailFor`

**Tests.** Replace the whole test `emailFor: billing email, then the customer's, then the receipt email` with:
```js
test("chargeFacts: email order, Chargebee detection, direct-sale product, charge time", async () => {
  const charges = {
    ch_1: { created: 1764000000, billing_details: { email: "bill@x.com" }, customer: { email: "cust@x.com" }, description: "Lead Magnet Lab II" },
    ch_2: { billing_details: { email: null }, customer: { email: "cust@x.com" }, metadata: { sku: "bundle_upgrade" } },
    ch_3: { billing_details: {}, customer: "cus_123", receipt_email: "rcpt@x.com", description: "ChargeBee customer: 16B (rcpt@x.com)" },
    ch_4: { billing_details: {}, customer: null, payment_intent: "pi_4" },
  };
  const get = fakeGet({ charges });
  assert.deepStrictEqual(await dd.chargeFacts(get, "ch_1"),
    { email: "bill@x.com", chargebee: false, product: "Lead Magnet Lab II", paymentIntent: null, createdMs: 1764000000000 });
  assert.strictEqual((await dd.chargeFacts(get, "ch_2")).product, "Bundle upgrade");
  const cb = await dd.chargeFacts(get, "ch_3");
  assert.strictEqual(cb.email, "rcpt@x.com");
  assert.strictEqual(cb.chargebee, true);
  assert.strictEqual(cb.product, null, "a Chargebee charge's description is never a plan");
  assert.deepStrictEqual(await dd.chargeFacts(get, "ch_4"), { email: "unknown", chargebee: false, product: null, paymentIntent: "pi_4", createdMs: 0 });
});
```

**Code:**
- Change the mioStripe import to `const { link, isChargebee, metaName } = require("../mioStripe");`.
- Replace the `emailFor` function with:
```js
// The disputed charge: who paid, when, whether Chargebee billed it and, for a direct Stripe sale, what it was for.
// A Chargebee charge's description is "ChargeBee customer: … (email)", so its plan comes from Chargebee (planFor).
async function chargeFacts(get, chargeId) {
  const ch = await get(`charges/${chargeId}`, [["expand[]", "customer"]]);
  const cust = ch.customer && typeof ch.customer === "object" ? ch.customer : {};
  const chargebee = isChargebee(ch);
  return {
    email: (ch.billing_details && ch.billing_details.email) || cust.email || ch.receipt_email || "unknown",
    chargebee,
    product: chargebee ? null : ch.description || metaName(ch.metadata) || null,
    paymentIntent: typeof ch.payment_intent === "string" ? ch.payment_intent : null,
    createdMs: (ch.created || 0) * 1000,
  };
}
```
- In `run()`'s row loop, `const email = await emailFor(get, rec.charge);` becomes `const facts = await chargeFacts(get, rec.charge);`, and `toRow(rec, email, …)` becomes `toRow(rec, facts.email, …)`.
- In the exports, replace `emailFor` with `chargeFacts`.

**Verify:** tests pass at 52. **Commit:** `feat(dispute digest): chargeFacts (email, Chargebee flag, direct-sale product)`.

---

### Task 2: `planFor` (Chargebee through the vault, or the Stripe-direct product)

**Tests.** First, extend `fakeGet`:
- Its signature becomes `async (p, params = [])`.
- Add a `sessions = {}` option.
- Before the `throw`, add:
```js
if (p === "checkout/sessions") {
  const pi = (params.find(([k]) => k === "payment_intent") || [])[1];
  return { data: sessions[pi] ? [sessions[pi]] : [] };
}
```
Then append:
```js
function fakeCb({ txs = {}, invoices = {}, fail = false } = {}) {
  const cbGet = async (p, params = {}) => {
    cbGet.calls.push(p);
    if (fail) throw new Error("chargebee 503 on " + p);
    if (p === "transactions") return { list: txs[params["id_at_gateway[is]"]] ? [{ transaction: txs[params["id_at_gateway[is]"]] }] : [] };
    if (p.startsWith("invoices/")) return { invoice: invoices[decodeURIComponent(p.slice(9))] };
    throw new Error(`unexpected ${p}`);
  };
  cbGet.calls = [];
  return cbGet;
}

test("planFor: Chargebee plan line, direct-sale product, Checkout line item, and failures", async () => {
  const cbGet = fakeCb({
    txs: { ch_cb: { linked_invoices: [{ invoice_id: "inv_1" }] }, ch_noinv: { linked_invoices: [] } },
    invoices: { inv_1: { line_items: [{ entity_type: "addon_item_price", description: "Extra hours" },
      { entity_type: "plan_item_price", description: "Grow Offer Plan" }] } },
  });
  const get = fakeGet({ sessions: { pi_9: { line_items: { data: [{ description: "AI Creator Lab - Founder Annual" }] } } } });
  const ctx = { get, cbGet };
  assert.strictEqual(await dd.planFor(ctx, { chargebee: true }, "ch_cb"), "Grow Offer Plan");
  assert.strictEqual(await dd.planFor(ctx, { chargebee: true }, "ch_noinv"), "-");
  assert.strictEqual(await dd.planFor({ get, cbGet: null }, { chargebee: true }, "ch_cb"), "-");
  assert.strictEqual(await dd.planFor(ctx, { chargebee: false, product: "Lead Magnet Lab II" }, "ch_x"), "Lead Magnet Lab II");
  assert.strictEqual(await dd.planFor(ctx, { chargebee: false, product: null, paymentIntent: "pi_9" }, "ch_x"), "AI Creator Lab - Founder Annual");
  assert.strictEqual(await dd.planFor(ctx, { chargebee: false, product: null, paymentIntent: null }, "ch_x"), "-");
  assert.strictEqual(await dd.planFor({ get, cbGet: fakeCb({ fail: true }) }, { chargebee: true }, "ch_cb"), "Couldn't read the plan");
});

test("chargebeeGet: vault URL with the query, and a lazy vault check", async () => {
  const saved = process.env.BILLING_VAULT_URL;
  try {
    process.env.BILLING_VAULT_URL = "http://vault.test";
    const urls = [];
    const fakeFetch = async (u) => { urls.push(u); return { ok: true, json: async () => ({ list: [] }) }; };
    await dd.chargebeeGet(fakeFetch)("transactions", { "id_at_gateway[is]": "ch_1", limit: "1" });
    assert.deepStrictEqual(urls, ["http://vault.test/chargebee/api/v2/transactions?id_at_gateway%5Bis%5D=ch_1&limit=1"]);
    delete process.env.BILLING_VAULT_URL;
    const get = dd.chargebeeGet(fakeFetch);
    await assert.rejects(get("transactions"), /billing vault/);
  } finally {
    if (saved === undefined) delete process.env.BILLING_VAULT_URL; else process.env.BILLING_VAULT_URL = saved;
  }
});
```

**Code.** Insert after `chargeFacts`:
```js
const NO_PLAN = "-";
// Chargebee through the key vault: GET only (the vault refuses anything else).
function chargebeeGet(fetchImpl = fetch) {
  return async (p, params = {}) => {
    const vault = require("../billingVault");
    if (!vault.on()) throw new Error("the billing vault isn't configured (BILLING_VAULT_URL)");
    const q = new URLSearchParams(params).toString();
    const r = await fetchImpl(`${vault.chargebeeBase()}/${p}${q ? `?${q}` : ""}`, { signal: AbortSignal.timeout(30000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`chargebee ${r.status} on ${p}`);
    return j;
  };
}
// A Chargebee-billed charge → its Chargebee invoice → the plan line ("Grow Offer Plan"), else the first line.
async function chargebeePlan(cbGet, chargeId) {
  const row = ((await cbGet("transactions", { "id_at_gateway[is]": chargeId, limit: "1" })).list || [])[0];
  const invoiceId = row && row.transaction && ((row.transaction.linked_invoices || [])[0] || {}).invoice_id;
  if (!invoiceId) return null;
  const items = ((await cbGet(`invoices/${encodeURIComponent(invoiceId)}`)).invoice || {}).line_items || [];
  const line = items.find((l) => /plan/.test(l.entity_type || "")) || items[0];
  return (line && line.description) || null;
}
// What the disputed charge was for. Best effort: a failed read says so in the cell instead of holding back the digest.
async function planFor({ get, cbGet }, facts, chargeId) {
  try {
    if (facts.chargebee) return (cbGet && (await chargebeePlan(cbGet, chargeId))) || NO_PLAN;
    if (facts.product) return facts.product;
    if (!facts.paymentIntent) return NO_PLAN;
    const s = await get("checkout/sessions", [["payment_intent", facts.paymentIntent], ["expand[]", "data.line_items"]]);
    const line = s && s.data && s.data[0] && s.data[0].line_items && s.data[0].line_items.data && s.data[0].line_items.data[0];
    return (line && line.description) || NO_PLAN;
  } catch (_) {
    return "Couldn't read the plan";
  }
}
```
Export `planFor` and `chargebeeGet`.

**Verify:** 54 pass. **Commit:** `feat(dispute digest): plan for the disputed charge (Chargebee or Stripe)`.

---

### Task 3: HubSpot contact and the tickets near the charge

**Tests.** Append:
```js
const T = (id, subject, iso) => ({ id, subject, createdMs: Date.parse(iso) });
test("hubspotFor: contact link, tickets from 60 days before the charge, newest first, 2 shown, clipped", async () => {
  const charge = Date.parse("2026-12-01T15:00:00Z");
  const hub = {
    contactId: async (email) => (email === "a@x.com" ? "101" : null),
    tickets: async () => [
      T("1", "Too old", "2026-09-30T12:00:00Z"),
      T("2", "Please cancel my subscription before the next renewal date", "2026-11-08T15:00:00Z"),
      T("3", "Refund?", "2026-12-03T15:00:00Z"),
      T("4", "Login help", "2026-11-20T15:00:00Z"),
    ],
  };
  const h = await dd.hubspotFor(hub, "a@x.com", charge);
  assert.strictEqual(h.contactUrl, "https://app.hubspot.com/contacts/23365482/record/0-1/101");
  assert.deepStrictEqual(h.tickets, [
    { label: "Dec 3, 2026: Refund?", url: "https://app.hubspot.com/contacts/23365482/record/0-5/3" },
    { label: "Nov 20, 2026: Login help", url: "https://app.hubspot.com/contacts/23365482/record/0-5/4" },
  ]);
  assert.strictEqual(h.more, 1);
  assert.strictEqual(h.note, null);
  const clipped = await dd.hubspotFor({ ...hub, tickets: async () => [T("2", "Please cancel my subscription before the next renewal date", "2026-11-08T15:00:00Z")] }, "a@x.com", charge);
  assert.strictEqual(clipped.tickets[0].label, "Nov 8, 2026: Please cancel my subscription before th…");
});

test("hubspotFor: no contact, no nearby tickets, a failed read, and no reader", async () => {
  const charge = Date.parse("2026-12-01T15:00:00Z");
  const empty = { contactUrl: null, tickets: [], more: 0 };
  assert.deepStrictEqual(await dd.hubspotFor({ contactId: async () => null }, "b@x.com", charge), { ...empty, note: "No HubSpot contact" });
  assert.deepStrictEqual(await dd.hubspotFor({ contactId: async () => "7" }, "unknown", charge), { ...empty, note: "No HubSpot contact" });
  const none = await dd.hubspotFor({ contactId: async () => "7", tickets: async () => [] }, "b@x.com", charge);
  assert.deepStrictEqual(none, { contactUrl: "https://app.hubspot.com/contacts/23365482/record/0-1/7", tickets: [], more: 0, note: "None near the charge" });
  assert.deepStrictEqual(await dd.hubspotFor({ contactId: async () => { throw new Error("hubspot 500"); } }, "b@x.com", charge), { ...empty, note: "Couldn't read HubSpot" });
  assert.deepStrictEqual(await dd.hubspotFor(null, "b@x.com", charge), { ...empty, note: "-" });
});

test("hubspotReader: contact search, then the contact's tickets with subject and created date", async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push([url, opts.method, opts.body ? JSON.parse(opts.body) : null]);
    if (url.endsWith("/contacts/search")) return { ok: true, json: async () => ({ results: [{ id: 55 }] }) };
    if (url.includes("/associations/tickets")) return { ok: true, json: async () => ({ results: [{ toObjectId: 9 }] }) };
    if (url.endsWith("/tickets/batch/read")) return { ok: true, json: async () => ({ results: [{ id: "9", properties: { subject: "Refund", createdate: "2026-11-08T15:00:00.000Z" } }] }) };
    throw new Error(url);
  };
  const hub = dd.hubspotReader({ token: "t", fetchImpl: fakeFetch });
  assert.strictEqual(await hub.contactId("a@x.com"), "55");
  assert.deepStrictEqual(await hub.tickets("55"), [{ id: "9", subject: "Refund", createdMs: Date.parse("2026-11-08T15:00:00Z") }]);
  assert.deepStrictEqual(calls[0][2].filterGroups[0].filters[0], { propertyName: "email", operator: "EQ", value: "a@x.com" });
  assert.strictEqual(calls[1][0], "https://api.hubapi.com/crm/v4/objects/contacts/55/associations/tickets?limit=100");
  assert.deepStrictEqual(calls[2][2].inputs, [{ id: "9" }]);
  await assert.rejects(dd.hubspotReader({ token: "" }).contactId("a@x.com"), /HUBSPOT_TOKEN/);
});
```

**Code.** Insert after `planFor`:
```js
// ---- HubSpot (read-only: a contact search and the contact's tickets) -------------------------------------------
const HUBSPOT_PORTAL = "23365482";
const hubspotUrl = (type, id) => `https://app.hubspot.com/contacts/${HUBSPOT_PORTAL}/record/${type}/${id}`; // 0-1 contact, 0-5 ticket
const TICKET_DAYS_BEFORE = 60; // tickets from this long before the charge onward
const MAX_TICKETS = 2;
const SUBJECT_MAX = 40;
function hubspotReader({ token = process.env.HUBSPOT_TOKEN, fetchImpl = fetch } = {}) {
  async function call(url, body) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    const r = await fetchImpl(url, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`hubspot ${r.status}`);
    return j;
  }
  return {
    async contactId(email) {
      const j = await call("https://api.hubapi.com/crm/v3/objects/contacts/search",
        { filterGroups: [{ filters: [{ propertyName: "email", operator: "EQ", value: email }] }], properties: ["email"], limit: 1 });
      return j.results && j.results[0] ? String(j.results[0].id) : null;
    },
    async tickets(contactId) {
      const a = await call(`https://api.hubapi.com/crm/v4/objects/contacts/${contactId}/associations/tickets?limit=100`);
      const ids = (a.results || []).map((x) => String(x.toObjectId)).slice(0, 100);
      if (!ids.length) return [];
      const b = await call("https://api.hubapi.com/crm/v3/objects/tickets/batch/read",
        { properties: ["subject", "createdate"], inputs: ids.map((id) => ({ id })) });
      return (b.results || []).map((t) => ({ id: String(t.id), subject: (t.properties && t.properties.subject) || "(no subject)",
        createdMs: Date.parse((t.properties || {}).createdate) || 0 }));
    },
  };
}
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const longDay = (ms) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: TZ });
// The customer's HubSpot contact and the tickets from 60 days before the charge on (newest first, 2 shown).
// Best effort: a failed read says so in the cell instead of holding back the digest.
async function hubspotFor(hub, email, chargeMs) {
  const empty = { contactUrl: null, tickets: [], more: 0 };
  if (!hub) return { ...empty, note: "-" };
  try {
    const id = email && email !== "unknown" ? await hub.contactId(email) : null;
    if (!id) return { ...empty, note: "No HubSpot contact" };
    const from = chargeMs - TICKET_DAYS_BEFORE * 86400e3;
    const near = (await hub.tickets(id)).filter((t) => t.createdMs >= from).sort((a, b) => b.createdMs - a.createdMs);
    return {
      contactUrl: hubspotUrl("0-1", id),
      tickets: near.slice(0, MAX_TICKETS).map((t) => ({ label: `${longDay(t.createdMs)}: ${clip(t.subject, SUBJECT_MAX)}`, url: hubspotUrl("0-5", t.id) })),
      more: Math.max(0, near.length - MAX_TICKETS),
      note: near.length ? null : "None near the charge",
    };
  } catch (_) {
    return { ...empty, note: "Couldn't read HubSpot" };
  }
}
```
Note that `email === "unknown"` gives "No HubSpot contact" without calling `contactId`. Export `hubspotFor` and `hubspotReader`.

**Verify:** 57 pass. **Commit:** `feat(dispute digest): HubSpot contact and nearby tickets`.

---

### Task 4: Plan and Tickets columns, a linked Customer, and fallback details

**Tests.**

1. In the test `message: Brandon's layout…`, make two replacements:
   - Replace
     `assert.deepStrictEqual(b[5].rows[1].slice(0, 4).map((c) => c.text), ["c@example.com", "$47.00", "Duplicate", "Lost, no response"]);`
     with
     `assert.deepStrictEqual(b[5].rows[1].slice(0, 5).map((c) => c.text), ["c@example.com", "$47.00", "-", "Duplicate", "Lost, no response"]);`
   - Replace `b[5].rows[1][5].elements` with `b[5].rows[1][7].elements`.
2. In the test `message fallback: lines with a clickable link, no tables`, replace its two `assert.match` lines with:
   ```js
   assert.match(m.blocks[5].text.text, /c@example\.com · \$47\.00 · - · Duplicate · Lost, no response · Only the auto-filled details were sent\. Not sent: why it isn't a duplicate, the other charge\. · - · <https:\/\/dashboard\.stripe\.com\/acct_1F7REYBNy8nQkqEa\/disputes\/du_3\|View in Stripe>/);
   assert.match(m.blocks[3].text.text, /b@example\.com · \$490\.00 · - · Fraudulent · Won · - · <https/); // wins get no reasons
   ```
3. In the test `message: the Loss table has a Possible reasons column…`, replace the 4 lines from `names(b[3])` through `column_settings[4]` with:
   ```js
   assert.deepStrictEqual(names(b[3]), ["Customer", "Amount", "Plan", "Reason", "Verdict", "Tickets", "Link"]);
   assert.deepStrictEqual(names(b[5]), ["Customer", "Amount", "Plan", "Reason", "Verdict", "Possible reasons", "Tickets", "Link"]);
   assert.strictEqual(b[5].rows[1][5].text, "Only the auto-filled details were sent. Not sent: why it isn't a duplicate, the other charge.");
   assert.deepStrictEqual(b[5].column_settings[5], { is_wrapped: true });
   ```
4. In both run tests that read `blocks[5].rows[1][4].text` (the ones titled "each lost dispute is read once…" and "a failed dispute read…"), change `[4]` to `[5]`.
5. Append:
   ```js
   test("table: Customer links to HubSpot, Plan shows, Tickets list links with +N more, or a note", () => {
     const withHub = dd.toRow({ id: "du_h", status: "won", amount: 11900, reason: "fraudulent", submissions: 1 }, "a@x.com", [], {
       plan: "Grow Offer Plan", contactUrl: "https://app.hubspot.com/contacts/23365482/record/0-1/101",
       tickets: [{ label: "Dec 3, 2026: Refund?", url: "https://h/t/3" }, { label: "Nov 20, 2026: Login help", url: "https://h/t/4" }], more: 1, note: null });
     const noHub = dd.toRow({ id: "du_n", status: "won", amount: 4700, reason: "fraudulent", submissions: 1 }, "b@x.com", [], { plan: "Creator", note: "No HubSpot contact" });
     const t = dd.message({ label: "x", pending: 0, rows: [withHub, noHub] }).blocks[3];
     const [cust, , plan, , , tickets] = t.rows[1];
     assert.deepStrictEqual(cust.elements[0].elements, [{ type: "link", url: "https://app.hubspot.com/contacts/23365482/record/0-1/101", text: "a@x.com" }]);
     assert.strictEqual(plan.text, "Grow Offer Plan");
     assert.deepStrictEqual(tickets.elements[0].elements, [
       { type: "link", url: "https://h/t/3", text: "Dec 3, 2026: Refund?" }, { type: "text", text: "\n" },
       { type: "link", url: "https://h/t/4", text: "Nov 20, 2026: Login help" }, { type: "text", text: "\n+1 more" }]);
     assert.deepStrictEqual(t.rows[2][0], { type: "raw_text", text: "b@x.com" });
     assert.deepStrictEqual(t.rows[2][5], { type: "raw_text", text: "No HubSpot contact" });
   });

   test("fallback lines: plan and tickets included, Slack mrkdwn escaped, | removed from link labels", () => {
     const r = dd.toRow({ id: "du_e", status: "won", amount: 100, reason: "fraudulent", submissions: 1 }, "a&b@x.com", [], {
       plan: "Plan <Pro>", contactUrl: "https://h/c/1", tickets: [{ label: "Dec 3, 2026: A|B <c>", url: "https://h/t/1" }], more: 0, note: null });
     const text = dd.message({ label: "x", pending: 0, rows: [r] }, { tables: false }).blocks[3].text.text;
     assert.strictEqual(text, "• <https://h/c/1|a&amp;b@x.com> · $1.00 · Plan &lt;Pro&gt; · Fraudulent · Won · <https://h/t/1|Dec 3, 2026: A/B &lt;c&gt;> · <https://dashboard.stripe.com/acct_1F7REYBNy8nQkqEa/disputes/du_e|View in Stripe>");
   });
   ```

**Code.**

1. Replace `toRow` with:
   ```js
   const toRow = (rec, email, reasons = [], { plan = NO_PLAN, contactUrl = null, tickets = [], more = 0, note = "-" } = {}) =>
     ({ status: rec.status, amount: rec.amount, email, reason: reasonLabel(rec.reason), verdict: verdict(rec), reasons,
       url: link.dispute(rec.id), plan, contactUrl, tickets, more, note });
   ```
   Move `const NO_PLAN = "-";` up to the constants near the top of the file. `toRow` uses it at module load, as a default value read at call time, so placing it above "the message" section is the safe choice.
2. Replace `table` and `lines` with:
   ```js
   const linkEl = (url, text) => ({ type: "link", url, text });
   const richEls = (els) => ({ type: "rich_text", elements: [{ type: "rich_text_section", elements: els }] });
   const customerCell = (r) => (r.contactUrl ? richEls([linkEl(r.contactUrl, r.email)]) : raw(r.email));
   function ticketsCell(r) {
     if (!r.tickets.length) return raw(r.note || "-");
     const els = [];
     r.tickets.forEach((t, i) => { if (i) els.push({ type: "text", text: "\n" }); els.push(linkEl(t.url, t.label)); });
     if (r.more) els.push({ type: "text", text: `\n+${r.more} more` });
     return richEls(els);
   }
   // Win: Customer · Amount · Plan · Reason · Verdict · Tickets · Link. Loss adds "Possible reasons" before Tickets.
   function table(rs, { reasons = false } = {}) {
     const names = ["Customer", "Amount", "Plan", "Reason", "Verdict", ...(reasons ? ["Possible reasons"] : []), "Tickets", "Link"];
     const wrap = { is_wrapped: true };
     return { type: "table",
       column_settings: [wrap, { align: "right" }, wrap, {}, {}, ...(reasons ? [wrap] : []), wrap, {}],
       rows: [headRow(names), ...rs.map((r) => [customerCell(r), raw(money(r.amount)), raw(r.plan), raw(r.reason), raw(r.verdict),
         ...(reasons ? [raw(r.reasons.join(" ") || "-")] : []), ticketsCell(r), richEls([linkEl(r.url, "View in Stripe")])])] };
   }
   const SECTION_MAX = 2900; // Slack caps a section's text at 3,000 characters
   const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
   const mdLink = (url, text) => `<${url}|${esc(text).replace(/\|/g, "/")}>`;
   // Fallback when Slack refuses tables: one line per dispute with the same details, links still clickable. Split
   // across several sections so a long month stays under Slack's per-section limit.
   function lines(rs) {
     const out = [];
     let text = "";
     for (const r of rs) {
       const tickets = r.tickets.length ? `${r.tickets.map((t) => mdLink(t.url, t.label)).join(", ")}${r.more ? ` +${r.more} more` : ""}` : esc(r.note || "-");
       const line = [`• ${r.contactUrl ? mdLink(r.contactUrl, r.email) : esc(r.email)}`, money(r.amount), esc(r.plan), r.reason, r.verdict,
         ...(r.reasons.length ? [r.reasons.join(" ")] : []), tickets, mdLink(r.url, "View in Stripe")].join(" · ");
       if (text && text.length + 1 + line.length > SECTION_MAX) { out.push(section(text)); text = ""; }
       text = text ? `${text}\n${line}` : line;
     }
     if (text) out.push(section(text));
     return out;
   }
   ```
   Delete the old `const SECTION_MAX` line; it's now inside this block. Keep the existing `raw`, `rich`, `headRow`, `REASONS_NOTE` and `section`.

**Verify:** 59 pass. **Commit:** `feat(dispute digest): Plan and Tickets columns, HubSpot-linked customer`.

---

### Task 5: Wire it into `run()` and `main()`

**Tests.** Append:
```js
test("run: rows carry the plan and HubSpot details; readers are optional", async () => {
  const statePath = tmpState();
  seeded(statePath, DEC); // du_A lost (ch_A), du_B won (ch_B)
  const hook = sender();
  const charges = { ch_A: { billing_details: { email: "a@x.com" }, description: "ChargeBee customer: 1 (a@x.com)", created: 1764600000 },
    ch_B: { billing_details: { email: "b@x.com" }, description: "Lead Magnet Lab II", created: 1764600000 } };
  const cbGet = fakeCb({ txs: { ch_A: { linked_invoices: [{ invoice_id: "inv_A" }] } },
    invoices: { inv_A: { line_items: [{ entity_type: "plan_item_price", description: "Start Offer Plan" }] } } });
  const hubspot = { contactId: async (e) => (e === "a@x.com" ? "11" : null),
    tickets: async () => [{ id: "77", subject: "Cancel please", createdMs: 1764600000000 + 86400e3 }] };
  const r = await dd.run({ nowMs: JAN1, get: fakeGet({ charges }), cbGet, hubspot, sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
  assert.strictEqual(r.action, "posted");
  const [win, loss] = [hook.sent[0].blocks[3], hook.sent[0].blocks[5]];
  assert.strictEqual(loss.rows[1][2].text, "Start Offer Plan");
  assert.strictEqual(loss.rows[1][0].elements[0].elements[0].url, "https://app.hubspot.com/contacts/23365482/record/0-1/11");
  assert.match(loss.rows[1][6].elements[0].elements[0].text, /: Cancel please$/);
  assert.strictEqual(win.rows[1][2].text, "Lead Magnet Lab II");
  assert.deepStrictEqual(win.rows[1][5], { type: "raw_text", text: "No HubSpot contact" });
});
```

**Code:**

1. `run()`'s signature gains `cbGet = null, hubspot = null`. That makes it `async function run({ args = [], nowMs = Date.now(), get, cbGet = null, hubspot = null, sendWebhook, sendDm, statePath = STATE_PATH, log = console.log })`.
2. The row loop becomes:
   ```js
   for (const rec of decidedIn(state, win)) {
     const facts = await chargeFacts(get, rec.charge);
     const [reasons, plan, hub] = await Promise.all([reasonsFor(get, rec), planFor({ get, cbGet }, facts, rec.charge), hubspotFor(hubspot, facts.email, facts.createdMs)]);
     rows.push(toRow(rec, facts.email, reasons, { plan, ...hub }));
   }
   ```
3. In `main()`, replace `get: stripeGet()` with `get: stripeGet(), cbGet: chargebeeGet(), hubspot: hubspotReader()`.
4. Update the header comment line about Stripe reads:
   ```
   // Stripe (membership.io account) and Chargebee are read through the billing vault (GET only); HubSpot with the DA's
   // token (reads only). Customer emails are fetched when a message is built and never written to disk.
   ```

**Verify:** 60 pass, then run the full `npm test` from the worktree. **Commit:** `feat(dispute digest): plan and HubSpot context in every row`.

---

### Task 6 (controller): dry run, then a DM preview to Brandon

Same as Task 4 of `2026-12-22-dispute-loss-reasons.md`. Go live only after his OK, using Task 5 of that plan.

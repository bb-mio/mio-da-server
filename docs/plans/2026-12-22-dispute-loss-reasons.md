# Dispute Digest Loss Reasons Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Give each lost dispute in the monthly digest a "Possible reasons" note, inferred from which evidence we sent. A DM preview goes to Brandon before the change reaches the live job.

**Architecture:**
- A new pure function, `lossReasons(dispute)`, applies a small rules table of the evidence Stripe recommends for each dispute type, plus the Visa CE 3.0 check. It reads evidence **field names only**.
- While the message is built, `run()` reads `disputes/{id}` for each lost dispute only.
- The Loss table gets a "Possible reasons" column and a note line under it. The Win table doesn't change. Nothing new is stored.

**Tech stack:** Node 20 and `node:test`, in the existing `src/weekly/disputeDigest.js` on the Air.

**Design:** `docs/plans/2026-12-22-dispute-loss-reasons-design.md` (commit `2d4bcfa`).

---

## Ground rules

- **Repo and machine:**
  - The live repo is `~/mio-da-server` on the Air (`ssh mio-air-ts`). The 08:00 launchd job `com.mioda.dispute-digest` runs from it.
  - **Don't edit `src/weekly/disputeDigest*.js` in the live tree** until Task 5, which comes after Brandon approves the DM preview.
  - Other people have staged and unstaged changes in the live tree. Never `git add -A`, `git add .`, `git commit -a`, `git stash`, `git checkout`, `git reset`, or switch branches there.
- **Work in the worktree** `~/mio-da-server-wt/loss-reasons`, on branch `dispute-loss-reasons`, created in Task 0.
  - Node: `~/.local/node/bin/node`.
  - Test: `ssh mio-air-ts 'cd ~/mio-da-server-wt/loss-reasons && ~/.local/node/bin/node --test src/weekly/disputeDigest.test.js 2>&1 | tail -12'`
- **Commits:** in the worktree, commit only the two files, by explicit path:
  ```bash
  git add src/weekly/disputeDigest.js src/weekly/disputeDigest.test.js && git commit -q -m "<msg>

  Co-Authored-By: claude-flow <ruv@ruv.net>" -- src/weekly/disputeDigest.js src/weekly/disputeDigest.test.js
  ```
- **Never post to the webhook.** Never run the CLI without `--dry`, except the single `--dm` preview in Task 4. Don't touch launchd or `.env`, and don't push.

---

### Task 0: Worktree

```bash
ssh mio-air-ts 'mkdir -p ~/mio-da-server-wt && cd ~/mio-da-server && git worktree add ~/mio-da-server-wt/loss-reasons -b dispute-loss-reasons && cd ~/mio-da-server-wt/loss-reasons && ln -s ~/mio-da-server/.env .env && ln -s ~/mio-da-server/node_modules node_modules && ln -s ~/mio-da-server/data data && git log --oneline -1 && ~/.local/node/bin/node --test src/weekly/disputeDigest.test.js 2>&1 | grep -E "^# (pass|fail)"'
```

Expected: HEAD is the live `main` commit, and the output shows `# pass 38`, `# fail 0`.

**About the links:**
- `src/env.js` loads `path.join(__dirname, "..", ".env")`, so in the worktree it loads the linked live `.env`.
- `data` points at the live state file. `--dry` and `--dm` only read it.
- `git status` in the worktree lists `data` and `node_modules` as untracked, because `.gitignore`'s `data/` and `node_modules/` patterns match directories, not links. That's harmless; just never commit them.

---

### Task 1: `lossReasons()`

**Files:** `src/weekly/disputeDigest.js` and `src/weekly/disputeDigest.test.js` in the worktree.

**Step 1: Append the failing tests** to the test file:

```js
// ---- possible loss reasons ----
const lostDispute = (reason, evidence, { brand = "visa", submissions = 1, ce3 = null } = {}) => ({
  id: "du_L", status: "lost", reason, evidence,
  evidence_details: { submission_count: submissions,
    enhanced_eligibility: ce3 ? { visa_compelling_evidence_3: { status: ce3, required_actions: [] } } : {} },
  payment_method_details: { card: { brand } } });
const AUTO = { customer_email_address: "x@example.com", customer_name: "X", customer_purchase_ip: "1.2.3.4", product_description: "Plan" };
const FULL = "Full evidence sent; the bank still sided with the customer.";

test("lossReasons: no evidence sent stops there", () => {
  assert.deepStrictEqual(dd.lossReasons(lostDispute("fraudulent", {}, { submissions: 0 })), ["No evidence was sent before the deadline."]);
});

test("lossReasons: Visa fraud, not CE 3.0 qualified, auto-filled only", () => {
  assert.deepStrictEqual(dd.lossReasons(lostDispute("fraudulent", { ...AUTO, billing_address: "1 Main St" })), [
    "Didn't qualify for Visa Compelling Evidence 3.0.",
    "Only the auto-filled details were sent.",
    "Not sent: usage history, customer emails, receipt.",
  ]);
});

test("lossReasons: the CE 3.0 line needs a Visa fraud-type claim that isn't qualified", () => {
  assert.ok(!dd.lossReasons(lostDispute("fraudulent", AUTO, { ce3: "qualified" })).some((r) => /Compelling Evidence/.test(r)));
  assert.ok(!dd.lossReasons(lostDispute("fraudulent", AUTO, { brand: "mastercard" })).some((r) => /Compelling Evidence/.test(r)));
  assert.strictEqual(dd.lossReasons(lostDispute("unrecognized", AUTO))[0], "Didn't qualify for Visa Compelling Evidence 3.0.");
});

test("lossReasons: lists only the recommended evidence that's missing", () => {
  const r = dd.lossReasons(lostDispute("subscription_canceled",
    { ...AUTO, cancellation_policy_disclosure: "Shown at checkout", cancellation_rebuttal: "No cancel request", access_activity_log: "Logins" }));
  assert.deepStrictEqual(r, ["Not sent: cancellation policy."]);
});

test("lossReasons: full evidence says the bank still sided with the customer", () => {
  const r = dd.lossReasons(lostDispute("subscription_canceled",
    { ...AUTO, cancellation_policy: "file_1", cancellation_rebuttal: "No cancel request", access_activity_log: "Logins" }));
  assert.deepStrictEqual(r, [FULL]);
});

test("lossReasons: either field covers an item; enhanced_evidence and empty values don't count", () => {
  assert.deepStrictEqual(dd.lossReasons(lostDispute("duplicate", { ...AUTO, duplicate_charge_explanation: "Two plans", duplicate_charge_id: "ch_2" })), [FULL]);
  const r = dd.lossReasons(lostDispute("credit_not_processed",
    { ...AUTO, refund_policy: "", customer_communication: null, enhanced_evidence: { visa_compelling_evidence_3: {} } }));
  assert.deepStrictEqual(r, ["Only the auto-filled details were sent.", "Not sent: why no refund was given, refund policy, customer emails."]);
});

test("lossReasons: an unlisted dispute type checks customer emails and a receipt", () => {
  assert.deepStrictEqual(dd.lossReasons(lostDispute("general", { ...AUTO, receipt: "file_r" }, { brand: "amex" })), ["Not sent: customer emails."]);
});
```

**Step 2: Run the tests.** Expected: 7 new failures (`dd.lossReasons is not a function`), 38 pass.

**Step 3: Implement.** Insert right after the `const pendingCount = …` line, before `// ---- the message`:

```js
// ---- possible loss reasons -------------------------------------------------------------------------------------
// Stripe doesn't share the bank's reasoning, so these come from what we sent: evidence field NAMES only, never
// their contents. Items = the evidence Stripe recommends for each dispute type; any one of an item's fields counts.
const AUTO_FILLED = new Set(["customer_email_address", "customer_name", "customer_purchase_ip", "product_description", "billing_address", "shipping_address"]);
const USAGE = [["access_activity_log"], "usage history"];
const EMAILS = [["customer_communication"], "customer emails"];
const RECEIPT = [["receipt"], "receipt"];
const NO_REFUND = [["refund_refusal_explanation"], "why no refund was given"];
const RECOMMENDED = {
  fraudulent: [USAGE, EMAILS, RECEIPT],
  unrecognized: [USAGE, EMAILS, RECEIPT],
  subscription_canceled: [[["cancellation_policy"], "cancellation policy"], [["cancellation_rebuttal"], "cancellation rebuttal"], USAGE],
  product_unacceptable: [NO_REFUND, EMAILS, USAGE],
  credit_not_processed: [NO_REFUND, [["refund_policy"], "refund policy"], EMAILS],
  duplicate: [[["duplicate_charge_explanation"], "why it isn't a duplicate"], [["duplicate_charge_documentation", "duplicate_charge_id"], "the other charge"]],
  product_not_received: [USAGE, [["service_documentation"], "proof of delivery"]],
};
const RECOMMENDED_OTHER = [EMAILS, RECEIPT];
const isSent = (v) => v != null && v !== "" && !(Array.isArray(v) && v.length === 0);

function lossReasons(d) {
  const details = d.evidence_details || {};
  if (!details.submission_count) return ["No evidence was sent before the deadline."];
  const ev = d.evidence || {};
  const filled = Object.keys(ev).filter((k) => k !== "enhanced_evidence" && isSent(ev[k]));
  const brand = ((d.payment_method_details || {}).card || {}).brand;
  const ce3 = ((details.enhanced_eligibility || {}).visa_compelling_evidence_3 || {}).status;
  const out = [];
  if (brand === "visa" && (d.reason === "fraudulent" || d.reason === "unrecognized") && ce3 !== "qualified") {
    out.push("Didn't qualify for Visa Compelling Evidence 3.0.");
  }
  if (filled.every((k) => AUTO_FILLED.has(k))) out.push("Only the auto-filled details were sent.");
  const missing = (RECOMMENDED[d.reason] || RECOMMENDED_OTHER)
    .filter(([fields]) => !fields.some((f) => isSent(ev[f]))).map(([, label]) => label);
  if (missing.length) out.push(`Not sent: ${missing.join(", ")}.`);
  return out.length ? out : ["Full evidence sent; the bank still sided with the customer."];
}
```

Add `lossReasons` to `module.exports`.

**Step 4: Run the tests.** Expected: `# pass 45`, `# fail 0`.

**Step 5: Commit** with the message `feat(dispute digest): possible loss reasons from the evidence sent`.

---

### Task 2: Show the reasons (Loss table column, note line, fallback)

**Step 1: Change the tests.**

1. In the shared `rows` fixture, give the lost row some reasons. Replace
   `dd.toRow({ id: "du_3", status: "lost", amount: 4700, reason: "duplicate", submissions: 0 }, "c@example.com"),`
   with
   `dd.toRow({ id: "du_3", status: "lost", amount: 4700, reason: "duplicate", submissions: 0 }, "c@example.com", ["Only the auto-filled details were sent.", "Not sent: why it isn't a duplicate, the other charge."]),`
2. In the test "message: Brandon's layout…", the link has moved one column. Replace
   `const link = b[5].rows[1][4].elements[0].elements[0];`
   with
   `const link = b[5].rows[1][5].elements[0].elements[0];`
3. In the test "message fallback…", replace the `assert.match(m.blocks[5].text.text, …)` line with:
   ```js
   assert.match(m.blocks[5].text.text, /c@example\.com · \$47\.00 · Duplicate · Lost, no response · Only the auto-filled details were sent\. Not sent: why it isn't a duplicate, the other charge\. · <https:\/\/dashboard\.stripe\.com\/acct_1F7REYBNy8nQkqEa\/disputes\/du_3\|View in Stripe>/);
   assert.match(m.blocks[3].text.text, /b@example\.com · \$490\.00 · Fraudulent · Won · <https/); // wins get no reasons
   ```
4. Append:
   ```js
   test("message: the Loss table has a Possible reasons column and a note; the Win table doesn't", () => {
     const b = dd.message({ label: "x", pending: 0, rows }).blocks;
     const names = (t) => t.rows[0].map((c) => c.elements[0].elements[0].text);
     assert.deepStrictEqual(names(b[3]), ["Customer", "Amount", "Reason", "Verdict", "Link"]);
     assert.deepStrictEqual(names(b[5]), ["Customer", "Amount", "Reason", "Verdict", "Possible reasons", "Link"]);
     assert.strictEqual(b[5].rows[1][4].text, "Only the auto-filled details were sent. Not sent: why it isn't a duplicate, the other charge.");
     assert.deepStrictEqual(b[5].column_settings[4], { is_wrapped: true });
     assert.strictEqual(b[6].type, "context");
     assert.match(b[6].elements[0].text, /Possible reasons come from the evidence we sent; Stripe doesn't share the bank's reasoning/);
     const noLoss = dd.message({ label: "x", pending: 0, rows: rows.slice(0, 2) }).blocks;
     assert.strictEqual(noLoss.length, 6, "no note without losses");
   });
   ```

**Step 2: Run the tests.** Expected: the updated and new message tests fail (the link at index 5 is undefined, the regex doesn't match, there are no reasons headers).

**Step 3: Implement.**

1. Replace `toRow` with:
   ```js
   const toRow = (rec, email, reasons = []) => ({ status: rec.status, amount: rec.amount, email, reason: reasonLabel(rec.reason),
     verdict: verdict(rec), reasons, url: link.dispute(rec.id) });
   ```
2. Replace the `HEAD`, `table` and `lines` definitions (and the fallback comment above `lines`) with:
   ```js
   const headRow = (names) => names.map((h) => rich({ type: "text", text: h, style: { bold: true } }));
   // The Loss table adds "Possible reasons" before Link; the Win table doesn't.
   function table(rs, { reasons = false } = {}) {
     const names = ["Customer", "Amount", "Reason", "Verdict", ...(reasons ? ["Possible reasons"] : []), "Link"];
     return { type: "table",
       column_settings: [{ is_wrapped: true }, { align: "right" }, {}, {}, ...(reasons ? [{ is_wrapped: true }] : []), {}],
       rows: [headRow(names), ...rs.map((r) => [raw(r.email), raw(money(r.amount)), raw(r.reason), raw(r.verdict),
         ...(reasons ? [raw(r.reasons.join(" "))] : []), rich({ type: "link", url: r.url, text: "View in Stripe" })])] };
   }
   // Fallback when Slack refuses tables: one line per dispute, link still clickable, loss reasons included.
   const lines = (rs) => ({ type: "section", text: { type: "mrkdwn",
     text: rs.map((r) => [`• ${r.email}`, money(r.amount), r.reason, r.verdict, ...(r.reasons.length ? [r.reasons.join(" ")] : []),
       `<${r.url}|View in Stripe>`].join(" · ")).join("\n") } });
   const REASONS_NOTE = "_Possible reasons come from the evidence we sent; Stripe doesn't share the bank's reasoning._";
   ```
3. In `message()`, replace the `part` line and the `blocks` array with:
   ```js
   const part = (rs, what, opts) => (rs.length ? (tables ? table(rs, opts) : lines(rs)) : none(what));
   ```
   ```js
   blocks: [
     { type: "header", text: { type: "plain_text", text: title } },
     section(`Currently Opened/Pending: ${pending}`),
     section(`*${s.winLine}*`), part(s.won, "won"),
     section(`*${s.lossLine}*`), part(s.lost, "lost", { reasons: true }),
     ...(s.lost.length ? [{ type: "context", elements: [{ type: "mrkdwn", text: REASONS_NOTE }] }] : []),
   ],
   ```

**Step 4: Run the tests.** Expected: `# pass 46`, `# fail 0`.

**Step 5: Commit** with the message `feat(dispute digest): Possible reasons column and note on the Loss table`.

---

### Task 3: `run()` reads each lost dispute for its reasons

**Step 1: Change the tests.**

1. Replace `fakeGet` with this version. It answers `disputes/{id}` and records every path it's asked for:
   ```js
   function fakeGet({ events = [], disputes = [], charges = {}, byId = {}, fail = null }) {
     const get = async (p) => {
       get.calls.push(p);
       if (fail) throw new Error(fail);
       if (p === "events") return { data: events, has_more: false };
       if (p === "disputes") return { data: disputes, has_more: false };
       if (p.startsWith("disputes/")) {
         const id = p.slice(9);
         return byId[id] || { id, status: "lost", reason: "fraudulent", evidence: {}, evidence_details: { submission_count: 1 } };
       }
       if (p.startsWith("charges/")) return charges[p.slice(8)] || { billing_details: { email: `${p.slice(8)}@example.com` } };
       throw new Error(`unexpected ${p}`);
     };
     get.calls = [];
     return get;
   }
   ```
2. Append:
   ```js
   test("run: each lost dispute is read once for its possible reasons; wins aren't", async () => {
     const statePath = tmpState();
     seeded(statePath, DEC); // du_A lost (Visa fraud), du_B won
     const hook = sender();
     const byId = { du_A: { id: "du_A", status: "lost", reason: "fraudulent", payment_method_details: { card: { brand: "visa" } },
       evidence: { customer_email_address: "a@x.com", customer_purchase_ip: "1.2.3.4" }, evidence_details: { submission_count: 1 } } };
     const get = fakeGet({ byId });
     const r = await dd.run({ nowMs: JAN1, get, sendWebhook: hook, sendDm: sender(), statePath, log: quiet });
     assert.strictEqual(r.action, "posted");
     assert.deepStrictEqual(get.calls.filter((p) => p.startsWith("disputes/")), ["disputes/du_A"]);
     const lossTable = hook.sent[0].blocks[5];
     assert.strictEqual(lossTable.rows[1][4].text,
       "Didn't qualify for Visa Compelling Evidence 3.0. Only the auto-filled details were sent. Not sent: usage history, customer emails, receipt.");
   });
   ```

**Step 2: Run the tests.** Expected: the new test fails (no `disputes/du_A` call, and the reasons cell is empty or missing).

**Step 3: Implement.** In `run()`, replace
`for (const rec of decidedIn(state, win)) rows.push(toRow(rec, await emailFor(get, rec.charge)));`
with:

```js
for (const rec of decidedIn(state, win)) {
  const email = await emailFor(get, rec.charge);
  const reasons = rec.status === "lost" ? lossReasons(await get(`disputes/${rec.id}`)) : [];
  rows.push(toRow(rec, email, reasons));
}
```

**Step 4: Run the tests.** Expected: `# pass 47`, `# fail 0`. Then run the full suite from the worktree:
`ssh mio-air-ts 'cd ~/mio-da-server-wt/loss-reasons && PATH=$HOME/.local/node/bin:$PATH npm test 2>&1 | grep -E "^# (tests|pass|fail)"'`
Expected: `# fail 0`.

**Step 5: Commit** with the message `feat(dispute digest): read each lost dispute for its possible reasons`.

---

### Task 4: DM preview for Brandon (controller; Brandon asked for it on 2026-12-22)

**Step 1: Dry run from the worktree.** Print the Loss table's reasons cells only, no emails:
```bash
ssh mio-air-ts 'cd ~/mio-da-server-wt/loss-reasons && ~/.local/node/bin/node src/weekly/disputeDigest.js --dry --to-date | ~/.local/node/bin/node -e "let t=\"\";process.stdin.on(\"data\",d=>t+=d).on(\"end\",()=>{const b=JSON.parse(t).blocks;const lt=b.find((x,i)=>x.type===\"table\"&&i>=5);(lt?lt.rows.slice(1):[]).forEach(r=>console.log(r[1].text,\"|\",r[2].text,\"|\",r[4].text))})"'
```

**Step 2: Send it to Brandon's DM.** This is the worktree code, and `--dm` writes nothing:
```bash
ssh mio-air-ts 'cd ~/mio-da-server-wt/loss-reasons && ~/.local/node/bin/node src/weekly/disputeDigest.js --dm --to-date'
```
Expected: `dm: {"ok":true,...}`. Then stop and wait for Brandon's OK.

---

### Task 5: Go live (only after Brandon's OK)

**Step 1: Copy the two files into the live tree,** test there, and commit by path:
```bash
ssh mio-air-ts 'cp ~/mio-da-server-wt/loss-reasons/src/weekly/disputeDigest.js ~/mio-da-server/src/weekly/ && cp ~/mio-da-server-wt/loss-reasons/src/weekly/disputeDigest.test.js ~/mio-da-server/src/weekly/ && cd ~/mio-da-server && ~/.local/node/bin/node --test src/weekly/disputeDigest.test.js 2>&1 | grep -E "^# (pass|fail)" && git add src/weekly/disputeDigest.js src/weekly/disputeDigest.test.js && git commit -q -m "feat(dispute digest): possible loss reasons on the Loss table

Co-Authored-By: claude-flow <ruv@ruv.net>" -- src/weekly/disputeDigest.js src/weekly/disputeDigest.test.js && git log --oneline -1 && git status --short | head -8'
```

**Step 2: Remove the worktree.** Delete the links first, without a trailing slash, so only the links go:
```bash
ssh mio-air-ts 'cd ~/mio-da-server-wt/loss-reasons && rm .env node_modules data && cd ~/mio-da-server && git worktree remove ~/mio-da-server-wt/loss-reasons && git branch -D dispute-loss-reasons && rmdir ~/mio-da-server-wt && git worktree list && ls ~/mio-da-server/data/dispute-digest-state.json'
```
Expected: only the main worktree is listed, and the live state file still exists.

**Step 3: Update memory** in `project_stripe_dispute_digest.md`: add the reasons column, the rules, and the commit.

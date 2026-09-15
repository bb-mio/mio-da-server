# Success Bot Pipeline Poller Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Give the `mio_success_helper` Slack app its own poller that watches the HubSpot "Mio - Customer Success" pipeline (`27082084`) and posts an actionable card per new ticket into Slack, plus an `app_mention` surface, both running the existing `/mio-success` pipeline.

**Architecture:** A second `new App()` inside `src/index.js` gated on `SLACK_SUCCESS_BOT_TOKEN` + `SLACK_SUCCESS_APP_TOKEN`, mirroring the community-app block at `index.js:1653`. It owns its own poll loop, its own card, and its own action handlers (buttons posted by this app arrive on this app's socket, so handlers cannot be shared with `boltApp`). The run itself reuses `successRunner.js` and `runSuccess` unchanged.

**Tech Stack:** Node 22 CommonJS, `@slack/bolt` 4.7.3 Socket Mode, `better-sqlite3` meta store, `node --test`.

**Verified before writing this plan:**
- Box token sees pipeline `27082084` ("Mio - Customer Success", 8,242 tickets), stages `61841189` New / `132484447` Hold / `61841190` Waiting on contact / `61841191` Waiting on us / `61841192` Closed.
- `app_mention` + Socket Mode confirmed live for the new app (mention received in ~5s, threaded reply posted).
- Chargebee reachable; the two-step lookup (`customers email[is]` then raw API `customer_id[is]`) returns `item_price_id`, e.g. `start-USD-Monthly`.
- `mode:'success'` has **zero** rows in `usage`: the pipeline has never completed a run, so Task 6 is a genuine first light.

---

### Task 1: Pipeline filter on `fetchTicketsSince`

**Files:**
- Modify: `src/hubspotClient.js:114-137`
- Test: `src/hubspotClient.test.js` (create)

**Step 1: Write the failing test**

```js
const { test } = require("node:test");
const assert = require("node:assert");
const { buildTicketSearchFilters } = require("./hubspotClient");

test("no pipeline id yields only the createdate filter", () => {
  const f = buildTicketSearchFilters("1757800000000", null);
  assert.equal(f.length, 1);
  assert.equal(f[0].propertyName, "createdate");
});

test("pipeline id adds an EQ hs_pipeline filter", () => {
  const f = buildTicketSearchFilters("1757800000000", "27082084");
  assert.equal(f.length, 2);
  const p = f.find((x) => x.propertyName === "hs_pipeline");
  assert.deepEqual(p, { propertyName: "hs_pipeline", operator: "EQ", value: "27082084" });
});
```

**Step 2: Run to verify it fails**

Run: `ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node --test src/hubspotClient.test.js"`
Expected: FAIL, `buildTicketSearchFilters is not a function`

**Step 3: Implement**

In `src/hubspotClient.js`, above `createHubspotClient`:

```js
function buildTicketSearchFilters(sinceMs, pipelineId) {
  const filters = [{ propertyName: "createdate", operator: "GTE", value: sinceMs }];
  if (pipelineId) filters.push({ propertyName: "hs_pipeline", operator: "EQ", value: String(pipelineId) });
  return filters;
}
```

Change `fetchTicketsSince(sinceIso, { cap = 300, pipelineId = null } = {})` and replace the inline `filterGroups` with:

```js
filterGroups: [{ filters: buildTicketSearchFilters(sinceMs, pipelineId) }],
```

Add `buildTicketSearchFilters` to `module.exports`.

**Step 4: Run to verify it passes**

Run: `ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node --test src/hubspotClient.test.js"`
Expected: PASS, 2 tests

**Step 5: Regression check the DA path**

Run: `ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node --test src/"`
Expected: all existing tests still pass. `fetchTicketsSince(iso, {cap})` with no `pipelineId` must produce a single filter, identical to today.

**Step 6: Commit**

```bash
git add src/hubspotClient.js src/hubspotClient.test.js
git commit -m "feat(hubspot): optional pipeline filter on fetchTicketsSince"
```

---

### Task 2: Success ticket card

**Files:**
- Modify: `src/successCard.js`
- Test: `src/successCard.test.js` (create)

**Step 1: Write the failing test**

```js
const { test } = require("node:test");
const assert = require("node:assert");
const { buildTicketCard } = require("./successCard");

const t = {
  id: "48538156183",
  subject: "Scale Plan Credit - 30-Min DWY Call",
  stageName: "New",
  senderEmail: "sally@sallyzimney.com",
  senderName: "Sally Zimney",
  url: "https://app.hubspot.com/contacts/x/ticket/48538156183",
};

test("card carries the ticket id on the generate button", () => {
  const c = buildTicketCard(t);
  const btn = c.blocks.flatMap((b) => b.elements || []).find((e) => e.action_id === "gen_success_from_ticket");
  assert.equal(btn.value, "48538156183");
});

test("card shows subject and sender", () => {
  const c = buildTicketCard(t);
  const s = JSON.stringify(c.blocks);
  assert.ok(s.includes("Scale Plan Credit"));
  assert.ok(s.includes("sally@sallyzimney.com"));
});

test("fallback text never empty", () => {
  assert.ok(buildTicketCard({ id: "1" }).text.length > 0);
});
```

**Step 2: Run to verify it fails**

Run: `ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node --test src/successCard.test.js"`
Expected: FAIL, `buildTicketCard is not a function`

**Step 3: Implement**

Append to `src/successCard.js` (keep `buildCard` exactly as is, the Zapier button path still uses it):

```js
function buildTicketCard(ticket) {
  const subject = ticket.subject || "(no subject)";
  const who = [ticket.senderName, ticket.senderEmail].filter(Boolean).join(" · ");
  const lines = [`🎫 *${subject}*`];
  if (ticket.stageName) lines.push(`_${ticket.stageName}_`);
  if (who) lines.push(`👤 ${who}`);
  if (ticket.url) lines.push(`<${ticket.url}|open in HubSpot>`);
  return {
    text: `🎫 ${subject}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
      { type: "actions", elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "🎯 Generate Response" }, action_id: "gen_success_from_ticket", value: String(ticket.id) },
        { type: "button", text: { type: "plain_text", text: "📄 Full message" }, action_id: "success_show_body", value: String(ticket.id) },
        { type: "button", text: { type: "plain_text", text: "💳 Plan" }, action_id: "success_plan", value: String(ticket.id) },
      ] },
    ],
  };
}
```

Export both: `module.exports = { buildCard, buildTicketCard };`

**Step 4: Run to verify it passes**

Run: `ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node --test src/successCard.test.js"`
Expected: PASS, 3 tests

**Step 5: Commit**

```bash
git add src/successCard.js src/successCard.test.js
git commit -m "feat(success): ticket card for pipeline-polled inquiries"
```

---

### Task 3: Poll diff and watermark

**Files:**
- Create: `src/successPoll.js`
- Test: `src/successPoll.test.js`

**Why a pure function:** the first-run watermark bug is the dangerous one. With no watermark the poller would card all 8,242 tickets into Slack. This isolates that decision so it is tested, not hoped for.

**Step 1: Write the failing test**

```js
const { test } = require("node:test");
const assert = require("node:assert");
const { unseenTickets, nextWatermark, seedWatermark } = require("./successPoll");

test("filters out already-carded tickets", () => {
  const seen = new Set(["1"]);
  const out = unseenTickets([{ id: "1" }, { id: "2" }], (id) => seen.has(id));
  assert.deepEqual(out.map((t) => t.id), ["2"]);
});

test("watermark advances to the newest createdate", () => {
  const out = nextWatermark("2026-09-01T00:00:00Z", [
    { createdate: "2026-09-10T00:00:00Z" }, { createdate: "2026-09-12T00:00:00Z" },
  ]);
  assert.equal(out, "2026-09-12T00:00:00Z");
});

test("watermark never moves backwards", () => {
  assert.equal(nextWatermark("2026-09-20T00:00:00Z", [{ createdate: "2026-09-01T00:00:00Z" }]), "2026-09-20T00:00:00Z");
});

test("empty batch leaves the watermark alone", () => {
  assert.equal(nextWatermark("2026-09-20T00:00:00Z", []), "2026-09-20T00:00:00Z");
});

test("seedWatermark returns now, never the epoch", () => {
  const iso = seedWatermark(new Date("2026-09-15T12:00:00Z"));
  assert.equal(iso, "2026-09-15T12:00:00.000Z");
});
```

**Step 2: Run to verify it fails**

Run: `ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node --test src/successPoll.test.js"`
Expected: FAIL, cannot find module `./successPoll`

**Step 3: Implement**

```js
// src/successPoll.js
// Pure helpers for the Success pipeline poller. Kept side-effect free so the
// first-run behaviour (seed to NOW, never card the whole 8k-ticket backlog) is
// covered by tests rather than discovered in Slack.

const unseenTickets = (tickets, isSeen) => (tickets || []).filter((t) => t && t.id && !isSeen(String(t.id)));

const nextWatermark = (current, tickets) => {
  let best = current;
  for (const t of tickets || []) {
    const c = t && t.createdate;
    if (c && Date.parse(c) > Date.parse(best)) best = c;
  }
  return best;
};

const seedWatermark = (now = new Date()) => now.toISOString();

module.exports = { unseenTickets, nextWatermark, seedWatermark };
```

**Step 4: Run to verify it passes**

Run: `ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node --test src/successPoll.test.js"`
Expected: PASS, 5 tests

**Step 5: Commit**

```bash
git add src/successPoll.js src/successPoll.test.js
git commit -m "feat(success): poll diff helpers with safe first-run watermark"
```

---

### Task 4: The `successApp` block

**Files:**
- Modify: `src/index.js`, immediately after the community-app block that ends near `:1721`

**Step 1: Add the gated block**

```js
  // ── Success Bot (separate Slack app: mio_success_helper). Own Socket Mode
  // connection, own poller over the Mio - Customer Success pipeline, own action
  // handlers (buttons this app posts arrive on THIS app's socket, so they cannot
  // be served by boltApp). No-ops entirely unless both tokens are set.
  if (process.env.SLACK_SUCCESS_BOT_TOKEN && process.env.SLACK_SUCCESS_APP_TOKEN) {
    try {
      const { App } = require("@slack/bolt");
      const { buildTicketCard } = require("./successCard");
      const { unseenTickets, nextWatermark, seedWatermark } = require("./successPoll");
      const SUCCESS_PIPELINE = process.env.SUCCESS_PIPELINE_ID || "27082084";
      const SUCCESS_CHANNEL = process.env.SLACK_SUCCESS_CHANNEL || process.env.SLACK_CHANNEL || "#mio-da";
      const SUCCESS_POLL_MS = Number(process.env.SUCCESS_POLL_INTERVAL_MS || 120000);
      const WM_KEY = "success:pollwatermark";

      const successApp = new App({
        token: process.env.SLACK_SUCCESS_BOT_TOKEN,
        appToken: process.env.SLACK_SUCCESS_APP_TOKEN,
        socketMode: true, logLevel: "error",
      });

      const successSlack = createSlackClient({ token: process.env.SLACK_SUCCESS_BOT_TOKEN, channel: SUCCESS_CHANNEL, dryRun: DRY_RUN, log });

      // Spawn one /mio-success run. Shared by the card button and app_mention.
      const runSuccessFor = async ({ inquiryText, channel, threadTs, userId, source }) => {
        const usageId = usage.record({ source, action: "success", user_id: userId, channel, mode: "success", prompt: String(inquiryText).slice(0, 500), thread_ts: threadTs });
        const { spawn } = require("child_process");
        const args = [path.join(__dirname, "successRunner.js"), channel, threadTs, inquiryText, userId || "", ""];
        const child = spawn(process.execPath, args, {
          cwd: path.join(__dirname, ".."),
          env: { ...process.env, MIODA_USAGE_ID: String(usageId), SUCCESS_AS_BOT: "1" },
          stdio: "inherit",
        });
        child.on("exit", (code) => { log(`success runner exited (${code})`); if (usageId && code !== 0) usage.finish(usageId, { status: "error", error: `worker exited ${code}` }); });
        child.on("error", (e) => { log(`success runner spawn error: ${e.message}`); if (usageId) usage.finish(usageId, { status: "error", error: e.message }); });
      };

      successApp.event("app_mention", async ({ event, client }) => {
        try {
          if (event.bot_id || event.subtype) return;
          const ask = String(event.text || "").replace(/<@[A-Z0-9]+>/g, "").trim();
          const channel = event.channel;
          const rootTs = event.thread_ts || event.ts;
          let inquiryText = ask;
          // Mentioned bare under an inquiry → read the thread parent (channels:history).
          if (!inquiryText && event.thread_ts) {
            try {
              const rep = await client.conversations.replies({ channel, ts: rootTs, limit: 5 });
              inquiryText = String((rep.messages && rep.messages[0] && rep.messages[0].text) || "").trim();
            } catch (e) { log("success app_mention thread read failed: " + e.message); }
          }
          if (!inquiryText) {
            await client.chat.postMessage({ channel, thread_ts: rootTs, text: "Paste the inquiry (or mention me in the thread under it) and I'll verify the plan and stage the ticket." }).catch(() => {});
            return;
          }
          if (successState.isGenerated(store, rootTs)) return;
          successState.markGenerated(store, rootTs);
          await runSuccessFor({ inquiryText, channel, threadTs: rootTs, userId: event.user, source: "mention" });
        } catch (e) { log("success app_mention error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      successApp.action("gen_success_from_ticket", async ({ ack, body, client }) => {
        await ack();
        try {
          const ticketId = body.actions[0].value;
          const channel = body.channel.id;
          if (successState.isGenerated(store, ticketId)) return;
          successState.markGenerated(store, ticketId);
          const t = await hubspot.fetchTicket(ticketId);
          const inquiryText = [t.subject, t.senderEmail && `Email: ${t.senderEmail}`, t.body].filter(Boolean).join("\n");
          await runSuccessFor({ inquiryText, channel, threadTs: body.message.ts, userId: body.user.id, source: "button" });
        } catch (e) { log("gen_success_from_ticket error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      successApp.action("success_show_body", async ({ ack, body, client }) => {
        await ack();
        try {
          const t = await hubspot.fetchTicket(body.actions[0].value);
          await client.views.open({
            trigger_id: body.trigger_id,
            view: { type: "modal", title: { type: "plain_text", text: "Full message" }, close: { type: "plain_text", text: "Close" }, blocks: bodyBlocks(t.body || "(no body)") },
          });
        } catch (e) { log("success_show_body error: " + e.message); }
      });

      // Mirrors boltApp's customer_info handler (index.js:1178). Duplicated rather
      // than extracted: a shared helper would mean editing the DA's live path for
      // no behavioural gain.
      successApp.action("success_plan", async ({ ack, body, client }) => {
        await ack();
        let viewId = null;
        try {
          const ticketId = body.actions[0].value;
          let email = (store.getMeta && store.getMeta(`sender:${ticketId}`)) || "";
          if (!email && hubspot) { try { email = (await hubspot.fetchTicket(ticketId)).senderEmail || ""; } catch {} }
          const opened = await client.views.open({
            trigger_id: body.trigger_id,
            view: customerModalView({ result: { kind: "loading" }, ticketId, query: email }),
          });
          viewId = opened.view.id;
          const result = email ? await createChargebeeClient().lookup({ email }) : { kind: "empty" };
          await client.views.update({ view_id: viewId, view: customerModalView({ result, ticketId, query: email }) });
        } catch (e) {
          log("success_plan error: " + (e.data ? JSON.stringify(e.data) : e.message));
          if (viewId) await client.views.update({ view_id: viewId, view: customerModalView({ result: { kind: "error", message: e.message }, query: "" }) }).catch(() => {});
        }
      });

      const successTick = async () => {
        try {
          let wm = store.getMeta(WM_KEY);
          if (!wm) { wm = seedWatermark(); store.setMeta(WM_KEY, wm); log(`success poller seeded watermark at ${wm} (backlog intentionally skipped)`); return; }
          const tickets = await hubspot.fetchTicketsSince(wm, { cap: 100, pipelineId: SUCCESS_PIPELINE });
          const fresh = unseenTickets(tickets, (id) => successState.isCarded(store, id));
          for (const t of fresh) {
            await successSlack.post(buildTicketCard(t));
            successState.markCarded(store, String(t.id));
            log(`success carded ticket ${t.id}`);
          }
          store.setMeta(WM_KEY, nextWatermark(wm, tickets));
        } catch (e) { log("success poll error: " + (e.response ? e.response.status : e.message)); }
      };

      await successApp.start();
      setInterval(successTick, SUCCESS_POLL_MS);
      log(`Success Bot active (pipeline ${SUCCESS_PIPELINE} → ${SUCCESS_CHANNEL}, every ${SUCCESS_POLL_MS}ms)`);
    } catch (e) {
      log("Success Bot failed to start: " + e.message);
    }
  }
```

**Step 2: Confirm the required symbols are in scope at that point in `index.js`**

Run: `ssh mio-air "cd ~/mio-da-server && grep -nE 'require\(\"\./(customerInfo|successState|usage)\"\)|^const path|createSlackClient|bodyBlocks' src/index.js | head"`
Expected: `path`, `createSlackClient`, `bodyBlocks`, `successState`, `usage`, `customerInfo`, `hubspot`, `store`, `log`, `DRY_RUN` all resolvable. If `customerInfo` is not already required, add it, or drop the `success_plan` button from Task 2 and this block.

**Step 3: Syntax check**

Run: `ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node --check src/index.js"`
Expected: no output

**Step 4: Commit**

```bash
git add src/index.js
git commit -m "feat(success): standalone Slack app with pipeline poller and mention surface"
```

---

### Task 5: Runner posts as the Success bot

**Files:**
- Modify: `src/successRunner.js:39`

**Step 1: Implement**

```js
const slack = createSlackClient({
  channel,
  token: process.env.SUCCESS_AS_BOT === "1" ? process.env.SLACK_SUCCESS_BOT_TOKEN : undefined,
});
```

`createSlackClient` already falls back to `SLACK_BOT_TOKEN` when `token` is undefined, so the existing Zapier-button path is untouched.

**Step 2: Syntax check and commit**

```bash
ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node --check src/successRunner.js"
git add src/successRunner.js
git commit -m "fix(success): runner posts under the Success bot identity when spawned by it"
```

---

### Task 6: First light

**This is the first time `/mio-success` will ever have executed.** `usage` has zero `mode:'success'` rows. Expect to iterate.

**Step 1: Restart and confirm three sockets**

```bash
ssh mio-air "launchctl kickstart -k gui/\$(id -u)/com.mioda.server"
sleep 20
ssh mio-air "log show --predicate 'process == \"node\"' --last 2m 2>/dev/null | tail -40"
```
Expected: `Success Bot active (pipeline 27082084 …)`, the community listener line, and DA still answering. Verify DA is healthy by mentioning it.

**Step 2: Confirm the watermark seeded, not backfilled**

```bash
ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node -e \"
const s=require('./src/store').createStore();console.log('watermark:',s.getMeta('success:pollwatermark'))\""
```
Expected: an ISO timestamp near now. **If Slack fills with hundreds of cards, stop the service immediately** and check Task 3's seeding.

**Step 3: Drive one ticket through**

Create a test ticket in pipeline `27082084`, or wait for a real one. Confirm a card appears in the channel, then click **🎯 Generate Response**.

**Step 4: Watch the run**

```bash
ssh mio-air "cd ~/mio-da-server && /usr/local/bin/node -e \"
const D=require('better-sqlite3');const d=new D('data/state.db',{readonly:true});
console.log(d.prepare(\\\"select id,mode,source,status,error from usage where mode='success' order by id desc limit 5\\\").all())\""
```
Expected: a `mode:'success'` row. Anything other than `status:'ok'` means read the runner output in the service log.

**Step 5: Verify the output contract**

The final line must be `TICKET_URL=<url>` or `TICKET_URL=none`. If the model cannot reach HubSpot to write, `TICKET_URL=none` plus an inline draft is the supported degraded path, and it tells us the write half of `success/CLAUDE.md` needs work (only the read half is verified so far).

**Step 6: Commit any fixes**

---

## Deferred

- **Env allowlist on the success spawn.** Originally Task 1 of the earlier design. Deferred deliberately: the surface currently has no documented path to most credentials anyway, and filtering before first light would confuse "wrong allowlist" with "never worked". Revisit once Task 6 is green, using the dependency set the run actually exercises.
- **Migrating the Zapier Generate Response button** off the DA bot.
- **Retiring Zapier steps 3 and 4**, per the 2026-09-02 design.

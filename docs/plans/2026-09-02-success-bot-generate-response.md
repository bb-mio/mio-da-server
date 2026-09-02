# Success Bot — "Generate Response" Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add a "Generate Response" button to each Zapier DFY inquiry in `#mio-success-inquiries` that runs the real `/mio-success` pipeline (Chargebee verify → HubSpot Success-pipeline ticket → humanized draft note) on the mio-air box, with `/mio-da`-style live status, then pings the clicker with the ticket link.

**Architecture:** Reuse the existing `@slack/bolt` Socket-Mode app in `mio-da-server`. A `message` watcher on `C07KVC68Y6Q` threads a button; its action spawns a new `successRunner.js` (modeled on `askWorker.js`) that runs `claude -p` on a new `success/` surface whose `skills/` are rsynced from the canonical `~/.claude/skills`. Reuses `chargebeeClient.js`, `hubspotClient.js`, `ticket.js`, `store.js`, `usage.js`.

**Tech Stack:** Node (CommonJS), `@slack/bolt` v4 (Socket Mode), `better-sqlite3` (store), `node:test` runner (`npm test` = `node --test src/`), headless `claude -p --output-format stream-json`.

**Design doc:** `docs/plans/2026-09-02-success-bot-generate-response-design.md`

**Working dir for all paths:** `~/mio-da-server` on `ssh mio-air`. Run tests with `ssh mio-air 'cd ~/mio-da-server && node --test src/<file>'`.

---

## Task 1: Inquiry matcher (pure function)

Detect whether a Slack `message` event is a Zapier DFY inquiry we should offer a button on.

**Files:**
- Create: `src/successMatch.js`
- Test: `src/successMatch.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const { isDfyInquiry, extractInquiryText } = require("./successMatch");

test("matches a Zapier DFY inquiry by text", () => {
  const ev = { text: "New DFY Inquiry\nName: Traci Penrod\nEmail: traci@artsyalbums.com", bot_id: "B123", subtype: "bot_message" };
  assert.equal(isDfyInquiry(ev), true);
});

test("ignores a human chat message", () => {
  assert.equal(isDfyInquiry({ text: "hey team what's up", user: "U1" }), false);
});

test("ignores our own button card", () => {
  assert.equal(isDfyInquiry({ text: "🎯 Generate a response?", bot_id: "B_SELF", subtype: "bot_message" }), false);
});

test("extractInquiryText returns the raw inquiry body", () => {
  const ev = { text: "New DFY Inquiry\nName: Traci" };
  assert.match(extractInquiryText(ev), /Name: Traci/);
});
```

**Step 2: Run test to verify it fails**

Run: `ssh mio-air 'cd ~/mio-da-server && node --test src/successMatch.test.js'`
Expected: FAIL ("Cannot find module './successMatch'").

**Step 3: Write minimal implementation**

```js
// src/successMatch.js
// Detect a Zapier "New DFY Inquiry" post in #mio-success-inquiries.
// Zapier posts as a bot; we match on the inquiry text so we never depend on a
// specific bot_id. We explicitly reject our own button card text.
function isDfyInquiry(ev) {
  if (!ev || typeof ev.text !== "string") return false;
  if (/Generate a response\?/i.test(ev.text)) return false; // our own card
  return /New DFY Inquiry/i.test(ev.text) && /Email:/i.test(ev.text);
}

function extractInquiryText(ev) {
  return (ev && ev.text) ? String(ev.text) : "";
}

module.exports = { isDfyInquiry, extractInquiryText };
```

**Step 4: Run test to verify it passes**

Run: `ssh mio-air 'cd ~/mio-da-server && node --test src/successMatch.test.js'`
Expected: PASS (4/4).

**Step 5: Commit**

```bash
ssh mio-air 'cd ~/mio-da-server && git add src/successMatch.js src/successMatch.test.js && git -c user.name="claude-flow" -c user.email="ruv@ruv.net" commit -m "feat(success): DFY inquiry matcher"'
```

---

## Task 2: Idempotency guard (store-backed)

Ensure one source message → at most one button, and one button → at most one run.

**Files:**
- Create: `src/successState.js`
- Test: `src/successState.test.js`

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const os = require("os"), path = require("path"), fs = require("fs");
const { createStore } = require("./store");
const { markCarded, isCarded, markGenerated, isGenerated } = require("./successState");

function tmpStore() {
  const p = path.join(os.tmpdir(), `succ-${Date.now()}-${Math.random()}.db`);
  return { store: createStore(p), p };
}

test("carded + generated flags round-trip", () => {
  const { store } = tmpStore();
  const ts = "1788358934.001";
  assert.equal(isCarded(store, ts), false);
  markCarded(store, ts);
  assert.equal(isCarded(store, ts), true);
  assert.equal(isGenerated(store, ts), false);
  markGenerated(store, ts);
  assert.equal(isGenerated(store, ts), true);
  store.close();
});
```

**Step 2: Run test to verify it fails**

Run: `ssh mio-air 'cd ~/mio-da-server && node --test src/successState.test.js'`
Expected: FAIL ("Cannot find module './successState'").

**Step 3: Write minimal implementation**

```js
// src/successState.js
// Idempotency for the Success Bot, using the existing key/value meta store.
const carded = (ts) => `success:carded:${ts}`;
const generated = (ts) => `success:generated:${ts}`;

const markCarded = (store, ts) => store.setMeta(carded(ts), "1");
const isCarded = (store, ts) => store.getMeta(carded(ts)) === "1";
const markGenerated = (store, ts) => store.setMeta(generated(ts), "1");
const isGenerated = (store, ts) => store.getMeta(generated(ts)) === "1";

module.exports = { markCarded, isCarded, markGenerated, isGenerated };
```

**Step 4: Run test to verify it passes**

Run: `ssh mio-air 'cd ~/mio-da-server && node --test src/successState.test.js'`
Expected: PASS.

**Step 5: Commit**

```bash
ssh mio-air 'cd ~/mio-da-server && git add src/successState.js src/successState.test.js && git -c user.name="claude-flow" -c user.email="ruv@ruv.net" commit -m "feat(success): idempotency guard"'
```

---

## Task 3: Success surface + skills sync

Create the surface the runner spawns into, and a sync script that mirrors the canonical skills.

**Files:**
- Create (on Air): `~/mio-da-server/success/CLAUDE.md`
- Create (this machine): `scripts/sync-success-skills.sh` in the repo, run from the main machine (where `~/.claude/skills` lives)

**Step 1: Write `success/CLAUDE.md`**

```markdown
# Success Surface — /mio-success

You run the Membership.io DFY / sales-outreach flow for a single inquiry.

The AUTHORITATIVE playbook is in `./skills/` (synced from the maintained
skills). Follow them exactly, in this order:
1. `./skills/sales-outreach/SKILL.md` — DFY/demo/mobile-app flows, credit rules, ticket + draft-note format
2. `./skills/customer-compass/SKILL.md` — brand voice, Karleigh's tone
3. `./skills/mio-communication-standards/SKILL.md` — SLAs, structure
4. `./skills/humanizer/SKILL.md` if present — final pass

Hard rules:
- VERIFY the live Chargebee plan BY DOMAIN before any credit talk. Never infer plan/credit from "TME"/"Searchie". Grow/Start = no credit.
- Create the HubSpot ticket in the Mio - Customer Success pipeline (27082084, stage New 61841189, owner Karleigh 304087471) AND stage the draft as a NOTE on the ticket + contact (📧 DRAFT REPLY header, <div>-per-line HTML, 3 subject options).
- Do NOT send email or pin/delete notes.
- Your FINAL stdout line MUST be exactly: `TICKET_URL=<url>` so the caller can ping with the link.
```

**Step 2: Write the sync script**

```bash
#!/usr/bin/env bash
# scripts/sync-success-skills.sh — run on the MAIN machine (has ~/.claude/skills).
# Mirrors the canonical skills to the Air's success surface. Single source of truth.
set -euo pipefail
SRC="$HOME/.claude/skills"
DEST_HOST="mio-air"
DEST="~/mio-da-server/success/skills"
ssh "$DEST_HOST" "mkdir -p $DEST"
for skill in sales-outreach customer-compass mio-communication-standards humanizer; do
  if [ -d "$SRC/$skill" ]; then
    rsync -az --delete "$SRC/$skill/" "$DEST_HOST:$DEST/$skill/"
    echo "synced $skill"
  fi
done
```

**Step 3: Create surface + run sync**

```bash
ssh mio-air 'mkdir -p ~/mio-da-server/success'
# write success/CLAUDE.md (scp the file authored above)
chmod +x scripts/sync-success-skills.sh && ./scripts/sync-success-skills.sh
```

**Step 4: Verify**

Run: `ssh mio-air 'ls ~/mio-da-server/success/skills/ && test -f ~/mio-da-server/success/CLAUDE.md && echo OK'`
Expected: lists `sales-outreach customer-compass mio-communication-standards` and `OK`.

**Step 5: Commit** (skills/ is git-ignored on the Air; commit the surface CLAUDE.md + script)

```bash
# commit sync script on this machine's repo checkout, and CLAUDE.md on the Air
ssh mio-air 'cd ~/mio-da-server && echo "success/skills/" >> .gitignore && git add success/CLAUDE.md .gitignore scripts/sync-success-skills.sh 2>/dev/null; git -c user.name="claude-flow" -c user.email="ruv@ruv.net" commit -m "feat(success): success surface + skills sync"'
```

---

## Task 4: successRunner.js — headless claude + ticket-URL extraction

**Files:**
- Create: `src/successRunner.js` (clone of `askWorker.js` argv/status pattern)
- Create: `src/successParse.js` (pure ticket-URL extractor)
- Test: `src/successParse.test.js`

**Step 1: Write the failing test (parser only — the pure, testable core)**

```js
const test = require("node:test");
const assert = require("node:assert");
const { extractTicketUrl } = require("./successParse");

test("pulls TICKET_URL sentinel from claude output", () => {
  const out = "…did the work…\nTICKET_URL=https://app.hubspot.com/contacts/23365482/record/0-5/48143467173\n";
  assert.equal(extractTicketUrl(out), "https://app.hubspot.com/contacts/23365482/record/0-5/48143467173");
});

test("falls back to first hubspot ticket link if no sentinel", () => {
  const out = "see https://app.hubspot.com/contacts/23365482/record/0-5/999 for the draft";
  assert.equal(extractTicketUrl(out), "https://app.hubspot.com/contacts/23365482/record/0-5/999");
});

test("returns null when no url", () => {
  assert.equal(extractTicketUrl("no link here"), null);
});
```

**Step 2: Run test to verify it fails**

Run: `ssh mio-air 'cd ~/mio-da-server && node --test src/successParse.test.js'`
Expected: FAIL (module not found).

**Step 3: Write `src/successParse.js`**

```js
// src/successParse.js
function extractTicketUrl(out) {
  const s = String(out || "");
  const m = s.match(/TICKET_URL=(\S+)/);
  if (m) return m[1];
  const link = s.match(/https:\/\/app\.hubspot\.com\/contacts\/\d+\/record\/0-5\/\d+/);
  return link ? link[0] : null;
}
module.exports = { extractTicketUrl };
```

**Step 4: Run test to verify it passes**

Run: `ssh mio-air 'cd ~/mio-da-server && node --test src/successParse.test.js'`
Expected: PASS.

**Step 5: Write `src/successRunner.js`** (no unit test — thin I/O shell over the tested parser + the proven mioVaRunner spawn; verified in Task 8 E2E)

Model exactly on `askWorker.js`:
- argv: `<channel> <thread_ts> <inquiryText> <clickerUserId> [preStatusTs]`
- Post/update a live status message with the same `render()` + 12s heartbeat pattern, but with success-flavored default step text ("Verifying the plan in Chargebee…").
- Spawn claude via a `runSuccess()` in `mioVaRunner.js` OR reuse `spawnMioVaOnce` with `cwd: path.join(__dirname, "..", "success")` and the success system prompt. Capture full stdout.
- On finish: `const url = extractTicketUrl(answer)`; update status to `✅ Draft ready — {secs}s`; post a thread reply: `` `<@${clicker}> your draft's ready 👉 ${url}` `` (or, if `url` is null, post the draft text inline as fallback and say the ticket couldn't be confirmed).
- Record `usage.finish(...)` like askWorker.

**Step 6: Commit**

```bash
ssh mio-air 'cd ~/mio-da-server && git add src/successParse.js src/successParse.test.js src/successRunner.js && git -c user.name="claude-flow" -c user.email="ruv@ruv.net" commit -m "feat(success): runner + ticket-url parser"'
```

---

## Task 5: Channel watcher → post the button card

**Files:**
- Create: `src/successCard.js` (pure block-kit builder)
- Test: `src/successCard.test.js`
- Modify: `src/index.js` (register a `message` handler, near the other `boltApp.*` handlers ~line 685+)

**Step 1: Write the failing test**

```js
const test = require("node:test");
const assert = require("node:assert");
const { buildCard } = require("./successCard");

test("card has a Generate Response button carrying the source ts", () => {
  const c = buildCard("1788358934.001");
  const btn = c.blocks.flatMap(b => b.elements || []).find(e => e.action_id === "gen_success_response");
  assert.ok(btn, "button present");
  assert.equal(btn.value, "1788358934.001");
  assert.match(c.text, /Generate a response/i);
});
```

**Step 2: Run test to verify it fails**

Run: `ssh mio-air 'cd ~/mio-da-server && node --test src/successCard.test.js'`
Expected: FAIL.

**Step 3: Write `src/successCard.js`**

```js
// src/successCard.js
function buildCard(sourceTs) {
  return {
    text: "🎯 Generate a response?",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: "🎯 *DFY inquiry* — generate the verified draft + ticket?" } },
      { type: "actions", elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "Generate Response" }, action_id: "gen_success_response", value: sourceTs },
      ] },
    ],
  };
}
module.exports = { buildCard };
```

**Step 4: Run test to verify it passes** — Expected: PASS.

**Step 5: Wire the watcher in `index.js`** (inside the block where `boltApp` is created, alongside the other handlers):

```js
const { isDfyInquiry } = require("./successMatch");
const { buildCard } = require("./successCard");
const successState = require("./successState");
const SUCCESS_CHANNEL = process.env.SUCCESS_CHANNEL_ID || "C07KVC68Y6Q";

boltApp.event("message", async ({ event, client }) => {
  try {
    if (event.channel !== SUCCESS_CHANNEL) return;
    if (event.thread_ts) return;               // only top-level inquiry posts
    if (!isDfyInquiry(event)) return;
    if (successState.isCarded(store, event.ts)) return;   // idempotent
    const card = buildCard(event.ts);
    await client.chat.postMessage({ channel: event.channel, thread_ts: event.ts, text: card.text, blocks: card.blocks });
    successState.markCarded(store, event.ts);
    log(`success: carded DFY inquiry ${event.ts}`);
  } catch (e) { log("success message watcher error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
});
```

**Step 6: Commit**

```bash
ssh mio-air 'cd ~/mio-da-server && git add src/successCard.js src/successCard.test.js src/index.js && git -c user.name="claude-flow" -c user.email="ruv@ruv.net" commit -m "feat(success): channel watcher posts Generate Response button"'
```

---

## Task 6: Action handler → spawn runner + ping clicker

**Files:**
- Modify: `src/index.js` (add `boltApp.action("gen_success_response", …)`)

**Step 1: Add the handler** (model on `run_va`):

```js
boltApp.action("gen_success_response", async ({ ack, body, client }) => {
  await ack();
  try {
    const sourceTs = body.actions[0].value;
    const channel = body.channel.id;
    const clicker = body.user.id;
    if (successState.isGenerated(store, sourceTs)) return;   // idempotent
    successState.markGenerated(store, sourceTs);

    // Replace the button so it can't be clicked twice
    await client.chat.update({ channel, ts: body.message.ts,
      text: `⏳ Generating… (started by <@${clicker}>)`,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: `⏳ *Generating the draft…* _(started by <@${clicker}>)_` } }] }).catch(() => {});

    // Fetch the original inquiry text from the source message
    const src = await client.conversations.history({ channel, latest: sourceTs, inclusive: true, limit: 1 });
    const inquiryText = (src.messages && src.messages[0] && src.messages[0].text) || "";

    const statusTs = (await client.chat.postMessage({ channel, thread_ts: sourceTs, text: "🔎 Success Bot is working on this…" })).ts;
    const usageId = usage.record({ source: "button", action: "gen_success_response", user_id: clicker, channel, mode: "success", prompt: inquiryText.slice(0, 500), thread_ts: sourceTs });

    const { spawn } = require("child_process");
    const child = spawn("node", ["src/successRunner.js", channel, sourceTs, inquiryText, clicker, statusTs], {
      cwd: __dirname + "/..", detached: true, stdio: "ignore",
      env: { ...process.env, MIODA_USAGE_ID: String(usageId) },
    });
    child.unref();
    log(`success: spawned runner for ${sourceTs} (clicker ${clicker})`);
  } catch (e) { log("gen_success_response error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
});
```

**Step 2: Sanity check** — no unit test (Slack I/O). Verify the server still boots:

Run: `ssh mio-air 'cd ~/mio-da-server && node -e "require(\"./src/successCard\");require(\"./src/successState\");require(\"./src/successMatch\");require(\"./src/successParse\");console.log(\"requires OK\")"'`
Expected: `requires OK`.

**Step 3: Commit**

```bash
ssh mio-air 'cd ~/mio-da-server && git add src/index.js && git -c user.name="claude-flow" -c user.email="ruv@ruv.net" commit -m "feat(success): action handler spawns runner + pings clicker"'
```

---

## Task 7: Slack app config + env

**Manual, in the Slack app admin (api.slack.com/apps → the DA app):**

**Step 1:** Event Subscriptions → Subscribe to bot events → add `message.channels`. Reinstall the app if prompted.

**Step 2:** Invite the bot to the channel:

Run (from any workspace member): `/invite @<bot>` in `#mio-success-inquiries`.

**Step 3:** Add env on the Air:

```bash
ssh mio-air 'cd ~/mio-da-server && grep -q SUCCESS_CHANNEL_ID .env || echo "SUCCESS_CHANNEL_ID=C07KVC68Y6Q" >> .env'
```

**Step 4:** Restart the service (however the box runs it — launchd/pm2). Confirm it connects (Socket Mode) and logs no errors.

---

## Task 8: End-to-end staging verification

**Step 1:** In `#mio-success-inquiries`, paste a real sample "New DFY Inquiry" block (e.g. the Traci Penrod submission) as a top-level message.

**Step 2:** Confirm the bot threads the **Generate Response** card within a few seconds.

**Step 3:** Click it. Confirm:
- Button is replaced with "⏳ Generating…" (can't double-click).
- A live status message updates through Chargebee → ticket → "✅ Draft ready — Ns".
- A thread reply @-mentions you with the HubSpot ticket link.

**Step 4:** Open the ticket. Confirm: Success pipeline, stage New, owner Karleigh; a 📧 DRAFT REPLY note on the ticket + contact; correct plan verified (Grow → **no credit**, Hub Review quoted at **$99** — proving the stale-Zapier pricing bug is gone).

**Step 5:** Click again (or re-post) to confirm idempotency: no second ticket.

---

## Task 9: Retire Zapier steps 3 & 4

**Manual, in Zapier (only after Task 8 passes):**

**Step 1:** Delete step 4 ("Send Channel Message" that posts the AI draft).
**Step 2:** Delete step 3 ("Run JavaScript" Anthropic draft). Keep step 2 (posts the inquiry — the bot's trigger).
**Step 3:** Rotate the exposed Anthropic key that was in that step (it was visible in a screenshot).
**Step 4:** Turn the zap on; post a test submission; confirm only the bot's card appears (no stale draft).

---

## Reuse checklist (don't rebuild)

- Status message + 12s heartbeat: copy from `askWorker.js` `render()`/heartbeat.
- Claude spawn: reuse `spawnMioVaOnce`/`runMioVaAsk` in `mioVaRunner.js` with `cwd` = success surface.
- Ticket/contact writes: the skill drives HubSpot via `hubspotClient.js`/`ticket.js` already on the box.
- KV/idempotency: `store.setMeta/getMeta` (`store.js`).
- Usage/dashboard: `usage.record/finish`.
- Backup Claude account failover: inherited from `mioVaRunner.js`.

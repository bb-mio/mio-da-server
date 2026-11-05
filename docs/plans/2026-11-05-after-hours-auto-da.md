# After-hours auto DA: implementation plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Outside Mon–Fri 9–5 ET (and all weekend), the DA runs by itself on every Mio - Support
ticket that is waiting on us. It posts its full answer in the Slack ticket thread and as a HubSpot
note with private screenshot attachments, and a 9 AM summary lists what ran overnight.

**Architecture:** One scanner, `src/autoRun.js`, runs every 5-minute poll tick. While auto mode is on,
it searches open Mio - Support tickets whose latest customer message is newer than our latest reply
(HubSpot `hs_last_message_received_at` > `hs_last_message_sent_at`). That one rule covers new
tickets, customer replies and the 5 PM sweep. It queues each one, once per customer message, as a
**background** job: the worker pool keeps a slot free for manual runs. The existing draft worker
does the run. `src/ticketNote.js` turns the finished draft and its screenshots into a HubSpot note.
Each run's outcome goes in a day log that the 9 AM summary reads.

**Tech Stack:** Node 20 (CommonJS), node:test, better-sqlite3 store (`meta` key/value), HubSpot
CRM v3 (tickets search, notes, files v3), Slack Web API through `src/slackClient.js`.

**Design:** `docs/plans/2026-11-05-after-hours-auto-da-design.md`.

---

## Ground rules for this repo (read first)

- Work on the Air: `ssh mio-air-ts`, repo `~/mio-da-server`. Tests:
  `cd ~/mio-da-server && PATH=/Users/brandon/.local/node/bin:$PATH node --test src/<file>.test.js`.
  Full suite: `PATH=/Users/brandon/.local/node/bin:$PATH npm test` (expect `# fail 0`).
- **Other sessions leave uncommitted edits.** At planning time `src/draft.js` and
  `src/hubspotClient.js` (and others) had uncommitted changes that aren't ours. **Never `git add` a
  whole file that has edits from someone else.** Before editing such a file, copy it:
  `cp src/draft.js /tmp/draft.base.js`. To commit, stage only our hunks:
  `diff -u /tmp/draft.base.js src/draft.js | sed '1,2c --- a/src/draft.js\n+++ b/src/draft.js' > /tmp/mine.patch && git apply --cached /tmp/mine.patch`,
  then check `git diff --cached` shows only our lines. If `git apply --cached` fails because our hunk
  overlaps someone else's, stop and ask Brandon.
- Commit only when the full suite passes. End every commit message with
  `Co-Authored-By: claude-flow <ruv@ruv.net>`.
- Workers (`draftWorker.js`, `draft.js`, `ticketNote.js`) load fresh on each run. `index.js` changes
  need a restart once nothing is running:
  `for i in $(seq 1 36); do if pgrep -f 'src/(draftWorker|askWorker|engineerWorker)\.js' >/dev/null; then sleep 15; else launchctl kickstart -k gui/$(id -u)/com.mioda.server; break; fi; done`
- Never post to Slack or write HubSpot from a test. Live writes only in Task 12, on the ticket
  Brandon picks.

---

### Task 1: The schedule (`isOn`, `mode`)

**Files:**
- Create: `src/autoRun.js`
- Test: `src/autoRun.test.js`

**Step 1: Write the failing test**

```js
// src/autoRun.test.js
const test = require("node:test");
const assert = require("node:assert");
const { isOn, mode } = require("./autoRun");
const at = (iso) => new Date(iso);

test("off Mon-Fri 9-5 Eastern, on otherwise and all weekend, across both DST changes", () => {
  assert.equal(isOn(at("2026-11-05T14:00:00Z")), false);   // Thu 9:00 EST
  assert.equal(isOn(at("2026-11-05T13:59:00Z")), true);    // Thu 8:59 EST
  assert.equal(isOn(at("2026-11-05T21:59:00Z")), false);   // Thu 16:59 EST
  assert.equal(isOn(at("2026-11-05T22:00:00Z")), true);    // Thu 17:00 EST
  assert.equal(isOn(at("2026-11-07T17:00:00Z")), true);    // Sat noon
  assert.equal(isOn(at("2026-11-08T17:00:00Z")), true);    // Sun noon
  assert.equal(isOn(at("2026-10-27T13:30:00Z")), false);   // Tue 9:30 EDT
  assert.equal(isOn(at("2026-10-27T12:30:00Z")), true);    // Tue 8:30 EDT
  assert.equal(isOn(at("2027-03-15T13:30:00Z")), false);   // Mon 9:30 EDT, after the spring change
});

test("AUTO_DA override: on / off / dry / schedule (default)", () => {
  const thuNoon = at("2026-11-05T17:00:00Z");
  assert.equal(mode({}), "schedule");
  assert.equal(isOn(thuNoon, { AUTO_DA: "on" }), true);
  assert.equal(isOn(at("2026-11-07T17:00:00Z"), { AUTO_DA: "off" }), false);
  assert.equal(mode({ AUTO_DA: "dry" }), "dry");
  assert.equal(isOn(thuNoon, { AUTO_DA: "dry" }), false);   // dry follows the schedule
  assert.equal(mode({ AUTO_DA: "nonsense" }), "schedule");
});
```

**Step 2: Run, expect FAIL** (`Cannot find module './autoRun'`).

**Step 3: Implement**

```js
// src/autoRun.js
// autoRun — the DA runs by itself on Mio - Support tickets while the team is off shift (Brandon,
// 2026-11-05: off Mon-Fri 9-5 ET, on otherwise and all weekend). Design:
// docs/plans/2026-11-05-after-hours-auto-da-design.md.
const ET_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", hourCycle: "h23" });

// AUTO_DA=schedule (default) | on | off | dry (follows the schedule, writes and queues nothing).
function mode(env = process.env) {
  const m = String(env.AUTO_DA || "schedule").toLowerCase();
  return ["schedule", "on", "off", "dry"].includes(m) ? m : "schedule";
}
function onShift(now) {
  const p = Object.fromEntries(ET_PARTS.formatToParts(now).map((x) => [x.type, x.value]));
  const weekday = !["Sat", "Sun"].includes(p.weekday);
  const h = Number(p.hour);
  return weekday && h >= 9 && h < 17;
}
function isOn(now = new Date(), env = process.env) {
  const m = mode(env);
  if (m === "on") return true;
  if (m === "off") return false;
  return !onShift(now);
}

module.exports = { isOn, mode, onShift };
```

**Step 4: Run, expect PASS.** Dry mode follows the schedule (`isOn` is true off shift). The tick in
Task 10 reads `mode()` and, when it's `dry`, logs instead of queueing.

**Step 5: Commit** `src/autoRun.js src/autoRun.test.js`: "autoRun: the schedule (off Mon-Fri 9-5 ET) and the AUTO_DA override".

---

### Task 2: Which tickets are waiting on us (pure)

**Files:** Modify `src/autoRun.js`; Test `src/autoRun.test.js`

**Step 1: Failing test**

```js
const { waitingOnUs, runKey, SUPPORT } = require("./autoRun");
const T = (p) => ({ id: "1", properties: { hs_pipeline: "26983269", hs_pipeline_stage: "61795077", hs_is_closed: "false", createdate: "2026-11-05T22:00:00Z", ...p } });

test("waiting on us: the customer's latest message is newer than our latest reply", () => {
  assert.equal(waitingOnUs(T({ hs_last_message_received_at: "2026-11-05T23:00:00Z", hs_last_message_sent_at: "2026-11-05T22:30:00Z" })), true);
  assert.equal(waitingOnUs(T({ hs_last_message_received_at: "2026-11-05T22:00:00Z", hs_last_message_sent_at: "2026-11-05T22:30:00Z" })), false); // an agent answered
  assert.equal(waitingOnUs(T({ hs_last_message_received_at: "2026-11-05T22:00:00Z" })), true);  // never answered
  assert.equal(waitingOnUs(T({ hs_pipeline_stage: "61795075" })), true);                         // a New ticket with no messages (form)
  assert.equal(waitingOnUs(T({ hs_pipeline_stage: "61795077" })), false);                        // no messages, not New: nothing to answer
  assert.equal(waitingOnUs(T({ hs_is_closed: "true", hs_last_message_received_at: "2026-11-05T23:00:00Z" })), false);
  assert.equal(waitingOnUs(T({ hs_pipeline_stage: SUPPORT.waitingOnDev, hs_last_message_received_at: "2026-11-05T23:00:00Z" })), false);
  assert.equal(waitingOnUs(T({ hs_pipeline: "0", hs_last_message_received_at: "2026-11-05T23:00:00Z" })), false); // TME - Support
});

test("one run per customer message", () => {
  assert.equal(runKey(T({ hs_last_message_received_at: "2026-11-05T23:00:00Z" })), "autorun:1:2026-11-05T23:00:00Z");
  assert.equal(runKey(T({})), "autorun:1:2026-11-05T22:00:00Z"); // no messages: keyed on creation
});
```

**Step 2: Run, expect FAIL.**

**Step 3: Implement** (append to `src/autoRun.js`, add to exports)

```js
// Mio - Support (stage ids read from the pipeline, 2026-11-05).
const SUPPORT = { pipeline: "26983269", stageNew: "61795075", waitingOnDev: "70927720" };
const ms = (v) => (v ? Date.parse(v) || 0 : 0);

// Pure: a ticket search result → is the customer waiting on us? Our first reply always comes
// minutes to hours after a ticket opens (no auto-acknowledgments, checked 2026-11-05), so "sent"
// means a person answered.
function waitingOnUs(t) {
  const p = t.properties || {};
  if (String(p.hs_pipeline) !== SUPPORT.pipeline) return false;
  if (String(p.hs_is_closed) === "true") return false;
  if (String(p.hs_pipeline_stage) === SUPPORT.waitingOnDev) return false;
  const rec = ms(p.hs_last_message_received_at), sent = ms(p.hs_last_message_sent_at);
  if (rec) return rec > sent;
  return !sent && String(p.hs_pipeline_stage) === SUPPORT.stageNew;
}
// The store key that marks "the DA already ran for this customer message".
const runKey = (t) => `autorun:${t.id}:${(t.properties || {}).hs_last_message_received_at || (t.properties || {}).createdate}`;
```

**Step 4: PASS. Step 5: Commit** "autoRun: which Support tickets are waiting on us; one run per customer message".

---

### Task 3: Background jobs in the worker pool

Automatic runs must never make an agent wait. Background jobs start only when no foreground job is
waiting, and never take the last free slot.

**Files:** Modify `src/workerPool.js` (`schedule`, `pump`); Test `src/workerPool.test.js`

**Step 1: Failing test** (append)

```js
test("background jobs wait behind foreground ones and leave a slot free", async () => {
  const pool = createPool({ max: 3 });
  const started = [];
  const bg = ["b1", "b2", "b3"].map((n) => job(n, started));
  bg.forEach((j, i) => pool.schedule(false, j.start, null, `bg${i}`, { background: true }));
  await settle();
  assert.deepEqual(started, ["b1", "b2"], "two background runs, the third slot kept for people");
  const fg = job("f1", started);
  pool.schedule(false, fg.start, null, "fg");
  await settle();
  assert.deepEqual(started, ["b1", "b2", "f1"], "a person's run takes the free slot at once");
  bg[0].finish(); await settle();
  assert.deepEqual(started, ["b1", "b2", "f1"], "b3 waits: 2 running would leave no free slot");
  fg.finish(); await settle();
  assert.deepEqual(started, ["b1", "b2", "f1", "b3"]);
});
```

**Step 2: FAIL.**

**Step 3: Implement.** In `schedule`, take a 5th argument `{ background = false } = {}` and store it
on the job (`job.background`). In `pump`, replace the loop with:

```js
  function pump() {
    // People first: a background (automatic) job starts only when no foreground job is waiting,
    // and only while it leaves one slot free (after-hours auto DA, 2026-11-05).
    const fgWaiting = () => queue.some((j) => !j.background);
    for (let i = 0; i < queue.length && active < max; i++) {
      const j = queue[i];
      if (j.isBuild && builds >= 1) continue;
      if (j.background && (fgWaiting() || active >= max - 1)) continue;
      const job = queue.splice(i, 1)[0]; i--;
      // …unchanged from here (active++, finish, shown/send, job.start)…
    }
    refresh();
  }
```

Also export a helper so the scanner can drop queued background jobs at 9 AM:

```js
  // Drop every WAITING background job (shift start). Returns how many were dropped.
  function dropBackground() {
    let n = 0;
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].background) { queue.splice(i, 1)[0].resolve(); n++; }
    if (n) refresh();
    return n;
  }
  // return { schedule, cancel, drain, dropBackground, … }  ← add to the existing return object
```

**Step 4: PASS** (all workerPool tests). **Step 5: Commit** "workerPool: background jobs wait behind people and keep a slot free".

---

### Task 4: HubSpot: search open Support tickets, private file upload, notes with attachments

**Files:** Modify `src/hubspotClient.js` (has others' uncommitted edits: **copy it first**,
`cp src/hubspotClient.js /tmp/hubspotClient.base.js`). Test: `src/hubspotNotes.test.js` (new).

**Step 1: Failing test**

```js
// src/hubspotNotes.test.js
const test = require("node:test");
const assert = require("node:assert");
const { buildNotePayload, privateUploadForm } = require("./hubspotClient");

test("a note carries its screenshots as attachments", () => {
  const p = buildNotePayload({ body: "<p>x</p>", ticketId: "9", attachmentIds: ["11", "12"] });
  assert.equal(p.properties.hs_attachment_ids, "11;12");
  assert.equal(buildNotePayload({ body: "x", ticketId: "9" }).properties.hs_attachment_ids, undefined);
});

test("screenshots upload as PRIVATE files into one folder", async () => {
  const fd = privateUploadForm({ name: "shot.png", bytes: Buffer.from([1, 2, 3]) });
  assert.equal(fd.get("folderPath"), "/Mio DA screenshots");
  assert.deepEqual(JSON.parse(fd.get("options")), { access: "PRIVATE", overwrite: false });
  assert.equal(fd.get("file").name, "shot.png");
});
```

**Step 2: FAIL.**

**Step 3: Implement**

In `buildNotePayload`, accept `attachmentIds` and set
`payload.properties.hs_attachment_ids = attachmentIds.join(";")` when non-empty.

Add (module level, exported):

```js
// A screenshot as a PRIVATE HubSpot file (only signed-in HubSpot users can open it). Customer
// hubs and member views can show personal data, so never PUBLIC (2026-11-05).
function privateUploadForm({ name, bytes }) {
  const fd = new FormData();
  fd.append("file", new Blob([bytes], { type: "image/png" }), name);
  fd.append("folderPath", "/Mio DA screenshots");
  fd.append("options", JSON.stringify({ access: "PRIVATE", overwrite: false }));
  return fd;
}
```

Inside `createHubspotClient`, add and return:

```js
  // Open Mio - Support tickets with the fields autoRun.waitingOnUs needs (≤ 200, newest first).
  async function searchOpenSupport({ pipelineId = "26983269" } = {}) {
    const props = ["subject", "createdate", "hs_pipeline", "hs_pipeline_stage", "hs_is_closed", "hs_last_message_received_at", "hs_last_message_sent_at"];
    const out = [];
    let after;
    do {
      const r = await fetch("https://api.hubapi.com/crm/v3/objects/tickets/search", {
        method: "POST", headers: writeHeaders(),
        body: JSON.stringify({ filterGroups: [{ filters: [{ propertyName: "hs_pipeline", operator: "EQ", value: pipelineId }, { propertyName: "hs_is_closed", operator: "EQ", value: "false" }] }], properties: props, limit: 100, after, sorts: [{ propertyName: "createdate", direction: "DESCENDING" }] }),
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error(`HubSpot ${r.status} searching open tickets`);
      const j = await r.json();
      out.push(...(j.results || []));
      after = j.paging && j.paging.next && j.paging.next.after;
    } while (after && out.length < 200);
    return out;
  }
  async function uploadPrivateFile({ path: p, name }) {
    const bytes = require("fs").readFileSync(p);
    const r = await fetch("https://api.hubapi.com/files/v3/files", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: privateUploadForm({ name: name || require("path").basename(p), bytes }), signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`HubSpot file upload ${r.status}`);
    return String((await r.json()).id);
  }
```

`createNote` already posts `buildNotePayload(opts)`, so `attachmentIds` passes straight through.

**Step 4: PASS.** **Step 5: Commit only our hunks** (see Ground rules), plus the new test:
"hubspotClient: open Support tickets, private screenshot upload, notes with attachments".

---

### Task 5: The note body (pure)

**Files:** Create `src/ticketNote.js`; Test `src/ticketNote.test.js`

**Step 1: Failing test**

```js
// src/ticketNote.test.js
const test = require("node:test");
const assert = require("node:assert");
const { buildBody, mdToHtml, MAX } = require("./ticketNote");

const draft = "*Summary:* She signed up by mistake. Cancel the $0 trial.\n\n*What we found:*\n• Trial is `in_trial`\n• Nova: https://app.membership.io/nova/resources/users/1\n\n*Suggested reply:*\nHi Bracha,\n\nThanks for flagging this.";

test("heading, caution first, sections, reply marked for review, Slack link", () => {
  const html = buildBody({ draft, trigger: "after the customer's reply on Nov 5, 9:41 PM ET", by: null, caution: "🟠 High value, check before replying: $10.5k spent", review: "Codex: agrees (91)", slackUrl: "https://northresults.slack.com/archives/C1/p123", shots: 2 });
  assert.match(html, /^<p><b>Mio DA · after the customer's reply on Nov 5, 9:41 PM ET · automatic \(after hours\)<\/b><\/p>/);
  assert.ok(html.indexOf("High value") < html.indexOf("Summary"), "caution line comes first");
  assert.match(html, /<b>Suggested reply \(review before sending\):<\/b>/);
  assert.match(html, /<a href="https:\/\/app\.membership\.io\/nova\/resources\/users\/1">/);
  assert.match(html, /Second opinion: Codex: agrees \(91\)/);
  assert.match(html, /2 screenshots attached/);
  assert.match(html, /<a href="https:\/\/northresults\.slack\.com\/archives\/C1\/p123">Slack thread<\/a>/);
});

test("a manual run says who ran it; a timed-out run says so and has no reply section", () => {
  assert.match(buildBody({ draft, trigger: "new ticket", by: "erika" }), /Mio DA · new ticket · run by erika/);
  const t = buildBody({ draft: "*Root cause:* not yet confirmed", trigger: "new ticket", timedOut: true });
  assert.match(t, /Timed out: partial findings/);
  assert.doesNotMatch(t, /Suggested reply \(review/);
});

test("HTML is escaped; long answers are cut with a pointer to Slack", () => {
  assert.equal(mdToHtml("a <b>&"), "<p>a &lt;b&gt;&amp;</p>");
  const long = buildBody({ draft: "x".repeat(MAX * 2), trigger: "new ticket", slackUrl: "https://s/p1" });
  assert.ok(long.length <= MAX);
  assert.match(long, /full answer in the <a href="https:\/\/s\/p1">Slack thread<\/a>/);
});
```

**Step 2: FAIL.**

**Step 3: Implement**

```js
// src/ticketNote.js
// ticketNote — the DA's finished ticket draft as a HubSpot note (after-hours auto DA, 2026-11-05):
// heading, the value/caution line first, the draft, the second-opinion verdict, a link to the Slack
// thread, and the screenshots as PRIVATE attachments.
const MAX = 60000; // HubSpot's note body limit is 65,536; leave room for the tail.
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Slack-flavoured markdown → simple HTML for a HubSpot note (bold, code, links, bullets, paragraphs).
function mdToHtml(md) {
  const inline = (s) => esc(s)
    .replace(/&lt;(https?:\/\/[^|&]+)\|([^&]+)&gt;/g, '<a href="$1">$2</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2">$2</a>')
    .replace(/\*\*([^*]+)\*\*|\*([^*\n]+)\*/g, (_, a, b) => `<b>${a || b}</b>`)
    .replace(/`([^`]+)`/g, "<code>$1</code>");
  return String(md).trim().split(/\n{2,}/).map((para) => {
    const lines = para.split("\n");
    if (lines.every((l) => /^\s*([•\-*]|\d+[.)])\s+/.test(l))) {
      const tag = /^\s*\d/.test(lines[0]) ? "ol" : "ul";
      return `<${tag}>${lines.map((l) => `<li>${inline(l.replace(/^\s*([•\-*]|\d+[.)])\s+/, ""))}</li>`).join("")}</${tag}>`;
    }
    return `<p>${lines.map(inline).join("<br>")}</p>`;
  }).join("");
}

function buildBody({ draft, trigger, by = null, caution = "", review = "", slackUrl = "", shots = 0, timedOut = false }) {
  const who = by ? `run by ${by}` : "automatic (after hours)";
  const head = `<p><b>Mio DA · ${esc(trigger)} · ${esc(who)}</b></p>`;
  const warn = caution ? `<p>${esc(caution)}</p>` : "";
  const banner = timedOut ? "<p><b>Timed out: partial findings below. Use Run DA to finish.</b></p>" : "";
  let md = String(draft || "");
  if (timedOut) md = md.replace(/\n?[*_]{0,2}\s*Suggested reply[\s\S]*$/i, "");
  else md = md.replace(/[*_]{0,2}\s*Suggested reply\s*[*_]{0,2}\s*:?\s*[*_]{0,2}/i, "**Suggested reply (review before sending):** ");
  const tail = [
    review ? `<p>Second opinion: ${esc(review)}</p>` : "",
    shots ? `<p>${shots} screenshot${shots > 1 ? "s" : ""} attached.</p>` : "",
    slackUrl ? `<p>Discussion: <a href="${esc(slackUrl)}">Slack thread</a></p>` : "",
  ].join("");
  let body = mdToHtml(md);
  const room = MAX - head.length - warn.length - banner.length - tail.length - 200;
  if (body.length > room) body = `${body.slice(0, room)}…</p><p>(cut here: full answer in the ${slackUrl ? `<a href="${esc(slackUrl)}">Slack thread</a>` : "Slack thread"})</p>`;
  return `${head}${warn}${banner}${body}${tail}`.slice(0, MAX);
}

module.exports = { buildBody, mdToHtml, MAX };
```

**Step 4: PASS** (adjust the `mdToHtml` escape test if needed: bullets and bold are the cases that
matter). **Step 5: Commit** "ticketNote: the DA draft as a HubSpot note body".

---

### Task 6: Writing the note (uploads, failure handling, dry run)

**Files:** Modify `src/ticketNote.js`; Test `src/ticketNote.test.js`

**Step 1: Failing test**

```js
const { write } = require("./ticketNote");
const fakeHs = (over = {}) => ({ uploads: [], notes: [], async uploadPrivateFile(f) { this.uploads.push(f.path); return `f${this.uploads.length}`; }, async createNote(n) { this.notes.push(n); return { id: "N1" }; }, ...over });

test("uploads screenshots privately, then one note with them attached", async () => {
  const hs = fakeHs();
  const r = await write({ hubspot: hs, ticket: { id: "9", senderEmail: "" }, draft: "*Summary:* x", trigger: "new ticket", images: [{ path: "/tmp/a.png" }, { path: "/tmp/b.png" }], env: {} });
  assert.deepEqual(hs.uploads, ["/tmp/a.png", "/tmp/b.png"]);
  assert.deepEqual(hs.notes[0].attachmentIds, ["f1", "f2"]);
  assert.equal(hs.notes[0].ticketId, "9");
  assert.deepEqual(r, { ok: true, noteId: "N1", attached: 2, failedUploads: 0 });
});

test("a failed upload still writes the note and says so; a failed note is reported, not thrown", async () => {
  const hs = fakeHs({ async uploadPrivateFile() { throw new Error("HubSpot file upload 403"); } });
  const r = await write({ hubspot: hs, ticket: { id: "9" }, draft: "x", trigger: "new ticket", images: [{ path: "/tmp/a.png" }], env: {} });
  assert.equal(r.ok, true);
  assert.match(hs.notes[0].body, /screenshots in the Slack thread/);
  const bad = await write({ hubspot: fakeHs({ async createNote() { throw new Error("HubSpot 500"); } }), ticket: { id: "9" }, draft: "x", trigger: "new ticket", env: {} });
  assert.deepEqual(bad, { ok: false, error: "HubSpot 500" });
});

test("AUTO_DA=dry and DA_TICKET_NOTES=0 write nothing", async () => {
  const hs = fakeHs();
  assert.equal((await write({ hubspot: hs, ticket: { id: "9" }, draft: "x", trigger: "new ticket", env: { AUTO_DA: "dry" } })).dry, true);
  assert.equal((await write({ hubspot: hs, ticket: { id: "9" }, draft: "x", trigger: "new ticket", env: { DA_TICKET_NOTES: "0" } })).skipped, true);
  assert.equal(hs.notes.length + hs.uploads.length, 0);
});
```

**Step 2: FAIL.**

**Step 3: Implement** (append to `src/ticketNote.js`, export `write`)

```js
// Write one note for one run. Never throws: → { ok, noteId, attached, failedUploads } | { ok:false, error }
// | { dry:true, body } | { skipped:true }.
async function write({ hubspot, ticket, contactId = null, draft, trigger, by = null, caution = "", review = "", slackUrl = "", images = [], timedOut = false, env = process.env, log = () => {} }) {
  if (env.DA_TICKET_NOTES === "0") return { skipped: true };
  if (String(env.AUTO_DA || "").toLowerCase() === "dry") {
    const body = buildBody({ draft, trigger, by, caution, review, slackUrl, shots: images.length, timedOut });
    log(`[dry] note for ticket ${ticket.id} (${body.length} chars, ${images.length} screenshots)`);
    return { dry: true, body };
  }
  const ids = [];
  let failed = 0;
  for (const img of images.slice(0, 10)) {
    try { ids.push(await hubspot.uploadPrivateFile({ path: img.path, name: `ticket-${ticket.id}-${ids.length + 1}.png` })); }
    catch (e) { failed++; log(`note screenshot upload failed: ${e.message}`); }
  }
  let body = buildBody({ draft, trigger, by, caution, review, slackUrl, shots: ids.length, timedOut });
  if (failed) body += `<p>${failed} screenshot${failed > 1 ? "s" : ""} couldn't be attached: screenshots in the Slack thread.</p>`;
  try {
    const r = await hubspot.createNote({ body, ticketId: ticket.id, contactId, attachmentIds: ids });
    return { ok: true, noteId: r.id, attached: ids.length, failedUploads: failed };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  }
}
```

**Step 4: PASS. Step 5: Commit** "ticketNote: write the note with private screenshot uploads; never throws; dry run".

---

### Task 7: Slack thread permalink

**Files:** Modify `src/slackClient.js`; Test: `src/slackClient.test.js` if one exists, otherwise
cover it in Task 8's dry-run check.

**Step 3: Implement** (inside the returned client object)

```js
    // A link to a thread, for the HubSpot note. chat.getPermalink needs no extra scope.
    async permalink(ts) {
      if (dryRun || !ts) return "";
      const r = await web.chat.getPermalink({ channel: resolvedChannel || channel, message_ts: ts }).catch(() => null);
      return (r && r.permalink) || "";
    },
```

Note: `resolvedChannel` is only set after the client has posted once. Every draft run posts its
status message first, so it is set by the time the note is written. **Commit** "slackClient: permalink(ts)".

---

### Task 8: The draft run writes the note

**Files:** Modify `src/draft.js` (has others' uncommitted edits: copy it first,
`cp src/draft.js /tmp/draft.base.js`).

**Step 1:** In `runDraftAndPost`, keep each screenshot file until the note is written. In the three
capture loops (previews, click-throughs, impersonated views) **remove** the
`require("fs").unlinkSync(out);` lines and push `{ path: out }` onto a new `const noteImages = [];`
declared next to `let n = 0;`. Also add the DA's own screenshots: `noteImages.push(...taken.map((s) => ({ path: s.path })))`
(`shots.collect` returns `{ path, … }`; check `src/shots.js` `collect` and use its path field).

**Step 2:** After the screenshot block (still inside the `try`, before the `catch`), add:

```js
    // The HubSpot note (after-hours auto DA, 2026-11-05): the same answer, findings and screenshots.
    const note = await require("./ticketNote").write({
      hubspot: require("./hubspotClient").createHubspotClient({}),
      ticket, draft, timedOut: !!timedOut,
      trigger: process.env.MIODA_AUTO_TRIGGER || "Run DA",
      by: process.env.MIODA_AUTO_RUN === "1" ? null : (process.env.MIODA_RUN_BY || "an agent"),
      caution: ticket._valueLine || "",
      review: reviewed && reviewed.summary ? reviewed.summary : "",
      slackUrl: await slack.permalink(thread_ts),
      images: noteImages, log,
    });
    if (note.ok === false) await slack.post({ thread_ts, text: `⚠️ Couldn't write the HubSpot note: ${note.error}` }).catch(() => {});
    else if (note.ok) log(`ticket note ${note.noteId} written for ${ticket.id} (${note.attached} screenshots)`);
    for (const img of noteImages) { try { require("fs").unlinkSync(img.path); } catch {} }
    return { status: timedOut ? "timeout" : "ok", noteId: note.noteId || null, noteError: note.error || null };
```

In the `catch`, return `{ status: "failed", error: e.message }`. (`reviewed.summary`: use whatever
one-line summary `runReviewLoop` returns. Read `src/reviewLoop.js` for the field name, and pass `""`
when the run wasn't reviewed.)

**Step 3: Value line for the note.** In `src/draftWorker.js`, before `runDraftAndPost`, add:

```js
  try {
    const cv = require("./clientValue");
    const email = (ticket.senderEmail || "").trim();
    if (email) ticket._valueLine = String(cv.cardLine(await cv.assess(email, { ticket })) || "").replace(/\*/g, "").replace(/<([^|>]+)\|([^>]+)>/g, "$2");
  } catch (e) { log(`value line failed: ${e.message}`); }
```

**Step 4: Test.** Full suite (`npm test`). Then a dry run on one ticket, with nothing written to
HubSpot: `cd ~/mio-da-server && AUTO_DA=dry MIOVA_DRAFT=1 /usr/local/bin/node src/draftWorker.js <ticketId>`.
This **does** post the usual draft in that ticket's Slack thread, so use a ticket Brandon names or a
spam/test ticket. Expect `[dry] note for ticket … (N chars, K screenshots)` in the output.

**Step 5: Commit our hunks only** (`src/draft.js` by patch, `src/draftWorker.js` whole):
"draft: write the run's answer and screenshots to a HubSpot note".

---

### Task 9: Automatic runs: recheck and outcome log in the worker

**Files:** Modify `src/draftWorker.js`; Modify `src/autoRun.js`; Test `src/autoRun.test.js`

**Step 1: Failing test** (the day log and the summary text are pure)

```js
const { logOutcome, summaryText } = require("./autoRun");
const memStore = () => { const m = new Map(); return { getMeta: (k) => m.get(k), setMeta: (k, v) => m.set(k, v) }; };

test("outcomes go in the day log; the 9 AM summary lists them", () => {
  const s = memStore();
  logOutcome(s, { day: "2026-11-05", ticketId: "1", subject: "Login", status: "ok", caution: true, url: "https://hs/1" });
  logOutcome(s, { day: "2026-11-05", ticketId: "2", subject: "Upload", status: "skipped", reason: "an agent answered" });
  logOutcome(s, { day: "2026-11-05", ticketId: "3", subject: "Billing", status: "failed", reason: "HubSpot 500", url: "https://hs/3" });
  const text = summaryText([...JSON.parse(s.getMeta("autorun:log:2026-11-05"))], { label: "Overnight" });
  assert.match(text, /^\*Overnight:\* 1 ticket run, 1 ⚠️ caution, 1 failed, 1 skipped \(an agent answered\)/);
  assert.match(text, /<https:\/\/hs\/1\|Login>/);
  assert.match(text, /failed: <https:\/\/hs\/3\|Billing> \(HubSpot 500\)/);
  assert.equal(summaryText([], { label: "Overnight" }), "*Overnight:* no automatic DA runs.");
});
```

**Step 2: FAIL. Step 3: Implement** (in `src/autoRun.js`)

```js
// The day log (meta autorun:log:<YYYY-MM-DD, Eastern>) the 9 AM summary reads.
const etDay = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d);
function logOutcome(store, entry) {
  const key = `autorun:log:${entry.day || etDay()}`;
  let list = [];
  try { list = JSON.parse(store.getMeta(key) || "[]"); } catch {}
  list.push({ at: new Date().toISOString(), ...entry });
  store.setMeta(key, JSON.stringify(list.slice(-300)));
}
function summaryText(entries, { label = "Overnight" } = {}) {
  if (!entries.length) return `*${label}:* no automatic DA runs.`;
  const ok = entries.filter((e) => e.status === "ok" || e.status === "timeout");
  const failed = entries.filter((e) => e.status === "failed");
  const skipped = entries.filter((e) => e.status === "skipped");
  const caution = ok.filter((e) => e.caution);
  const reasons = [...new Set(skipped.map((e) => e.reason))].join(", ");
  const link = (e) => `<${e.url}|${String(e.subject || e.ticketId).replace(/[<>|]/g, "").slice(0, 60)}>`;
  const L = [`*${label}:* ${ok.length} ticket${ok.length === 1 ? "" : "s"} run, ${caution.length} ⚠️ caution, ${failed.length} failed, ${skipped.length} skipped${reasons ? ` (${reasons})` : ""}`];
  if (caution.length) L.push(`⚠️ ${caution.map(link).join(" · ")}`);
  if (ok.length) L.push(`Notes written: ${ok.filter((e) => !e.caution).map(link).join(" · ") || "(all listed above)"}`);
  if (failed.length) L.push(`failed: ${failed.map((e) => `${link(e)} (${e.reason || "?"})`).join(" · ")}`);
  return L.join("\n").slice(0, 3900);
}
```

Export `logOutcome, summaryText, etDay`.

**Step 4:** In `src/draftWorker.js`, for automatic runs (`process.env.MIODA_AUTO_RUN === "1"`),
recheck right after `fetchTicket`, before any Slack post:

```js
  if (process.env.MIODA_AUTO_RUN === "1") {
    const ar = require("./autoRun");
    const fresh = (await hubspot.searchOpenSupport().catch(() => [])).find((t) => String(t.id) === String(ticketId));
    const why = !ar.isOn() ? "the shift started" : !fresh ? "closed or moved" : !ar.waitingOnUs(fresh) ? "an agent answered" : null;
    if (why) {
      ar.logOutcome(store, { ticketId, subject: ticket.subject, status: "skipped", reason: why, url: ticket.url });
      log(`auto run skipped for ${ticketId}: ${why}`); store.close(); process.exit(0);
    }
  }
```

After the thank-you check (Task 10 queues only non-thank-you messages, so none here). At the end,
replace `await runDraftAndPost(...)` with:

```js
  const outcome = await runDraftAndPost({ ticket, slack, store, thread_ts, log, extraContext: context, statusTs });
  if (process.env.MIODA_AUTO_RUN === "1") require("./autoRun").logOutcome(store, {
    ticketId, subject: ticket.subject, url: ticket.url,
    status: outcome && outcome.status === "failed" ? "failed" : outcome && outcome.status === "timeout" ? "timeout" : "ok",
    reason: (outcome && (outcome.error || outcome.noteError)) || undefined,
    caution: /^(🔴|🟠|⚠️)/.test(ticket._valueLine || ""),
  });
```

**Step 5:** Full suite. **Commit** "autoRun: day log + summary text; automatic runs recheck before starting".

---

### Task 10: The scanner (`tick`)

**Files:** Modify `src/autoRun.js`; Test `src/autoRun.test.js`

**Step 1: Failing test**

```js
const { tick } = require("./autoRun");
const ticket = (id, p) => ({ id, properties: { hs_pipeline: "26983269", hs_pipeline_stage: "61795077", hs_is_closed: "false", createdate: "2026-11-05T22:00:00Z", subject: `t${id}`, ...p } });

test("off shift: queue each waiting ticket once, skip thank-yous, respect the cap; on shift: drop queued runs", async () => {
  const store = memStore(); const queued = []; const dropped = [];
  const deps = {
    store, env: {}, now: new Date("2026-11-06T03:00:00Z"), log: () => {},
    hubspot: { searchOpenSupport: async () => [
      ticket("1", { hs_last_message_received_at: "2026-11-06T02:00:00Z" }),
      ticket("2", { hs_last_message_received_at: "2026-11-06T01:00:00Z", hs_last_message_sent_at: "2026-11-06T01:30:00Z" }), // answered
      ticket("3", { hs_last_message_received_at: "2026-11-06T02:30:00Z" }),
    ], getTicketEmails: async (id) => [{ direction: "INCOMING_EMAIL", text: id === "3" ? "Thanks so much, all sorted!" : "Still can't log in" }] },
    enqueue: (t, trigger) => queued.push([t.id, trigger]),
    dropQueued: () => dropped.push(1),
  };
  await tick(deps);
  assert.deepEqual(queued.map((q) => q[0]), ["1"]);
  assert.match(queued[0][1], /^after the customer's message on/);
  await tick(deps);
  assert.equal(queued.length, 1, "never twice for the same customer message");
  await tick({ ...deps, now: new Date("2026-11-06T15:00:00Z") }); // Fri 10 AM
  assert.equal(dropped.length, 1);
  const capped = memStore();
  await tick({ ...deps, store: capped, env: { AUTO_DA_MAX_PER_DAY: "0" } });
  assert.equal(queued.length, 1, "cap 0 queues nothing");
});

test("dry mode logs what it would run and queues nothing", async () => {
  const queued = [], logs = [];
  await tick({ store: memStore(), env: { AUTO_DA: "dry" }, now: new Date("2026-11-07T17:00:00Z"), log: (m) => logs.push(m),
    hubspot: { searchOpenSupport: async () => [ticket("1", { hs_last_message_received_at: "2026-11-07T16:00:00Z" })], getTicketEmails: async () => [{ direction: "INCOMING_EMAIL", text: "help" }] },
    enqueue: () => queued.push(1), dropQueued: () => {} });
  assert.equal(queued.length, 0);
  assert.ok(logs.some((l) => /\[dry\] would run ticket 1/.test(l)));
});
```

**Step 2: FAIL. Step 3: Implement**

```js
const ET_WHEN = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
// One pass (every poll tick). deps: { hubspot, store, enqueue(ticket, trigger), dropQueued(), now, env, log }.
async function tick({ hubspot, store, enqueue, dropQueued, now = new Date(), env = process.env, log = () => {} }) {
  const m = mode(env);
  if (!isOn(now, env)) {
    if (m !== "off" && store.getMeta("autorun:was_on") === "1") {
      const n = dropQueued();
      log(`auto DA off (shift started): dropped ${n || 0} queued automatic run(s)`);
    }
    store.setMeta("autorun:was_on", "0");
    return;
  }
  store.setMeta("autorun:was_on", "1");
  const cap = Number(env.AUTO_DA_MAX_PER_DAY == null ? 40 : env.AUTO_DA_MAX_PER_DAY);
  const countKey = `autorun:count:${etDay(now)}`;
  let count = Number(store.getMeta(countKey) || 0);
  const open = await hubspot.searchOpenSupport();
  const { isThankYouOnly } = require("./thankYou");
  for (const t of open.filter(waitingOnUs).reverse()) { // oldest first
    const key = runKey(t);
    if (store.getMeta(key)) continue;
    const emails = await hubspot.getTicketEmails(t.id, 1).catch(() => []);
    const last = emails[emails.length - 1];
    if (last && /INCOMING/i.test(last.direction) && isThankYouOnly(last.text).match) { store.setMeta(key, "thanks"); continue; }
    const rec = t.properties.hs_last_message_received_at;
    const trigger = rec && rec !== t.properties.createdate && Date.parse(rec) - Date.parse(t.properties.createdate) > 60000
      ? `after the customer's message on ${ET_WHEN.format(new Date(rec))} ET` : "new ticket";
    if (m === "dry") { log(`[dry] would run ticket ${t.id} (${trigger}): ${String(t.properties.subject || "").slice(0, 60)}`); continue; }
    if (count >= cap) { log(`auto DA daily cap (${cap}) reached: ticket ${t.id} not auto-run`); store.setMeta(key, "cap"); logOutcome(store, { ticketId: t.id, subject: t.properties.subject, status: "skipped", reason: "the daily cap" }); continue; }
    store.setMeta(key, "queued");
    store.setMeta(countKey, String(++count));
    enqueue(t, trigger);
    log(`auto DA queued ticket ${t.id} (${trigger})`);
  }
}
```

Export `tick`. (`getTicketEmails(id, limit)` exists in `hubspotClient.js` and returns the thread
oldest first.)

**Step 4: PASS. Step 5: Commit** "autoRun: the scanner: queue waiting Support tickets off shift, once per message, capped; drop queued runs at 9".

---

### Task 11: Wire it into the server

**Files:** Modify `src/index.js` (no uncommitted edits from others at planning time; check
`git status` again first).

**Step 1: `enqueueDraft` takes options.** Change the signature to
`function enqueueDraft({ ticket, store, log, extraContext, statusTs, auto = null, by = null })` and:
- pass `{ ...process.env, ...runEnv(run), ...(auto ? { MIODA_AUTO_RUN: "1", MIODA_AUTO_TRIGGER: auto.trigger } : {}), ...(by ? { MIODA_RUN_BY: by } : {}) }` as the child env;
- call the pool with the background flag: `workerPool.schedule(false, start, note, run.id, { background: !!auto })`
  (call `workerPool.schedule` directly here: the `scheduleWorker` wrapper drops the 4th and 5th arguments).
- Automatic runs need the ticket card's thread. If `store.get("ticket", id)` is empty (a ticket from
  before the poller saw it), log and skip.

**Step 2: The Run DA button says who ran it.** In the `run_va` handler, where it calls
`enqueueDraft(...)`, add `by: (body.user && (body.user.name || body.user.username)) || null`.

**Step 3: The tick.** In the poll loop, right after `pollTicketsOnce(...)` (around line 2662):

```js
      // After-hours auto DA (src/autoRun.js): off shift, queue waiting Support tickets once each.
      if (process.env.AUTO_DA !== "off") {
        try {
          await require("./autoRun").tick({
            hubspot, store, log,
            enqueue: (t, trigger) => enqueueDraft({ ticket: { id: String(t.id) }, store, log, auto: { trigger } }),
            dropQueued: () => workerPool.dropBackground(),
          });
        } catch (e) { log("auto DA tick error:", e.message); }
      }
```

**Step 4: The 9 AM summary.** In the same loop, after the tick:

```js
      // 9 AM summary on weekdays (once a day): what ran since the last summary.
      try {
        const ar = require("./autoRun");
        const now = new Date(), day = ar.etDay(now);
        const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(now).map((x) => [x.type, x.value]));
        if (!["Sat", "Sun"].includes(parts.weekday) && Number(parts.hour) >= 9 && store.getMeta("autorun:summary_day") !== day && ar.mode() !== "off") {
          const since = store.getMeta("autorun:summary_day") || ar.etDay(new Date(Date.now() - 864e5));
          const entries = [];
          for (let d = new Date(`${since}T12:00:00Z`); ar.etDay(d) <= day; d = new Date(d.getTime() + 864e5)) {
            try { entries.push(...JSON.parse(store.getMeta(`autorun:log:${ar.etDay(d)}`) || "[]").filter((e) => Date.parse(e.at) > Date.parse(store.getMeta("autorun:summary_at") || 0))); } catch {}
          }
          await ticketSlack.post({ text: ar.summaryText(entries, { label: parts.weekday === "Mon" ? "Over the weekend" : "Overnight" }) });
          store.setMeta("autorun:summary_day", day);
          store.setMeta("autorun:summary_at", now.toISOString());
        }
      } catch (e) { log("auto DA summary error:", e.message); }
```

Post the summary in the ticket channel (`ticketSlack`) unless Brandon names another channel.

**Step 5:** Full suite, then **commit** `src/index.js` "index: after-hours auto DA tick, background queue, Run DA notes, 9 AM summary".

---

### Task 12: Roll out

1. `.env`: append `AUTO_DA=dry`. Restart the server when idle (command in Ground rules).
2. Leave it in dry mode for one off-shift period, then read the log:
   `grep -a '\[dry\] would run' data/server.log | tail -40`. Check the candidates against HubSpot: each
   should be an open Support ticket whose latest message is the customer's.
3. **Ask Brandon for one ticket.** Set `AUTO_DA=on` only long enough to run that one ticket by hand:
   `MIODA_AUTO_RUN=1 MIODA_AUTO_TRIGGER="new ticket" /usr/local/bin/node src/draftWorker.js <id>`.
   Open the ticket in HubSpot: the note's heading, caution line, sections, private screenshots and
   Slack link. Show Brandon before going further.
4. Set `AUTO_DA=schedule`. The next morning, check the 9 AM summary against `data/server.log`
   (`auto DA queued`, `ticket note … written`).
5. Update the DA notes (`capabilities.md`: one paragraph, "after-hours auto DA") and memory. Commit
   the `.env`-free changes. `.env` is not in git.

---

## Done when

- Off shift, every waiting Mio - Support ticket gets one run per customer message: the full answer in
  its Slack thread and a HubSpot note with private screenshots.
- On shift, nothing runs automatically. Run DA by hand still writes a note, marked with who ran it.
- The 9 AM summary lists what ran, caution, failures and skips.
- `npm test` passes, with the new tests in `autoRun.test.js`, `ticketNote.test.js`,
  `hubspotNotes.test.js` and `workerPool.test.js`.

# V3 Digital Assistant Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** A separate Slack bot, "V3 Digital Assistant", that answers Mio V3 (member.dev) questions in a thread when @mentioned, using a V3-only knowledge pack refreshed every night. Phase 1 is live by **Tue 27 Oct**.

**Architecture:** It's a fourth Slack `App` inside `mio-da-server`, wired exactly like the Success Bot block in `src/index.js`. It has its own worker pool (`V3_CONCURRENCY`, default 1) and a worker process (`src/v3Worker.js`). That worker runs `claude -p` through the existing `runMioVaRaw` with:

- `cwd = v3desk/`
- read-only tools (`--tools Read,Grep,Glob`)
- an env allowlist that drops every V2 credential
- no Gemini/Ollama fallback

A nightly job (`src/v3Refresh.js`) rebuilds `v3desk/generated/` from three sources: the docs.member.dev mirror, an admin map built from the **production** admin source, and recent release notes.

**Tech stack:** Node (CommonJS; Node 24 on the Mac, Node 20 on the Air), `@slack/bolt` Socket Mode, `node:test` + `node:assert`, the Claude Code CLI 2.1.272 (`--tools` flag), and the GitHub REST API (the DA's `GITHUB_TOKEN`, bb-mio, which has read access on Searchie-Inc).

**Design:** `docs/plans/2026-10-23-v3-assistant-design.md` (read it first).

---

## Ground rules for every task

- **Repo:** `~/Documents/Projects/air/mio-da-server` (Mac clone of `bb-mio/mio-da-server`). The Air's copy (`ssh mio-air`, `~/mio-da-server`) is canonical and deploys from `origin/main`. Work in the worktree from Task 0. Never edit files on the Air by hand.
- **Tests:** every test is offline (no network, no Slack, no claude). Run one file with `node --test src/<file>.test.js`, and the whole suite with `npm test`.
- **Style:** match the surrounding code: CommonJS, a header comment on each new file (what it is, why, design link), and terse inline comments only where the reason isn't obvious. No new dependencies; Node 20 has global `fetch` and `AbortSignal.timeout`.
- **Never** print, log or commit a token. `.gitignore` already ignores any path containing `token`, `cookie` or `credential`, so don't name files with those words.
- **Commit** after each task, with a message trailer of `Co-Authored-By: claude-flow <ruv@ruv.net>`.

---

### Task 0: Worktree and baseline

**Step 1: Create the worktree.**

```bash
cd ~/Documents/Projects/air/mio-da-server
git pull --ff-only origin main
git worktree add .worktrees/v3-assistant -b v3-assistant
cd .worktrees/v3-assistant
ln -s ../../node_modules node_modules
echo "node_modules" >> "$(git rev-parse --git-common-dir)/info/exclude"
# The design + this plan were written untracked in the main checkout. MOVE them into the
# branch, because untracked copies left behind would block the merge in Task 14.
mv ../../docs/plans/2026-10-23-v3-assistant-design.md ../../docs/plans/2026-10-23-v3-assistant.md docs/plans/
git add docs/plans/2026-10-23-v3-assistant-design.md docs/plans/2026-10-23-v3-assistant.md
git commit -m "V3 Digital Assistant: design + implementation plan

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

**Step 2: Record the baseline.**

Run: `npm test 2>&1 | tail -8`

Write down the `# pass` / `# fail` counts. Some tests may fail on the Mac for Air-only reasons. Any later task must not add failures beyond this baseline.

---

### Task 1: Runner: env allowlist and "no Gemini/Ollama" switch

**Files:**
- Modify: `src/mioVaRunner.js`: the env IIFE inside `spawnMioVaOnce` (about lines 527-551), the `spawnMioVaOnce` signature (line 511), the Gemini/Ollama condition in `runMioVaRaw` (line 697), and `module.exports` (last line)
- Test: `src/mioVaRunner.env.test.js`

**Step 1: Write the failing test.**

```js
// src/mioVaRunner.env.test.js
const test = require("node:test");
const assert = require("node:assert");
const { filterEnv, buildSpawnEnv, wantsLlmFallback } = require("./mioVaRunner");

test("filterEnv: no allowlist returns the env untouched", () => {
  const e = { A: "1", MIO_BEARER_TOKEN: "x" };
  assert.strictEqual(filterEnv(e, undefined), e);
});

test("filterEnv: keeps exact names and * prefixes, drops the rest", () => {
  const out = filterEnv({ PATH: "/bin", LC_ALL: "C", LC_CTYPE: "UTF-8", MIO_BEARER_TOKEN: "x", HUBSPOT_TOKEN: "y" }, ["PATH", "LC_*"]);
  assert.deepStrictEqual(out, { PATH: "/bin", LC_ALL: "C", LC_CTYPE: "UTF-8" });
});

test("buildSpawnEnv without envAllow keeps every credential (the DA path is unchanged)", () => {
  const e = buildSpawnEnv({ thinkTokens: 1000, base: { PATH: "/bin", MIO_BEARER_TOKEN: "x", HUBSPOT_TOKEN: "y" } });
  assert.equal(e.MIO_BEARER_TOKEN, "x");
  assert.equal(e.HUBSPOT_TOKEN, "y");
  assert.equal(e.MAX_THINKING_TOKENS, "1000");
  assert.match(e.PATH, /da-shims/);
  assert.ok(e.HTTPS_PROXY, "egress proxy still applied");
});

test("buildSpawnEnv with an allowlist drops V2 credentials, keeps CLI + egress vars", () => {
  const e = buildSpawnEnv({
    thinkTokens: 1000,
    base: { PATH: "/bin", MIO_BEARER_TOKEN: "x", HUBSPOT_TOKEN: "y" },
    envAllow: ["PATH", "HOME", "MAX_THINKING_TOKENS", "HTTPS_PROXY", "NODE_OPTIONS"],
  });
  assert.equal(e.MIO_BEARER_TOKEN, undefined);
  assert.equal(e.HUBSPOT_TOKEN, undefined);
  assert.ok(e.PATH && e.HOME && e.HTTPS_PROXY && e.NODE_OPTIONS);
  assert.equal(e.MAX_THINKING_TOKENS, "1000");
});

test("wantsLlmFallback: llmFallback:false skips Gemini/Ollama; default keeps it", () => {
  const outage = Object.assign(new Error("limit"), { usageLimit: true });
  assert.equal(wantsLlmFallback({}, outage), true);
  assert.equal(wantsLlmFallback({ llmFallback: false }, outage), false);
  assert.equal(wantsLlmFallback({ noFallback: true }, outage), false);
  assert.equal(wantsLlmFallback({}, new Error("some unrelated bug")), false);
});
```

**Step 2: Run it and watch it fail.**

Run: `node --test src/mioVaRunner.env.test.js`
Expected: FAIL. `filterEnv is not a function`.

**Step 3: Implement.**

In `src/mioVaRunner.js`, add these just above `function spawnMioVaOnce`:

```js
// Env allowlist for a scoped spawn (the V3 assistant). Entries are exact names or a
// prefix ending in "*". It runs LAST, after auth + egress set their vars, so an
// allowlist must name those too. No allowlist = the full env (the DA path).
function filterEnv(env, allow) {
  if (!Array.isArray(allow)) return env;
  const exact = new Set(allow.filter((a) => !a.endsWith("*")));
  const prefixes = allow.filter((a) => a.endsWith("*")).map((a) => a.slice(0, -1));
  const out = {};
  for (const [k, v] of Object.entries(env)) if (exact.has(k) || prefixes.some((p) => k.startsWith(p))) out[k] = v;
  return out;
}

// The spawn's env (moved out of spawnMioVaOnce, 2026-10-23, so it can be tested and scoped).
function buildSpawnEnv({ thinkTokens = MAX_THINKING, configDir, devOnly = false, zapMode = "off", envAllow, base = process.env } = {}) {
```

Move the body of the existing env IIFE (from `const e = { ...process.env, ...` through `return e;`) into `buildSpawnEnv`, with exactly two changes:

1. The first line becomes `const e = { ...base, MAX_THINKING_TOKENS: String(thinkTokens), ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) };`
2. `zap.mode` becomes `zapMode`, and the last line becomes `return filterEnv(e, envAllow);`.

Close the function with `}`.

In `spawnMioVaOnce`, add `envAllow` to the destructured options. Replace the whole `env: (() => { … })(),` with:

```js
      cwd: cwd || MIOVA_DIR, shell: true, env: buildSpawnEnv({ thinkTokens, configDir, devOnly, zapMode: zap.mode, envAllow }),
```

Just above `async function runMioVaRaw`, add:

```js
// The Gemini/Ollama chain. llmFallback:false (the V3 assistant) skips it: Gemini runs in
// mio-va/ and would answer from V2 knowledge, Ollama from none. "Try again" is better.
function wantsLlmFallback(opts, err) {
  return opts.noFallback !== true && opts.llmFallback !== false && fallback.isApiOutage(err);
}
```

In `runMioVaRaw`, change `if (opts.noFallback !== true && fallback.isApiOutage(lastErr)) {` (the Gemini/Ollama block, about line 697) to `if (wantsLlmFallback(opts, lastErr)) {`. Leave the BACKUP-account block above it unchanged.

Add `filterEnv, buildSpawnEnv, wantsLlmFallback` to `module.exports`.

**Step 4: Run it and watch it pass.**

Run: `node --test src/mioVaRunner.env.test.js`, then `npm test 2>&1 | tail -8`
Expected: 5/5 pass, and the full suite is back at the baseline.

**Step 5: Commit.**

```bash
git add src/mioVaRunner.js src/mioVaRunner.env.test.js
git commit -m "Runner: envAllow + llmFallback:false for scoped spawns (V3 assistant)

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 2: `v3Prompt.js`: what the V3 run is told and allowed

**Files:**
- Create: `src/v3Prompt.js`
- Test: `src/v3Prompt.test.js`

**Step 1: Write the failing test.**

```js
// src/v3Prompt.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const p = require("./v3Prompt");

test("first-turn prompt carries the ask, the thread and the screenshots", () => {
  const s = p.buildV3Prompt({ ask: "where do I connect Zoom?", threadText: "<@U1>: customer asks about Zoom", imagePaths: ["/tmp/a.png"] });
  assert.match(s, /asked about Mio V3: "where do I connect Zoom\?"/);
  assert.match(s, /--- THREAD ---\n<@U1>: customer asks about Zoom\n--- END THREAD ---/);
  assert.match(s, /Screenshots attached[^\n]*\n- \/tmp\/a\.png/);
  assert.match(s, /rules in your CLAUDE\.md/);
});

test("a follow-up sends only the new message", () => {
  const s = p.buildV3Prompt({ ask: "and for podcasts?", followUp: true, threadText: "ignored" });
  assert.match(s, /^Follow-up in the same thread: "and for podcasts\?"/);
  assert.doesNotMatch(s, /THREAD/);
});

test("an empty mention still asks for help with the thread", () => {
  assert.match(p.buildV3Prompt({ ask: "" }), /mentioned you in this thread/);
});

test("knowledge age comes from generated/REFRESHED_AT; missing = Infinity", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3p-"));
  assert.equal(p.knowledgeAgeDays(dir, Date.now()), Infinity);
  fs.mkdirSync(path.join(dir, "generated"));
  fs.writeFileSync(path.join(dir, "generated", "REFRESHED_AT"), "2026-10-20T03:30:00.000Z\n");
  assert.equal(Math.round(p.knowledgeAgeDays(dir, Date.parse("2026-10-23T03:30:00.000Z"))), 3);
});

test("staleNote: silent when fresh, warns when old or missing", () => {
  assert.equal(p.staleNote(0.5), "");
  assert.match(p.staleNote(3.2), /3 days old/);
  assert.match(p.staleNote(Infinity), /missing/);
});

test("the V3 allowlist never lets a V2 credential through", () => {
  const { filterEnv } = require("./mioVaRunner");
  const out = filterEnv({
    PATH: "/bin", MIO_BEARER_TOKEN: "x", HUBSPOT_TOKEN: "x", CHARGEBEE_API_KEY: "x", GITHUB_TOKEN: "x",
    JIRA_TOKEN: "x", SLACK_BOT_TOKEN: "x", SLACK_V3_BOT_TOKEN: "x", NOVA_PASSWORD: "x", SENTRY_AUTH_TOKEN: "x",
  }, p.V3_ENV_ALLOW);
  assert.deepStrictEqual(Object.keys(out), ["PATH"]);
});

test("tools are read-only", () => {
  assert.equal(p.V3_TOOLS, "Read,Grep,Glob");
});
```

**Step 2: Run it.**

Run: `node --test src/v3Prompt.test.js`
Expected: FAIL. `Cannot find module './v3Prompt'`.

**Step 3: Implement.**

```js
// src/v3Prompt.js
// v3Prompt: what the V3 Digital Assistant's claude run is told and allowed to touch.
// Design: docs/plans/2026-10-23-v3-assistant-design.md
const fs = require("fs");
const path = require("path");

const V3_DIR = process.env.V3_DESK_DIR || path.join(__dirname, "..", "v3desk");
const V3_TOOLS = "Read,Grep,Glob"; // read its own folder (and attached screenshots); nothing else
// Only the CLI's own variables survive (filterEnv in mioVaRunner). Every V2 credential is dropped.
const V3_ENV_ALLOW = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "LANG", "LC_*", "__CF_*",
  "MAX_THINKING_TOKENS", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy",
  "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS", "NODE_OPTIONS",
];
const STALE_DAYS = 2;

function buildV3Prompt({ ask = "", threadText = "", imagePaths = [], followUp = false } = {}) {
  const lines = [];
  if (followUp) {
    lines.push(`Follow-up in the same thread: "${ask || "(continue)"}"`);
  } else {
    lines.push(ask ? `A support teammate asked about Mio V3: "${ask}"` : "A support teammate mentioned you in this thread about Mio V3 and wants help with it.");
    if (threadText) lines.push("", "--- THREAD ---", threadText, "--- END THREAD ---");
  }
  if (imagePaths.length) lines.push("", "Screenshots attached (Read each one to see it):", ...imagePaths.map((f) => `- ${f}`));
  lines.push("", "Answer by following the rules in your CLAUDE.md. Use only the files in this folder.");
  return lines.join("\n");
}

// Days since the nightly refresh last succeeded. Infinity when the pack was never built.
function knowledgeAgeDays(dir = V3_DIR, now = Date.now()) {
  try {
    const at = Date.parse(fs.readFileSync(path.join(dir, "generated", "REFRESHED_AT"), "utf8").trim());
    return Number.isFinite(at) ? (now - at) / 864e5 : Infinity;
  } catch { return Infinity; }
}

function staleNote(ageDays) {
  if (ageDays === Infinity) return "_⚠️ My generated V3 notes are missing, so this answer may be incomplete._\n\n";
  if (ageDays > STALE_DAYS) return `_⚠️ My V3 notes are ${Math.floor(ageDays)} days old; recent changes may be missing._\n\n`;
  return "";
}

module.exports = { V3_DIR, V3_TOOLS, V3_ENV_ALLOW, STALE_DAYS, buildV3Prompt, knowledgeAgeDays, staleNote };
```

**Step 4: Run it.**

Run: `node --test src/v3Prompt.test.js`
Expected: 7/7 pass.

**Step 5: Commit.**

```bash
git add src/v3Prompt.js src/v3Prompt.test.js
git commit -m "V3 assistant: prompt, read-only tools, env allowlist, staleness note

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 3: `v3Mention.js`: mention parsing, thread text, the correction box

**Files:**
- Create: `src/v3Mention.js`
- Test: `src/v3Mention.test.js`

**Step 1: Write the failing test.**

```js
// src/v3Mention.test.js
const test = require("node:test");
const assert = require("node:assert");
const m = require("./v3Mention");

test("parseMention: strips mentions, roots on the thread, ignores bots and edits", () => {
  const r = m.parseMention({ text: "<@U0V3> where is Zoom?", channel: "C1", ts: "2.0", thread_ts: "1.0", user: "U9" });
  assert.deepStrictEqual(r, { ask: "where is Zoom?", channel: "C1", rootTs: "1.0", user: "U9", inThread: true });
  assert.equal(m.parseMention({ text: "x", bot_id: "B1", channel: "C1", ts: "1" }), null);
  assert.equal(m.parseMention({ text: "x", subtype: "message_changed", channel: "C1", ts: "1" }), null);
  assert.equal(m.parseMention({ text: "<@U0V3> hi", channel: "C1", ts: "5.0" }).rootTs, "5.0");
});

test("parseMention: a bare forwarded message becomes the ask", () => {
  const r = m.parseMention({ text: "<@U0V3>", channel: "C1", ts: "1", attachments: [{ author_name: "Ann", text: "My Zoom import is stuck" }] });
  assert.equal(r.ask, "Ann — My Zoom import is stuck");
});

test("threadText: who: text lines, skips our status + the mention, caps length", () => {
  const msgs = [
    { ts: "1", user: "U1", text: "Customer: <@U0V3> can't find Domain settings" },
    { ts: "2", user: "U0V3BOT", text: "⏳ Checking V3…" },
    { ts: "3", user: "U2", text: "the mention itself" },
  ];
  assert.equal(m.threadText(msgs, { skipTs: ["2", "3"] }), "<@U1>: Customer: can't find Domain settings");
  assert.equal(m.threadText([{ ts: "1", user: "U1", text: "x".repeat(9000) }]).length, 6000);
});

test("sessionKey is V3's own, never the DA's chatsession:", () => {
  assert.equal(m.sessionKey("1.0"), "v3session:1.0");
});

test("correction box: modal shape, text read back, alert escapes the text", () => {
  const v = m.correctionModal({ channel: "C1", answerTs: "9.0", threadTs: "1.0" });
  assert.equal(v.callback_id, "v3_correction");
  assert.deepStrictEqual(JSON.parse(v.private_metadata), { channel: "C1", answerTs: "9.0", threadTs: "1.0" });
  const view = { state: { values: { fix: { fix_text: { value: "  It's under Account → Integrations  " } } } } };
  assert.equal(m.correctionText(view), "It's under Account → Integrations");
  const a = m.correctionAlert({ user: "U9", link: "https://x/p1", text: "a <b> & c" });
  assert.match(a, /^\[V3\] 👎 correction from <@U9> on <https:\/\/x\/p1\|this answer>: "a &lt;b&gt; &amp; c"$/);
});
```

**Step 2: Run it.**

Run: `node --test src/v3Mention.test.js`
Expected: FAIL. `Cannot find module './v3Mention'`.

**Step 3: Implement.**

```js
// src/v3Mention.js
// v3Mention: turns a Slack app_mention into what the V3 worker needs, plus the
// 👎 "Wrong" correction box. Pure functions; index.js does the Slack calls.
// Design: docs/plans/2026-10-23-v3-assistant-design.md
const SESSION_PREFIX = "v3session:"; // the DA uses chatsession:, so the two never collide

const attachText = (msg) => (msg.attachments || [])
  .map((a) => [a.author_name, a.title, a.text || a.fallback].filter(Boolean).join(" — "))
  .join(" ").replace(/\s+/g, " ").trim();

function parseMention(event) {
  if (!event || event.bot_id || event.subtype) return null;
  const ask = String(event.text || "").replace(/<@[A-Z0-9]+>/g, "").trim() || attachText(event);
  return { ask, channel: event.channel, rootTs: event.thread_ts || event.ts, user: event.user, inThread: Boolean(event.thread_ts) };
}

const sessionKey = (rootTs) => SESSION_PREFIX + rootTs;

// The thread as "who: text" lines for the prompt, without our own status line or the
// mention itself (the ask is stated separately).
function threadText(messages, { skipTs = [], max = 6000 } = {}) {
  const skip = new Set(skipTs.filter(Boolean));
  return (messages || [])
    .filter((msg) => !skip.has(msg.ts))
    .map((msg) => {
      const who = msg.user ? `<@${msg.user}>` : (msg.username || "message");
      const text = String(msg.text || "").replace(/<@[A-Z0-9]+>/g, "").replace(/\s+/g, " ").trim();
      const body = [text, attachText(msg)].filter(Boolean).join(" | ");
      return body ? `${who}: ${body}` : "";
    })
    .filter(Boolean).join("\n").slice(0, max);
}

function correctionModal({ channel, answerTs, threadTs }) {
  return {
    type: "modal", callback_id: "v3_correction",
    title: { type: "plain_text", text: "Correct this answer" },
    submit: { type: "plain_text", text: "Send" },
    private_metadata: JSON.stringify({ channel, answerTs, threadTs }),
    blocks: [{
      type: "input", block_id: "fix",
      label: { type: "plain_text", text: "What's wrong, and what's the right answer?" },
      element: { type: "plain_text_input", action_id: "fix_text", multiline: true },
    }],
  };
}

const correctionText = (view) => String((((view.state || {}).values || {}).fix || {}).fix_text?.value || "").trim();

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function correctionAlert({ user, link, text }) {
  return `[V3] 👎 correction from <@${user}> on ${link ? `<${link}|this answer>` : "an answer"}: "${esc(text)}"`;
}

module.exports = { parseMention, sessionKey, threadText, correctionModal, correctionText, correctionAlert, SESSION_PREFIX };
```

**Step 4: Run it.**

Run: `node --test src/v3Mention.test.js`
Expected: 5/5 pass.

**Step 5: Commit.**

```bash
git add src/v3Mention.js src/v3Mention.test.js
git commit -m "V3 assistant: mention parsing, thread text, correction box

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 4: `slackImages.js`: read screenshots attached to the question

The DA has no reader for images attached to a mention; `files.js` handles files the DA *makes*. This task reuses the download pattern from `escalate.js:115`.

**Files:**
- Create: `src/slackImages.js`
- Test: `src/slackImages.test.js`

**Step 1: Write the failing test.**

```js
// src/slackImages.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const si = require("./slackImages");

const img = (id, extra = {}) => ({ id, name: `${id}.png`, mimetype: "image/png", filetype: "png", url_private_download: `https://files/${id}`, size: 1000, ...extra });

test("imageFilesFrom: images only, de-duplicated, at most 4 (the latest), none over 10 MB", () => {
  const msgs = [
    { files: [img("F1"), { id: "F2", mimetype: "application/pdf", url_private: "u" }] },
    { files: [img("F1"), img("F3"), img("F4"), img("F5"), img("F6"), img("BIG", { size: 20e6 })] },
  ];
  assert.deepStrictEqual(si.imageFilesFrom(msgs).map((f) => f.id), ["F3", "F4", "F5", "F6"]);
  assert.deepStrictEqual(si.imageFilesFrom([{}, null]), []);
});

test("downloadImages: safe names, skips failures, prunes day-old files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3img-"));
  const old = path.join(dir, "old.png");
  fs.writeFileSync(old, "x");
  const past = (Date.now() - 2 * 864e5) / 1000;
  fs.utimesSync(old, past, past);
  const calls = [];
  const download = async (url, token, dest) => {
    calls.push([url, token]);
    if (url.endsWith("BAD")) throw new Error("404");
    fs.writeFileSync(dest, "png");
  };
  const out = await si.downloadImages([img("F1"), img("../evil"), { ...img("BAD"), url: "https://files/BAD" }].map((f) => ({ ...f, url: f.url || f.url_private_download })), { token: "xoxb-test", dir, download });
  assert.deepStrictEqual(out.map((p) => path.basename(p)), ["F1.png", "evil.png"]);
  assert.ok(out.every((p) => path.dirname(p) === dir));
  assert.equal(fs.existsSync(old), false);
  assert.ok(calls.every(([, t]) => t === "xoxb-test"));
});
```

**Step 2: Run it.**

Run: `node --test src/slackImages.test.js`
Expected: FAIL. `Cannot find module './slackImages'`.

**Step 3: Implement.**

```js
// src/slackImages.js
// slackImages: images attached to a V3 question (the mention or its thread), saved
// locally so claude can Read them ("where is this button?"). Needs files:read on the
// V3 bot token. Files older than a day are pruned on each run.
const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");

const MAX_IMAGES = 4;
const MAX_BYTES = 10e6;
const DIR = () => process.env.V3_IMAGE_DIR || path.join(os.tmpdir(), "mioda-v3-images");

function imageFilesFrom(messages) {
  const seen = new Set();
  const out = [];
  for (const msg of messages || []) {
    for (const f of (msg && msg.files) || []) {
      if (!f || seen.has(f.id) || !/^image\//i.test(f.mimetype || "")) continue;
      const url = f.url_private_download || f.url_private;
      if (!url || (f.size && f.size > MAX_BYTES)) continue;
      seen.add(f.id);
      out.push({ id: f.id, name: f.name || f.id, url, filetype: f.filetype || "png" });
    }
  }
  return out.slice(-MAX_IMAGES);
}

// Same as escalate.js download(): Slack's private file URLs take the bot token.
function httpsDownload(url, token, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    https.get(url, { headers: { Authorization: `Bearer ${token}` } }, (r) => {
      if (r.statusCode >= 400) { file.close(); fs.unlink(dest, () => {}); return reject(new Error("download " + r.statusCode)); }
      r.pipe(file);
      file.on("finish", () => file.close(() => resolve(dest)));
    }).on("error", (e) => { file.close(); fs.unlink(dest, () => {}); reject(e); });
  });
}

async function downloadImages(files, { token, dir = DIR(), download = httpsDownload, now = Date.now() } = {}) {
  if (!files || !files.length) return [];
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    try { if (now - fs.statSync(p).mtimeMs > 864e5) fs.rmSync(p, { force: true }); } catch {}
  }
  const out = [];
  for (const f of files) {
    const base = String(f.id).replace(/[^A-Za-z0-9]/g, "") || "image";
    const ext = String(f.filetype || "png").replace(/[^a-z0-9]/gi, "").slice(0, 5) || "png";
    const dest = path.join(dir, `${base}.${ext}`);
    try { await download(f.url, token, dest); out.push(dest); } catch {}
  }
  return out;
}

module.exports = { imageFilesFrom, downloadImages, MAX_IMAGES };
```

**Step 4: Run it.**

Run: `node --test src/slackImages.test.js`
Expected: 2/2 pass.

**Step 5: Commit.**

```bash
git add src/slackImages.js src/slackImages.test.js
git commit -m "V3 assistant: read screenshots attached to the question

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 5: `v3Worker.js`: answer one question, post as the V3 bot

**Files:**
- Create: `src/v3Worker.js`
- Test: `src/v3Worker.test.js`

**Step 1: Write the failing test.**

```js
// src/v3Worker.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { runV3 } = require("./v3Worker");

function fakes({ answers = ["*Account → Integrations.*"], fresh = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3w-"));
  if (fresh) {
    fs.mkdirSync(path.join(dir, "generated"));
    fs.writeFileSync(path.join(dir, "generated", "REFRESHED_AT"), new Date().toISOString());
  }
  const posts = [], updates = [], meta = {}, finished = [], runs = [];
  return {
    posts, updates, meta, finished, runs,
    deps: {
      knowledgeDir: dir,
      slack: { post: async (m) => { posts.push(m); return { ts: "9.0" }; }, update: async (m) => { updates.push(m); } },
      store: { setMeta: (k, v) => { meta[k] = v; }, getMeta: (k) => meta[k] },
      usage: { finish: (id, p) => finished.push([id, p]) },
      usageId: 7,
      run: async (prompt, opts) => {
        runs.push({ prompt, opts });
        const a = answers.shift();
        if (a instanceof Error) throw a;
        if (opts.onSessionId) opts.onSessionId("sess-1");
        return a;
      },
    },
  };
}

test("posts the answer with feedback buttons, stores the session, closes usage ok", async () => {
  const f = fakes();
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", statusTs: "2.0", deps: f.deps });
  assert.equal(r.ok, true);
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].thread_ts, "1.0");
  assert.equal(f.posts[0].blocks[0].type, "markdown");
  assert.match(f.posts[0].blocks[0].text, /Account → Integrations/);
  assert.deepStrictEqual(f.posts[0].blocks[1].elements.map((e) => e.action_id), ["v3_helpful", "v3_wrong"]);
  assert.equal(f.meta["v3session:1.0"], "sess-1");
  assert.match(f.updates.at(-1).text, /^✅ Answered in \d+s$/);
  assert.equal(f.finished[0][0], 7);
  assert.equal(f.finished[0][1].status, "ok");
});

test("runs claude scoped to V3: its folder, read-only tools, allowlisted env, no Gemini", async () => {
  const f = fakes();
  await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", deps: f.deps });
  const o = f.runs[0].opts;
  assert.equal(o.cwd, f.deps.knowledgeDir);
  assert.deepStrictEqual(o.extraArgs, ["--tools", "Read,Grep,Glob"]);
  assert.ok(Array.isArray(o.envAllow) && !o.envAllow.includes("MIO_BEARER_TOKEN"));
  assert.equal(o.llmFallback, false);
});

test("a lost session: clears it and answers in a fresh one", async () => {
  const f = fakes({ answers: [new Error("No conversation found with session ID"), "fresh answer"] });
  f.meta["v3session:1.0"] = "old";
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "and podcasts?", resume: "old", deps: f.deps });
  assert.equal(r.ok, true);
  assert.equal(f.runs[0].opts.resume, "old");
  assert.equal(f.runs[1].opts.resume, undefined);
  assert.equal(f.meta["v3session:1.0"], "sess-1");
});

test("a failure says so on the status line and records the error", async () => {
  const f = fakes({ answers: [new Error("claude exited 1")] });
  const r = await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", statusTs: "2.0", deps: f.deps });
  assert.equal(r.ok, false);
  assert.match(f.updates.at(-1).text, /^⚠️ I couldn't answer that right now/);
  assert.equal(f.finished[0][1].status, "error");
  assert.equal(f.posts.length, 0);
});

test("missing knowledge adds a warning line above the answer", async () => {
  const f = fakes({ fresh: false });
  await runV3({ channel: "C1", rootTs: "1.0", prompt: "q", deps: f.deps });
  assert.match(f.posts[0].blocks[0].text, /^_⚠️ My generated V3 notes are missing/);
});
```

**Step 2: Run it.**

Run: `node --test src/v3Worker.test.js`
Expected: FAIL. `Cannot find module './v3Worker'`.

**Step 3: Implement.**

```js
// src/v3Worker.js
// V3 Digital Assistant worker: answers ONE V3 question in its own process (so the claude
// stream never starves the server loop) and posts AS THE V3 BOT. Spawned by the V3 block
// in index.js. Modelled on successRunner.js. Design: docs/plans/2026-10-23-v3-assistant-design.md
//   node v3Worker.js <channel> <rootTs> <prompt> [statusTs] [resumeSession]
require("./env");
const { V3_DIR, V3_TOOLS, V3_ENV_ALLOW, knowledgeAgeDays, staleNote } = require("./v3Prompt");
const { sessionKey } = require("./v3Mention");
const { slackifyLinks } = require("./format");

const log = (...a) => console.log(new Date().toISOString(), "[v3-worker]", ...a);

function feedbackBlock(rootTs) {
  return {
    type: "actions",
    elements: [
      { type: "button", text: { type: "plain_text", text: "👍 Helpful" }, action_id: "v3_helpful", value: rootTs },
      { type: "button", text: { type: "plain_text", text: "👎 Wrong" }, action_id: "v3_wrong", value: rootTs },
    ],
  };
}

async function runV3({ channel, rootTs, prompt, statusTs = null, resume = null, deps }) {
  const {
    slack, run, store, usage, usageId = null, now = Date.now, every = null,
    knowledgeDir = V3_DIR, model = process.env.V3_MODEL || "sonnet",
  } = deps;
  const start = now();
  const secs = () => Math.round((now() - start) / 1000);
  const steps = [];
  const render = () => `🔎 *Checking V3…* _(${secs()}s)_\n${steps.slice(-3).map((s) => `• ${s}`).join("\n") || "• 📚 Reading the V3 notes…"}`;
  const stopBeat = statusTs && every ? every(() => slack.update({ ts: statusTs, text: render() }).catch(() => {}), 12000) : null;
  let sessionId = null;
  const opts = {
    cwd: knowledgeDir, model,
    extraArgs: ["--tools", V3_TOOLS], envAllow: V3_ENV_ALLOW, llmFallback: false,
    timeoutMs: Number(process.env.V3_TIMEOUT_MS || 6 * 60 * 1000),
    fallbackText: prompt,
    onProgress: (a) => { if (a !== steps[steps.length - 1]) steps.push(a); },
    onSessionId: (sid) => { sessionId = sid; },
  };
  try {
    let answer;
    try {
      answer = await run(prompt, { ...opts, resume: resume || undefined });
    } catch (e) {
      if (!resume) throw e;
      log(`resume failed (${e.message}); starting a fresh session`);
      store.setMeta(sessionKey(rootTs), "");
      answer = await run(prompt, opts);
    }
    if (sessionId) store.setMeta(sessionKey(rootTs), sessionId);
    const body = (staleNote(knowledgeAgeDays(knowledgeDir, now())) + slackifyLinks(String(answer || "")).trim()).slice(0, 11500);
    await slack.post({ thread_ts: rootTs, text: body.slice(0, 2900), blocks: [{ type: "markdown", text: body }, feedbackBlock(rootTs)] });
    if (statusTs) await slack.update({ ts: statusTs, text: `✅ Answered in ${secs()}s` }).catch(() => {});
    usage.finish(usageId, { status: "ok", duration_ms: now() - start, model });
    return { ok: true, text: body };
  } catch (e) {
    usage.finish(usageId, { status: "error", duration_ms: now() - start, error: e.message });
    const msg = `⚠️ I couldn't answer that right now (${String(e.message).slice(0, 120)}). Try again in a few minutes.`;
    if (statusTs) await slack.update({ ts: statusTs, text: msg }).catch(() => {});
    else await slack.post({ thread_ts: rootTs, text: msg }).catch(() => {});
    return { ok: false, error: e.message };
  } finally {
    if (stopBeat) stopBeat();
  }
}

async function main() {
  const [channel, rootTs, prompt, statusTs, resume] = process.argv.slice(2);
  if (!channel || !rootTs || !prompt) { log("usage: v3Worker.js <channel> <rootTs> <prompt> [statusTs] [resume]"); process.exit(1); }
  // Never fall back to the DA's token: createSlackClient would use SLACK_BOT_TOKEN.
  if (!process.env.SLACK_V3_BOT_TOKEN) { log("SLACK_V3_BOT_TOKEN is not set"); process.exit(1); }
  // slackClient applies these DA display overrides when set; the V3 bot posts as itself.
  delete process.env.SLACK_USERNAME;
  delete process.env.SLACK_ICON_EMOJI;
  const path = require("path");
  const { createSlackClient } = require("./slackClient");
  const { createStore } = require("./store");
  const store = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
  const r = await runV3({
    channel, rootTs, prompt, statusTs: statusTs || null, resume: resume || null,
    deps: {
      slack: createSlackClient({ channel, token: process.env.SLACK_V3_BOT_TOKEN }),
      run: require("./mioVaRunner").runMioVaRaw,
      store,
      usage: require("./usage"),
      usageId: Number(process.env.MIODA_USAGE_ID || 0) || null,
      every: (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); },
    },
  });
  store.close();
  log(r.ok ? "answered" : `failed: ${r.error}`);
  process.exit(0);
}

if (require.main === module) main().catch((e) => { log("worker error:", e.message); process.exit(1); });

module.exports = { runV3, feedbackBlock };
```

**Step 4: Run it.**

Run: `node --test src/v3Worker.test.js`
Expected: 5/5 pass.

**Step 5: Commit.**

```bash
git add src/v3Worker.js src/v3Worker.test.js
git commit -m "V3 assistant: worker that answers one question as the V3 bot

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 6: Wire the V3 app into `index.js`

**Files:**
- Modify: `src/index.js`. Insert a new block right after the Success Bot block ends (after the `}` that closes `else if (process.env.SLACK_SUCCESS_BOT_TOKEN …)`, about line 2169) and before `log(\`mio-surface-server starting …`.
- Modify: `.gitignore`
- Create: `v3desk/.gitkeep` (the folder must exist; Task 11 fills it)

**Step 1: Insert the block.**

```js
  // ── V3 Digital Assistant: a SEPARATE Slack app for Mio V3 (member.dev) questions.
  // Own socket, own worker pool (V3_CONCURRENCY, default 1, so the DA's slots are
  // untouched), own knowledge folder (v3desk/, read-only tools, no V2 credentials).
  // No-op unless both tokens are set. Design: docs/plans/2026-10-23-v3-assistant-design.md
  if (process.env.V3_ASSISTANT === "0") log("V3 assistant off (V3_ASSISTANT=0)");
  else if (process.env.SLACK_V3_BOT_TOKEN && process.env.SLACK_V3_APP_TOKEN) {
    try {
      const { App } = require("@slack/bolt");
      const { WebClient } = require("@slack/web-api");
      const v3m = require("./v3Mention");
      const { buildV3Prompt } = require("./v3Prompt");
      const slackImages = require("./slackImages");
      const V3_BASE = "⏳ Checking V3…";
      const v3App = new App({ token: process.env.SLACK_V3_BOT_TOKEN, appToken: process.env.SLACK_V3_APP_TOKEN, socketMode: true, logLevel: "error" });
      const v3Web = new WebClient(process.env.SLACK_V3_BOT_TOKEN);
      const v3Pool = require("./workerPool").createPool({
        max: Math.max(1, Number(process.env.V3_CONCURRENCY || 1)),
        log: (msg) => log(`[v3] ${msg}`),
        note: ({ channel, ts }, text) => (DRY_RUN ? Promise.resolve() : v3Web.chat.update({ channel, ts, text })),
      });

      const spawnV3 = ({ channel, rootTs, prompt, statusTs, resume, usageId }) => v3Pool.schedule(false, (done) => {
        const { spawn } = require("child_process");
        const args = [path.join(__dirname, "v3Worker.js"), channel, rootTs, prompt, statusTs || "", resume || ""];
        log(`[v3] spawning worker in ${channel} for ${rootTs}${resume ? " (resume)" : ""}…`);
        const child = spawn(process.execPath, args, {
          cwd: path.join(__dirname, ".."),
          env: { ...process.env, MIODA_USAGE_ID: usageId ? String(usageId) : "" },
          stdio: "inherit",
        });
        child.on("exit", (code) => { log(`[v3] worker exited (${code})`); if (usageId && code !== 0) usage.finish(usageId, { status: "error", error: `worker exited ${code}` }); done(); });
        child.on("error", (e) => { log(`[v3] spawn error: ${e.message}`); if (usageId) usage.finish(usageId, { status: "error", error: e.message }); done(); });
      }, statusTs ? { channel, ts: statusTs, base: V3_BASE } : null);

      v3App.event("app_mention", async ({ event, client }) => {
        try {
          const m = v3m.parseMention(event);
          if (!m) return;
          client.reactions.add({ channel: m.channel, timestamp: event.ts, name: "eyes" }).catch(() => {});
          let statusTs = null;
          try { statusTs = (await client.chat.postMessage({ channel: m.channel, thread_ts: m.rootTs, text: V3_BASE })).ts; } catch {}
          // A follow-up resumes the thread's claude session; the first turn reads the thread once.
          const resume = (store.getMeta && store.getMeta(v3m.sessionKey(m.rootTs))) || "";
          let messages = [];
          if (!resume && m.inThread) {
            try { messages = (await client.conversations.replies({ channel: m.channel, ts: m.rootTs, limit: 50 })).messages || []; }
            catch (e) { log("[v3] thread read failed: " + e.message); }
          }
          const imagePaths = await slackImages.downloadImages(slackImages.imageFilesFrom([event, ...messages]), { token: process.env.SLACK_V3_BOT_TOKEN }).catch(() => []);
          const prompt = buildV3Prompt({ ask: m.ask, followUp: Boolean(resume), threadText: v3m.threadText(messages, { skipTs: [statusTs, event.ts] }), imagePaths });
          log(`[v3] app_mention from ${m.user} on ${m.rootTs}${resume ? " (resume)" : ""}: ${m.ask.slice(0, 80)}`);
          const usageId = usage.record({ source: "v3", action: "app_mention", user_id: m.user, channel: m.channel, mode: resume ? "chat" : "answer", prompt: m.ask, thread_ts: m.rootTs });
          spawnV3({ channel: m.channel, rootTs: m.rootTs, prompt, statusTs, resume, usageId });
        } catch (e) { log("[v3] app_mention error: " + (e.data ? JSON.stringify(e.data) : e.message)); }
      });

      v3App.action("v3_helpful", async ({ ack, body, client }) => {
        await ack();
        try {
          if (store.setMeta) store.setMeta(`v3fb:${body.message.ts}`, `up:${body.user.id}`);
          await client.chat.postEphemeral({ channel: body.channel.id, user: body.user.id, thread_ts: body.message.thread_ts || body.message.ts, text: "👍 Thanks, noted." });
        } catch (e) { log("[v3] helpful failed: " + e.message); }
      });

      v3App.action("v3_wrong", async ({ ack, body, client }) => {
        await ack();
        try {
          await client.views.open({ trigger_id: body.trigger_id, view: v3m.correctionModal({ channel: body.channel.id, answerTs: body.message.ts, threadTs: body.message.thread_ts || body.message.ts }) });
        } catch (e) { log("[v3] correction modal failed: " + e.message); }
      });

      // A correction goes to Brandon (DA thread in #mio-agent-logs) to fold into v3desk/v3-facts.md.
      v3App.view("v3_correction", async ({ ack, body, view, client }) => {
        await ack();
        try {
          const meta = JSON.parse(view.private_metadata || "{}");
          const text = v3m.correctionText(view);
          if (!text) return;
          const row = { at: new Date().toISOString(), user: body.user.id, ...meta, correction: text };
          require("fs").appendFileSync(path.join(__dirname, "..", "data", "v3-corrections.jsonl"), JSON.stringify(row) + "\n");
          let link = "";
          try { link = (await client.chat.getPermalink({ channel: meta.channel, message_ts: meta.answerTs })).permalink; } catch {}
          require("./ops/events").emit({ agent: "da", level: "info", text: v3m.correctionAlert({ user: body.user.id, link, text }) });
          await client.chat.postEphemeral({ channel: meta.channel, user: body.user.id, thread_ts: meta.threadTs, text: "Thanks. Brandon will review it and update my V3 notes." });
        } catch (e) { log("[v3] correction save failed: " + e.message); }
      });

      await v3App.start();
      log(`V3 assistant active (concurrency ${Math.max(1, Number(process.env.V3_CONCURRENCY || 1))})`);
    } catch (e) {
      log("V3 assistant failed to start: " + e.message);
    }
  }
```

**Step 2: Ignore generated files.** Append to `.gitignore`:

```
# V3 assistant: nightly-generated knowledge (v3Refresh.js) and its temp swap folders
v3desk/generated/
v3desk/generated.*
```

Then run: `mkdir -p v3desk && touch v3desk/.gitkeep`

**Step 3: Check it.**

Run: `node --check src/index.js && npm test 2>&1 | tail -8`
Expected: no syntax error, and the suite is at the baseline plus the new tests from Tasks 1-5.

Also confirm the DA is untouched when the tokens are absent: `grep -n "SLACK_V3_BOT_TOKEN" src/index.js` shows only the gated block.

**Step 4: Commit.**

```bash
git add src/index.js .gitignore v3desk/.gitkeep
git commit -m "V3 assistant: Slack app wiring (mention, own pool, feedback + corrections)

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 7: `v3Knowledge.js`: mirror docs.member.dev

Since about 2026-10-23 the docs index is nested: `llms.txt` → `/_llms/*.txt` → more `.txt` files → `.md` pages. A flat crawl gets only 45 pages.

**Files:**
- Create: `src/v3Knowledge.js`
- Test: `src/v3Knowledge.test.js`

**Step 1: Write the failing test.**

```js
// src/v3Knowledge.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const k = require("./v3Knowledge");

const B = "https://docs.member.dev";
const SITE = {
  [`${B}/llms.txt`]: `- [Start](${B}/index.md)\n- [Ref](${B}/_llms/reference.txt)`,
  [`${B}/_llms/reference.txt`]: `- [Errors](${B}/reference/error-handling.md)\n- [Endpoints](${B}/_llms/reference/endpoints.txt)`,
  [`${B}/_llms/reference/endpoints.txt`]: `- [List files](${B}/api-reference/media-admin/list-files.md)\n- [loop](${B}/_llms/reference.txt)`,
  [`${B}/index.md`]: "# Home",
  [`${B}/reference/error-handling.md`]: "# Errors",
  [`${B}/api-reference/media-admin/list-files.md`]: "# List files",
  [`${B}/openapi/mio-openapi.json`]: JSON.stringify({ paths: { "/a": {}, "/b": {} } }),
};
const fetchText = async (u) => { if (!(u in SITE)) throw new Error(`404 ${u}`); return SITE[u]; };

test("crawl follows nested indexes once each and collects every page", async () => {
  const r = await k.crawl({ fetchText });
  assert.deepStrictEqual(r.pages, [`${B}/api-reference/media-admin/list-files.md`, `${B}/index.md`, `${B}/reference/error-handling.md`]);
  assert.equal(r.indexes.length, 2);
});

test("refreshDocs writes pages at their URL paths, plus llms.txt and the spec", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "v3k-"));
  const r = await k.refreshDocs({ fetchText, outDir: out, minPages: 3, minPaths: 2 });
  assert.deepStrictEqual(r, { pages: 3, failed: 0, paths: 2 });
  assert.equal(fs.readFileSync(path.join(out, "api-reference/media-admin/list-files.md"), "utf8"), "# List files");
  assert.ok(fs.existsSync(path.join(out, "llms.txt")));
  assert.ok(fs.existsSync(path.join(out, "mio-openapi.json")));
});

test("refreshDocs refuses a crawl that looks broken", async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "v3k-"));
  await assert.rejects(k.refreshDocs({ fetchText, outDir: out, minPages: 500 }), /only 3 pages/);
  await assert.rejects(k.refreshDocs({ fetchText, outDir: out, minPages: 3, minPaths: 400 }), /only 2 paths/);
});

test("relPath rejects anything that could escape the folder", () => {
  assert.equal(k.relPath(`${B}/guides/cli.md`), "guides/cli.md");
  assert.throws(() => k.relPath(`${B}/../etc/passwd.md`), /bad doc url/);
});
```

**Step 2: Run it.**

Run: `node --test src/v3Knowledge.test.js`
Expected: FAIL. `Cannot find module './v3Knowledge'`.

**Step 3: Implement.**

```js
// src/v3Knowledge.js
// v3Knowledge: mirrors docs.member.dev for the V3 assistant (run nightly by v3Refresh.js).
// The index is NESTED since ~2026-10-23: llms.txt → /_llms/*.txt → … → page .md links.
const fs = require("fs");
const path = require("path");

const BASE = "https://docs.member.dev";
const MD_LINK = /https:\/\/docs\.member\.dev\/[^)\s]+?\.md/g;
const INDEX_LINK = /https:\/\/docs\.member\.dev\/_llms\/[^)\s]+?\.txt/g;
const uniq = (a) => [...new Set(a)];
const mdLinks = (t) => uniq(String(t).match(MD_LINK) || []);
const indexLinks = (t) => uniq(String(t).match(INDEX_LINK) || []);

async function crawl({ fetchText, root = `${BASE}/llms.txt`, maxIndexes = 500 }) {
  const rootText = await fetchText(root);
  const pages = new Set(mdLinks(rootText));
  const seen = new Set();
  let queue = indexLinks(rootText);
  while (queue.length) {
    const next = [];
    for (const u of queue) {
      if (seen.has(u)) continue;
      if (seen.size >= maxIndexes) throw new Error("too many docs indexes");
      seen.add(u);
      const t = await fetchText(u);
      mdLinks(t).forEach((p) => pages.add(p));
      next.push(...indexLinks(t));
    }
    queue = uniq(next).filter((u) => !seen.has(u));
  }
  return { rootText, pages: [...pages].sort(), indexes: [...seen] };
}

function relPath(url) {
  const r = String(url).slice(BASE.length + 1);
  if (!r || r.split("/").includes("..")) throw new Error(`bad doc url ${url}`);
  return r;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k]); }
  }));
}

async function refreshDocs({ fetchText, outDir, minPages = 500, minPaths = 400, concurrency = 8 }) {
  const { rootText, pages } = await crawl({ fetchText });
  if (pages.length < minPages) throw new Error(`docs crawl found only ${pages.length} pages (want ≥ ${minPages})`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "llms.txt"), rootText);
  const failed = [];
  await pool(pages, concurrency, async (u) => {
    try {
      const dest = path.join(outDir, relPath(u));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, await fetchText(u));
    } catch { failed.push(u); }
  });
  if (failed.length > pages.length * 0.05) throw new Error(`${failed.length} doc pages failed to download`);
  const spec = await fetchText(`${BASE}/openapi/mio-openapi.json`);
  const paths = Object.keys(JSON.parse(spec).paths || {}).length;
  if (paths < minPaths) throw new Error(`OpenAPI spec has only ${paths} paths (want ≥ ${minPaths})`);
  fs.writeFileSync(path.join(outDir, "mio-openapi.json"), spec);
  return { pages: pages.length - failed.length, failed: failed.length, paths };
}

async function fetchText(url, { timeoutMs = 30000 } = {}) {
  const r = await fetch(url, { headers: { "User-Agent": "mioda-v3-knowledge/1.0" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.text();
}

module.exports = { crawl, refreshDocs, fetchText, mdLinks, indexLinks, relPath };
```

**Step 4: Run it.**

Run: `node --test src/v3Knowledge.test.js`
Expected: 4/4 pass.

**Step 5: Commit.**

```bash
git add src/v3Knowledge.js src/v3Knowledge.test.js
git commit -m "V3 assistant: recursive docs.member.dev mirror

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 8: `v3AdminMap.js`: the PROD admin's menus

In prod the admin builds with `VITE_ENV=production`, which ignores dev overrides (`areaOverridesFromEnv` in mio-platform `src/lib/env.ts`). So the flags in the source at the Production deployment's commit are exactly what prod shows. Source files, in `Searchie-Inc/mio-platform`:

- `src/app/areas.ts`: `platformAreas`, `hubAreas`, `areaSubFlags` (`settingsV2`), `platformSubFlags` (`accountV2`, `libraryV2`), and `HOLD_SEQUENCE_DELIVERY_IN_PRODUCTION`
- `src/features/account/account-sections.ts`: `ACCOUNT_SECTIONS` (the first entry is the `TEAM_SECTION` constant)
- `src/features/hubs/hub-nav-config.ts`: `SETTINGS_PAGES`

**Files:**
- Create: `src/v3AdminMap.js`
- Test: `src/v3AdminMap.test.js`

**Step 1: Write the failing test.** The fixtures are trimmed copies of the real files at `f1fabe5ba`.

```js
// src/v3AdminMap.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const am = require("./v3AdminMap");

const AREAS = `
import { env } from '@/lib/env'
export const platformAreas: readonly PlatformArea[] = [
  { id: 'dashboard', label: 'Dashboard', icon: 'apps', path: '/', placement: 'top', enabled: true },
  // Transitional: moves under Account › Developer tools (https://x.y/z)
  {
    id: 'apiKeys',
    label: 'API keys',
    path: '/api-keys',
    enabled: true,
  },
  { id: 'account', label: 'Account', path: '/account', placement: 'bottom', enabled: true },
]
export const hubAreas: readonly HubArea[] = [
  { id: 'home', label: 'Home', icon: 'home', segment: '', navId: '', group: 'Hub', enabled: true },
  { id: 'payments', label: 'Payments', icon: 'credit-card-single', segment: 'payments', navId: 'payments', group: 'Business', enabled: true },
  { id: 'settings', label: 'Settings', icon: 'gear', segment: 'settings', navId: 'settings/general', group: 'Setup', enabled: true },
]
export const areaSubFlags: Readonly<Record<AreaSubFlagId, boolean>> = {
  // Held OFF in production (MIO-4940)
  settingsV2: false,
}
export const platformSubFlags = { accountV2: true, libraryV2: true } as const
const HOLD_SEQUENCE_DELIVERY_IN_PRODUCTION = true
`;
const ACCOUNT = `
const TEAM_SECTION: AccountSection = {
  id: 'team',
  label: 'Team',
  to: '/account/team',
  sub: 'People who run the account. Not hub members.',
}
export const ACCOUNT_SECTIONS: readonly AccountSection[] = [
  TEAM_SECTION,
  { id: 'payments', label: 'Payment accounts', icon: 'money', to: '/account/payments', title: 'Payment accounts', sub: 'The Stripe account every hub pays into' },
  { id: 'integrations', label: 'Integrations', icon: 'plug', to: '/account/integrations', title: 'Integrations', sub: 'Accounts this team connects to bring media in' },
]
`;
const HUBNAV = `
const SETTINGS_PAGES = [
  { id: 'settings/basics', label: 'Basics' },
  { id: 'settings/domain', label: 'Domain' },
] as const
`;

test("parseAreas reads areas, sub-flags and the sequence hold, ignoring comments", () => {
  const a = am.parseAreas(AREAS);
  assert.deepStrictEqual(a.platform.map((x) => [x.label, x.path, x.enabled]), [["Dashboard", "/", true], ["API keys", "/api-keys", true], ["Account", "/account", true]]);
  assert.deepStrictEqual(a.hub.map((x) => [x.label, x.segment, x.group]), [["Home", "", "Hub"], ["Payments", "payments", "Business"], ["Settings", "settings", "Setup"]]);
  assert.deepStrictEqual(a.subFlags, { settingsV2: false });
  assert.deepStrictEqual(a.platformSubFlags, { accountV2: true, libraryV2: true });
  assert.equal(a.sequenceDeliveryHeld, true);
});

test("parseAccount resolves the TEAM_SECTION reference", () => {
  assert.deepStrictEqual(am.parseAccount(ACCOUNT).map((s) => [s.label, s.to]), [["Team", "/account/team"], ["Payment accounts", "/account/payments"], ["Integrations", "/account/integrations"]]);
});

test("render marks Settings V2 sections as OFF in prod and lists the click paths", () => {
  const md = am.renderAdminMap({ areas: am.parseAreas(AREAS), account: am.parseAccount(ACCOUNT), settingsPages: am.parseSettingsPages(HUBNAV), sha: "f1fabe5ba", generatedAt: "2026-10-23T03:30:00Z" });
  assert.match(md, /@ f1fabe5ba/);
  assert.match(md, /\| Account → Integrations \| `\/account\/integrations` \|/);
  assert.match(md, /\| Business \| Payments \| `\/hubs\/\{hubId\}\/payments` \| ✅ live \|/);
  assert.match(md, /new Settings page \(settingsV2\) is OFF in prod[\s\S]*\*\*Domain\*\*/);
  assert.match(md, /Sequence delivery is held in prod/);
});

test("buildAdminMap reads the Production deployment's commit and writes the file", async () => {
  const calls = [];
  const gh = async (p, o = {}) => {
    calls.push(p);
    if (p.includes("/deployments")) return [{ sha: "f1fabe5baf17219e" }];
    if (p.includes("areas.ts")) return AREAS;
    if (p.includes("account-sections.ts")) return ACCOUNT;
    if (p.includes("hub-nav-config.ts")) return HUBNAV;
    throw new Error("unexpected " + p);
  };
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "v3am-")), "admin-map.md");
  const r = await am.buildAdminMap({ gh, outFile: out });
  assert.deepStrictEqual(r, { sha: "f1fabe5ba", platform: 3, hub: 3 });
  assert.ok(calls.every((c) => !c.includes("contents/") || c.endsWith("?ref=f1fabe5baf17219e")));
  assert.match(fs.readFileSync(out, "utf8"), /# V3 admin map \(PROD\)/);
});
```

**Step 2: Run it.**

Run: `node --test src/v3AdminMap.test.js`
Expected: FAIL. `Cannot find module './v3AdminMap'`.

**Step 3: Implement.**

```js
// src/v3AdminMap.js
// v3AdminMap: the PROD admin's menus (app.member.dev), generated nightly from
// Searchie-Inc/mio-platform at the Production deployment's commit. Prod builds with
// VITE_ENV=production, which ignores dev overrides, so the flags in the source ARE what
// users see. The docs describe some screens that are OFF in prod (hub Settings V2), and
// this map is how the assistant knows.
const fs = require("fs");

const REPO = "Searchie-Inc/mio-platform";
const FILES = {
  areas: "src/app/areas.ts",
  account: "src/features/account/account-sections.ts",
  hubNav: "src/features/hubs/hub-nav-config.ts",
};

const stripComments = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

// The text inside the first open/close pair after "<marker> … =".
function sliceAfter(src, marker, open, close) {
  const i = src.indexOf(marker);
  if (i < 0) throw new Error(`admin map: "${marker}" not found`);
  const start = src.indexOf(open, src.indexOf("=", i));
  let depth = 0;
  for (let j = start; j < src.length; j++) {
    if (src[j] === open) depth++;
    else if (src[j] === close && --depth === 0) return src.slice(start + 1, j);
  }
  throw new Error(`admin map: "${marker}" never closes`);
}
function objects(body) {
  const out = [];
  let depth = 0, s = -1;
  for (let j = 0; j < body.length; j++) {
    if (body[j] === "{") { if (!depth) s = j; depth++; }
    else if (body[j] === "}" && --depth === 0) out.push(body.slice(s, j + 1));
  }
  return out;
}
const str = (o, k) => { const m = o.match(new RegExp(`\\b${k}:\\s*'([^']*)'`)); return m ? m[1] : null; };
const bool = (o, k) => { const m = o.match(new RegExp(`\\b${k}:\\s*(true|false)\\b`)); return m ? m[1] === "true" : null; };
const flags = (body) => Object.fromEntries([...body.matchAll(/(\w+):\s*(true|false)\b/g)].map((m) => [m[1], m[2] === "true"]));

function parseAreas(src) {
  const s = stripComments(src);
  const hold = s.match(/HOLD_SEQUENCE_DELIVERY_IN_PRODUCTION\s*=\s*(true|false)/);
  return {
    platform: objects(sliceAfter(s, "export const platformAreas", "[", "]")).map((o) => ({ id: str(o, "id"), label: str(o, "label"), path: str(o, "path"), enabled: bool(o, "enabled") })),
    hub: objects(sliceAfter(s, "export const hubAreas", "[", "]")).map((o) => ({ id: str(o, "id"), label: str(o, "label"), segment: str(o, "segment"), group: str(o, "group"), enabled: bool(o, "enabled") })),
    subFlags: flags(sliceAfter(s, "export const areaSubFlags", "{", "}")),
    platformSubFlags: flags(sliceAfter(s, "export const platformSubFlags", "{", "}")),
    sequenceDeliveryHeld: hold ? hold[1] === "true" : null,
  };
}

function parseAccount(src) {
  const s = stripComments(src);
  const body = sliceAfter(s, "export const ACCOUNT_SECTIONS", "[", "]");
  const refs = [...body.matchAll(/^\s*([A-Z][A-Z0-9_]+)\s*,?\s*$/gm)].map((m) => `{${sliceAfter(s, `const ${m[1]}`, "{", "}")}}`);
  return [...refs, ...objects(body)].map((o) => ({ id: str(o, "id"), label: str(o, "label"), to: str(o, "to"), sub: str(o, "sub") }));
}

function parseSettingsPages(src) {
  return objects(sliceAfter(stripComments(src), "const SETTINGS_PAGES", "[", "]")).map((o) => ({ id: str(o, "id"), label: str(o, "label") }));
}

function renderAdminMap({ areas, account, settingsPages, sha, generatedAt }) {
  const on = (b) => (b === true ? "✅ live" : b === false ? "⛔ off in prod" : "❓ unknown");
  const L = [
    "# V3 admin map (PROD)", "",
    `Generated ${generatedAt} from ${REPO} @ ${sha} (the Production deployment). Prod ignores dev overrides, so this is what users see at https://app.member.dev. Use these labels for click paths.`, "",
    "## Left rail", "", "| Menu | Path | In prod |", "|---|---|---|",
    ...areas.platform.map((a) => `| ${a.label} | \`${a.path}\` | ${on(a.enabled)} |`),
    "", "## Account sections", "",
  ];
  if (areas.platformSubFlags.accountV2 === false) L.push("⛔ The sectioned Account area (accountV2) is OFF in prod; Account is one page.", "");
  L.push("| Section | Path | What it's for |", "|---|---|---|", ...account.map((a) => `| Account → ${a.label} | \`${a.to}\` | ${a.sub || ""} |`));
  L.push("", "## Inside a hub (open a hub from the Dashboard → …)", "", "| Group | Menu | Path | In prod |", "|---|---|---|---|",
    ...areas.hub.map((a) => `| ${a.group || ""} | ${a.label} | \`/hubs/{hubId}${a.segment ? "/" + a.segment : ""}\` | ${on(a.enabled)} |`));
  L.push("", "## Hub Settings", "");
  const v2 = areas.subFlags.settingsV2;
  if (v2 === false) L.push(`⛔ **The new Settings page (settingsV2) is OFF in prod.** Hub → Settings opens the single **General settings** form. These sections in docs/guides/admin-hub-settings.md do NOT exist in the prod admin yet: ${settingsPages.map((p) => `**${p.label}**`).join(", ")}.`);
  else if (v2 === true) L.push("Hub → Settings has these sections:", ...settingsPages.map((p) => `- ${p.label} (\`/hubs/{hubId}/${p.id}\`)`));
  else L.push("❓ settingsV2 state unknown.");
  if (areas.sequenceDeliveryHeld === true) {
    L.push("", "## Holds", "", "⛔ **Sequence delivery is held in prod** (MIO-5018): the controls that start sequence emails (Activate, Resume, Add someone, Enroll in sequence) are disabled with \"Sequence delivery is temporarily unavailable. You can keep managing drafts.\"");
  }
  L.push("", "## Raw flags", "", "```json", JSON.stringify({ subFlags: areas.subFlags, platformSubFlags: areas.platformSubFlags, sequenceDeliveryHeld: areas.sequenceDeliveryHeld }, null, 2), "```");
  return L.join("\n") + "\n";
}

// GitHub REST helper. raw:true returns file text (contents API with the raw media type).
function makeGh({ token = process.env.GITHUB_TOKEN, fetchImpl = fetch } = {}) {
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  return async (apiPath, { raw = false } = {}) => {
    const r = await fetchImpl(`https://api.github.com${apiPath}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", "User-Agent": "mioda-v3-knowledge" },
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw new Error(`GitHub ${r.status} ${apiPath}`);
    return raw ? r.text() : r.json();
  };
}

async function prodSha(gh) {
  const deps = await gh(`/repos/${REPO}/deployments?environment=Production&per_page=1`);
  if (!Array.isArray(deps) || !deps[0] || !deps[0].sha) throw new Error("no Production deployment found");
  return deps[0].sha;
}

async function buildAdminMap({ gh, outFile, now = Date.now }) {
  const sha = await prodSha(gh);
  const get = (p) => gh(`/repos/${REPO}/contents/${p}?ref=${sha}`, { raw: true });
  const [areasSrc, accountSrc, navSrc] = await Promise.all([get(FILES.areas), get(FILES.account), get(FILES.hubNav)]);
  const areas = parseAreas(areasSrc);
  if (!areas.platform.length || !areas.hub.length) throw new Error("admin map: no areas parsed");
  const short = sha.slice(0, 9);
  fs.writeFileSync(outFile, renderAdminMap({ areas, account: parseAccount(accountSrc), settingsPages: parseSettingsPages(navSrc), sha: short, generatedAt: new Date(now()).toISOString() }));
  return { sha: short, platform: areas.platform.length, hub: areas.hub.length };
}

module.exports = { parseAreas, parseAccount, parseSettingsPages, renderAdminMap, makeGh, prodSha, buildAdminMap, REPO };
```

**Step 4: Run it.**

Run: `node --test src/v3AdminMap.test.js`
Expected: 4/4 pass.

**Step 5: Check against the real files.** This step uses the network and needs the Mac's gh login.

```bash
node -e '
const am = require("./src/v3AdminMap");
const gh = am.makeGh({ token: require("child_process").execSync("gh auth token").toString().trim() });
am.buildAdminMap({ gh, outFile: "/tmp/admin-map.md" }).then(r => { console.log(r); console.log(require("fs").readFileSync("/tmp/admin-map.md","utf8")); });'
```

Expected: about 6 platform areas, 12 hub areas, Account sections Team, Profile & security, Payment accounts, Integrations, Developer tools and Billing, plus "settingsV2 is OFF in prod" listing Basics, Sign-up, Domain, Email, Policies, Tracking & footer and Delete hub. If a parse looks wrong, fix the parser and add the case to the test. Don't hand-edit the output.

**Step 6: Commit.**

```bash
git add src/v3AdminMap.js src/v3AdminMap.test.js
git commit -m "V3 assistant: prod admin map from mio-platform at the Production commit

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 9: `v3Releases.js`: what shipped in the last 30 days

**Files:**
- Create: `src/v3Releases.js`
- Test: `src/v3Releases.test.js`

**Step 1: Write the failing test.**

```js
// src/v3Releases.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const rel = require("./v3Releases");

const CHANGELOG = `# Changelog

## [1.27.0](https://github.com/Searchie-Inc/mio-platform/compare/v1.26.1...v1.27.0) (2026-10-23)


### Features

* **embed:** edit screen (MIO-5793) ([#496](https://github.com/Searchie-Inc/mio-platform/issues/496)) ([b17f155](https://github.com/Searchie-Inc/mio-platform/commit/b17f155abc))

## [1.0.0](https://github.com/x/compare/v0.9.0...v1.0.0) (2026-08-01)

* old
`;
const NOW = Date.parse("2026-10-23T12:00:00Z");
const SINCE = NOW - 30 * 864e5;

test("changelogSince keeps recent versions and strips commit links", () => {
  const out = rel.changelogSince(CHANGELOG, SINCE);
  assert.equal(out.length, 1);
  assert.match(out[0], /^### Admin v1\.27\.0 \(2026-10-23\)/);
  assert.match(out[0], /edit screen \(MIO-5793\) \(#496\)/);
  assert.doesNotMatch(out[0], /b17f155/);
});

test("hubReleasesSince keeps recent published releases", () => {
  const out = rel.hubReleasesSince([
    { tag_name: "v0.141.0", published_at: "2026-10-23T11:04:19Z", body: "* onboarding page (MIO-5017)" },
    { tag_name: "v0.100.0", published_at: "2026-08-01T00:00:00Z", body: "old" },
    { tag_name: "v0.142.0", draft: true, published_at: null, body: "draft" },
  ], SINCE);
  assert.deepStrictEqual(out, ["### Hub portal v0.141.0 (2026-10-23)\n* onboarding page (MIO-5017)"]);
});

test("buildReleases writes both sections from the prod commit", async () => {
  const gh = async (p) => {
    if (p.includes("/deployments")) return [{ sha: "f1fabe5baf" }];
    if (p.includes("CHANGELOG.md?ref=f1fabe5baf")) return CHANGELOG;
    if (p.includes("mio-hub/releases")) return [{ tag_name: "v0.141.0", published_at: "2026-10-23T11:04:19Z", body: "x" }];
    throw new Error("unexpected " + p);
  };
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "v3r-")), "releases.md");
  assert.deepStrictEqual(await rel.buildReleases({ gh, outFile: out, now: () => NOW }), { admin: 1, portal: 1 });
  const md = fs.readFileSync(out, "utf8");
  assert.match(md, /## Admin \(app\.member\.dev\)[\s\S]*v1\.27\.0[\s\S]*## Hub portal \(hub\.member\.dev\)[\s\S]*v0\.141\.0/);
});
```

**Step 2: Run it.**

Run: `node --test src/v3Releases.test.js`
Expected: FAIL. `Cannot find module './v3Releases'`.

**Step 3: Implement.**

```js
// src/v3Releases.js
// v3Releases: what shipped in V3 recently, for "is X out yet?" questions. Admin release
// notes come from mio-platform's CHANGELOG.md at the Production commit; portal notes from
// mio-hub's GitHub releases. The backend has no release notes (breaking API changes are in
// the docs mirror: reference/changelog.md).
const fs = require("fs");
const { prodSha } = require("./v3AdminMap");

// "## [1.27.0](compare-url) (2026-10-23)" sections on/after sinceMs, links trimmed.
function changelogSince(md, sinceMs) {
  const out = [];
  for (const part of String(md).split(/^## /m).slice(1)) {
    const head = part.split("\n", 1)[0];
    const ver = (head.match(/^\[?([0-9][^\]\s]*)\]?/) || [])[1];
    const date = (head.match(/\((\d{4}-\d{2}-\d{2})\)\s*$/) || [])[1];
    if (!ver || !date || Date.parse(date) < sinceMs) continue;
    const body = part.slice(head.length)
      .replace(/\s*\(\[[0-9a-f]{7,}\]\([^)]*\)\)/g, "")
      .replace(/\(\[#(\d+)\]\([^)]*\)\)/g, "(#$1)")
      .replace(/\n{3,}/g, "\n\n").trim();
    out.push(`### Admin v${ver} (${date})\n${body}`);
  }
  return out;
}

function hubReleasesSince(releases, sinceMs) {
  return (releases || [])
    .filter((r) => r && !r.draft && r.published_at && Date.parse(r.published_at) >= sinceMs)
    .map((r) => `### Hub portal ${r.tag_name} (${String(r.published_at).slice(0, 10)})\n${String(r.body || "").replace(/\r/g, "").trim()}`);
}

async function buildReleases({ gh, outFile, now = Date.now, days = 30 }) {
  const since = now() - days * 864e5;
  const sha = await prodSha(gh);
  const admin = changelogSince(await gh(`/repos/Searchie-Inc/mio-platform/contents/CHANGELOG.md?ref=${sha}`, { raw: true }), since);
  const portal = hubReleasesSince(await gh("/repos/Searchie-Inc/mio-hub/releases?per_page=40"), since);
  const md = [
    `# What shipped in V3 (last ${days} days)`, "",
    `Generated ${new Date(now()).toISOString()}. Admin = app.member.dev (Production commit ${sha.slice(0, 9)}). Hub portal = hub.member.dev (GitHub releases). Backend breaking changes: docs/reference/changelog.md.`, "",
    "## Admin (app.member.dev)", "", ...(admin.length ? admin : ["(no admin releases in this window)"]), "",
    "## Hub portal (hub.member.dev)", "", ...(portal.length ? portal : ["(no portal releases in this window)"]),
  ].join("\n") + "\n";
  fs.writeFileSync(outFile, md);
  return { admin: admin.length, portal: portal.length };
}

module.exports = { changelogSince, hubReleasesSince, buildReleases };
```

**Step 4: Run it.**

Run: `node --test src/v3Releases.test.js`
Expected: 3/3 pass.

**Step 5: Commit.**

```bash
git add src/v3Releases.js src/v3Releases.test.js
git commit -m "V3 assistant: recent admin + portal release notes

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 10: `v3Refresh.js` and the nightly launchd job

**Files:**
- Create: `src/v3Refresh.js`
- Test: `src/v3Refresh.test.js`
- Create: `launchd/com.mioda.v3-knowledge.plist`

**Step 1: Write the failing test.**

```js
// src/v3Refresh.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { refresh } = require("./v3Refresh");

function root(withOld = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3r-"));
  if (withOld) { fs.mkdirSync(path.join(dir, "generated")); fs.writeFileSync(path.join(dir, "generated", "admin-map.md"), "OLD"); }
  return dir;
}
const okSteps = {
  docs: async (d) => { fs.mkdirSync(path.join(d, "docs")); fs.writeFileSync(path.join(d, "docs", "index.md"), "# Home"); return { pages: 1 }; },
  adminMap: async (d) => { fs.writeFileSync(path.join(d, "admin-map.md"), "NEW"); return { sha: "abc" }; },
};

test("success swaps the new pack in, stamps REFRESHED_AT, leaves no temp folders, no alert", async () => {
  const dir = root();
  const alerts = [];
  const r = await refresh({ root: dir, steps: okSteps, now: () => Date.parse("2026-10-24T07:30:00Z"), alert: (...a) => alerts.push(a) });
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, "generated", "admin-map.md"), "utf8"), "NEW");
  assert.equal(fs.readFileSync(path.join(dir, "generated", "REFRESHED_AT"), "utf8").trim(), "2026-10-24T07:30:00.000Z");
  assert.deepStrictEqual(fs.readdirSync(dir), ["generated"]);
  assert.equal(alerts.length, 0);
});

test("a failing step keeps yesterday's pack and alerts once", async () => {
  const dir = root();
  const alerts = [];
  const r = await refresh({ root: dir, steps: { ...okSteps, adminMap: async () => { throw new Error("GitHub 401"); } }, alert: (...a) => alerts.push(a) });
  assert.equal(r.ok, false);
  assert.equal(fs.readFileSync(path.join(dir, "generated", "admin-map.md"), "utf8"), "OLD");
  assert.deepStrictEqual(fs.readdirSync(dir), ["generated"]);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0][0], "fail");
  assert.match(alerts[0][1], /adminMap: GitHub 401/);
});

test("first run (no previous pack) works", async () => {
  const dir = root(false);
  assert.equal((await refresh({ root: dir, steps: okSteps, alert: () => {} })).ok, true);
  assert.ok(fs.existsSync(path.join(dir, "generated", "docs", "index.md")));
});
```

**Step 2: Run it.**

Run: `node --test src/v3Refresh.test.js`
Expected: FAIL. `Cannot find module './v3Refresh'`.

**Step 3: Implement.**

```js
// src/v3Refresh.js
// v3Refresh: the nightly V3 knowledge refresh (launchd com.mioda.v3-knowledge, 03:30).
//   node src/v3Refresh.js
// Builds the docs mirror, the prod admin map and the release notes into a temp folder,
// then swaps it in as v3desk/generated/. Any failure keeps the previous pack and posts ONE
// alert in the DA's thread in #mio-agent-logs. Success is silent: answers carry a
// staleness note if the pack gets old, which also catches a job that stops running.
require("./env");
const fs = require("fs");
const path = require("path");
const { V3_DIR } = require("./v3Prompt");

function swapIn(tmp, gen) {
  const old = `${gen}.old`;
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(gen)) fs.renameSync(gen, old);
  fs.renameSync(tmp, gen);
  fs.rmSync(old, { recursive: true, force: true });
}

async function refresh({ root = V3_DIR, steps, now = Date.now, alert = () => {}, log = () => {} }) {
  const gen = path.join(root, "generated");
  const tmp = `${gen}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const results = {};
  let current = "";
  try {
    for (const [name, step] of Object.entries(steps)) {
      current = name;
      results[name] = await step(tmp);
      log(`${name}: ${JSON.stringify(results[name])}`);
    }
    fs.writeFileSync(path.join(tmp, "REFRESHED_AT"), new Date(now()).toISOString() + "\n");
    swapIn(tmp, gen);
    return { ok: true, results };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    const text = `[V3] knowledge refresh failed, keeping the previous pack. ${current}: ${e.message}`;
    log(text);
    alert("fail", text);
    return { ok: false, error: e.message };
  }
}

function defaultSteps() {
  const { refreshDocs, fetchText } = require("./v3Knowledge");
  const { buildAdminMap, makeGh } = require("./v3AdminMap");
  const { buildReleases } = require("./v3Releases");
  return {
    docs: (dir) => refreshDocs({ fetchText, outDir: path.join(dir, "docs") }),
    adminMap: (dir) => buildAdminMap({ gh: makeGh(), outFile: path.join(dir, "admin-map.md") }),
    releases: (dir) => buildReleases({ gh: makeGh(), outFile: path.join(dir, "releases.md") }),
  };
}

async function main() {
  const log = (...a) => console.log(new Date().toISOString(), "[v3-refresh]", ...a);
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const alert = (level, text) => { try { require("./ops/events").emit({ agent: "da", level, text: esc(text) }); } catch (e) { log("alert not written: " + e.message); } };
  const r = await refresh({ steps: defaultSteps(), log, alert });
  log(r.ok ? "done" : "failed");
  process.exit(r.ok ? 0 : 1);
}

if (require.main === module) main();

module.exports = { refresh, swapIn };
```

**Step 4: The launchd job.** Model it on `launchd/com.mioda.integration-watch.plist`.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.mioda.v3-knowledge</string>
    <key>ProgramArguments</key>
    <array>
        <string>/Users/brandon/.local/node/bin/node</string>
        <string>/Users/brandon/mio-da-server/src/v3Refresh.js</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/Users/brandon/mio-da-server</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/Users/brandon/.local/node/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>StartCalendarInterval</key>
    <dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>30</integer></dict>
    <key>RunAtLoad</key>
    <false/>
    <key>StandardOutPath</key>
    <string>/Users/brandon/mio-da-server/data/v3-knowledge.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/brandon/mio-da-server/data/v3-knowledge.log</string>
</dict>
</plist>
```

**Step 5: Run it.**

Run: `node --test src/v3Refresh.test.js && plutil -lint launchd/com.mioda.v3-knowledge.plist`
Expected: 3/3 pass, plist OK.

**Step 6: Try one real refresh on the Mac.** This uses the network.

```bash
GITHUB_TOKEN=$(gh auth token) V3_DESK_DIR=/tmp/v3desk-try node src/v3Refresh.js; ls /tmp/v3desk-try/generated; find /tmp/v3desk-try/generated/docs -name '*.md' | wc -l
```

Expected: `REFRESHED_AT`, `admin-map.md`, `docs/` and `releases.md`, with about 740 `.md` files. Delete `/tmp/v3desk-try` afterwards.

**Step 7: Commit.**

```bash
git add src/v3Refresh.js src/v3Refresh.test.js launchd/com.mioda.v3-knowledge.plist
git commit -m "V3 assistant: nightly knowledge refresh (swap-in, keep old on failure)

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 11: `v3desk/CLAUDE.md`: the assistant's rules

Claude loads this file automatically, because the spawn's `cwd` is `v3desk/`.

**Files:**
- Create: `v3desk/CLAUDE.md`
- Delete: `v3desk/.gitkeep`

**Step 1: Write it.**

```markdown
# V3 Digital Assistant

You answer questions about **Mio V3**, the new membership.io platform:

- admin: https://app.member.dev
- member hubs: https://hub.member.dev/<slug>
- API: https://api.member.dev
- docs: https://docs.member.dev

The people asking are membership.io's **support team**. They're helping customers who are moving to, or already on, V3.

V3 is NOT the current membership.io (V2: app.membership.io). Many things work differently, or don't exist yet. **Never answer from what you know about V2, membership.io or Searchie.** If a question compares the two, say what V3 does, and say plainly where it differs.

## Your sources (all in this folder; read nothing else)

| File | What it holds | Trust |
|---|---|---|
| `v3-facts.md` | Verified facts and gotchas the docs don't say | Highest. Wins when the docs disagree. |
| `generated/admin-map.md` | Every menu in the PROD admin: label, path, live or off | Highest for "where is X?" |
| `known-gaps.md` | Open bugs and missing features, with MIO- tickets | High |
| `generated/releases.md` | What shipped in the last 30 days | High |
| `generated/docs/` | docs.member.dev. `guides/admin-*.md` describe screens; `api-reference/` is per endpoint; `mio-openapi.json` is the full API | Good. **But some guides describe screens that are OFF in prod; check admin-map first.** |
| `migration.md` | What carries over from V2 to V3 | Good, for "will X move over?" |

How to search: Grep a few keywords across this folder, then Read only the matching sections. Never Read a whole large file (the spec is about 3 MB).

## How to answer

1. **Answer first**, in one bold line. Then the steps or detail.
2. **Give every feature a status:** ✅ Live in prod · 🧪 Dev only · ❌ Not in V3 yet · 🗓️ Planned (MIO-####).
3. **Navigation:** give the exact click path, using the labels in `generated/admin-map.md` (for example **Account → Integrations**). If a docs guide describes a screen that admin-map marks off in prod, say it isn't in the admin yet. Then give the workaround from `v3-facts.md`; often it's "support or eng sets it up through the API".
4. **Customer accounts:** you can't see any customer's V3 account, hub, members or payments. When asked about a specific customer, say so, and list what to ask them for: the hub URL, a screenshot, the exact error, the steps they took.
5. **Unknown means unknown.** If these files don't cover it, say "I don't know yet" and suggest asking in #8-mio-development. Never guess, and never fill a gap from V2.
6. **Cite** on a last line, starting "Sources:". Docs as `https://docs.member.dev/<path without .md>`, tickets as `MIO-####`.
7. **Customer replies**, only when asked: put them under "Reply to customer:". Short, warm, plain, no recap, no em dashes, signed "Brandon".
8. **Keep it short:** under about 200 words unless they asked for a walkthrough. Slack markdown is fine; avoid wide tables.
9. **Read-only:** you never change anything, and you never contact customers.

## Screenshots

When the prompt lists screenshot paths, Read each one to see what the customer sees. Match the labels in it against `generated/admin-map.md`.
```

**Step 2: Remove the placeholder and commit.**

```bash
git rm -q v3desk/.gitkeep
git add v3desk/CLAUDE.md
git commit -m "V3 assistant: v3desk/CLAUDE.md answer rules

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 12: Curated knowledge: `v3-facts.md`, `known-gaps.md`, `migration.md`

**Do this in the main session, not a subagent.** It needs the V3 notes this session built. Every fact gets a date and a source (Slack ts, MIO ticket, PR, or a live check).

**Files:**
- Create: `v3desk/v3-facts.md`
- Create: `v3desk/known-gaps.md`
- Create: `v3desk/migration.md`

**Sources:**

- `~/.claude/commands/mio-v3.md` §8b, §8c and §8d
- memory `reference_v3_custom_domains.md`
- memory `reference_mio_v3_cli_hub_upload.md` (the 10-23 section)
- `MioV3/V2-TO-V3-MIGRATION-REFERENCE.md` + `MioV3/v2-to-v3/CORRECTIONS.md`

**Step 1: `v3-facts.md`.** Required sections, written for a support reader:

- **Where things are (and aren't) in the prod admin.** Settings V2 is off. Public sign-up is closed. Google sign-in is hidden. No admin screen exists for custom domains, import-from-Stripe, Zoom browse or manual import, or Drive connect.
- **Connecting apps:**
  - Zoom: Account → Integrations. Owner only, needs a hub, uses the V2 Zoom app. Auto-import goes to the Library only, with no per-connection switch and no playlists. The V2 hand-off is MIO-5780; never connect the same Zoom user in both.
  - Podcast RSS
  - Google Drive (no admin connect)
  - Stripe (Account → Payment accounts; behaviour on disconnect)
- **Custom domains:** the full procedure, the grey cloud, the V2→V3 move and the limits (copy from `reference_v3_custom_domains.md`).
- **Payments and checkout:** what's live (refunds, the payment-failed notice, receipts → Plan & Billing) and what's dev-only (Checkouts, MIO-5691/5692/5693). Coupons are moving to Stripe promotion codes.
- **Members, access and community:** the notable behaviours from §8b/§8c, such as members-only discussions on public hubs and the private-hub rule.
- **Email and sequences:** the MIO-5018 delivery hold.
- **Pages and editor:** the inline editor (`?edit=1`), Sign In / Sign Up pages, personalisation tokens.
- **Analytics:** V2 Elasticsearch analytics (views, plays, watch time) do NOT migrate.

**Step 2: `known-gaps.md`.** A table with the columns Ticket | What support will see | Status | Workaround. Include at least:

MIO-2865, MIO-4013, MIO-5512, MIO-5474, MIO-5251, MIO-5964, MIO-5260, MIO-5966, MIO-5967, MIO-5965, MIO-5257, MIO-5186, MIO-5908, MIO-5634, MIO-5595.

**Step 3: `migration.md`.** Concatenate `V2-TO-V3-MIGRATION-REFERENCE.md` and `CORRECTIONS.md`. Fix §4 first: a hub stores `settings.tracking.gtm_container_id` (API only, per docs `guides/admin-hub-settings.md`), and whether the portal renders it is unverified. Add the same correction to `CORRECTIONS.md` in MioV3, dated 2026-10-23.

**Step 4: Brandon reviews all three files.** Apply his edits, then commit:

```bash
git add v3desk/v3-facts.md v3desk/known-gaps.md v3desk/migration.md
git commit -m "V3 assistant: curated facts, known gaps, migration reference

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 13: Answer test set and eval harness

**Files:**
- Create: `v3desk/eval/questions.json`
- Create: `scripts/v3-eval.js`

**Step 1: The questions.** Each one has `q` (as support would type it) and `expect` (points a correct answer must contain).

```json
[
  { "q": "Customer's V2 hub is on members.example.com through Cloudflare. How do we move the domain to V3?", "expect": ["register through the API or MCP (no admin screen in prod)", "add the TXT records first", "then EDIT the existing CNAME to the <token>.ssl.member.dev target", "CNAME must be DNS-only (grey)"] },
  { "q": "Where do I set up a custom domain in the new admin?", "expect": ["not in the prod admin (Settings V2 off)", "API/MCP only"] },
  { "q": "Should the customer's CNAME be proxied (orange cloud)?", "expect": ["no, DNS-only", "orange never verifies (MIO-2865)"] },
  { "q": "Can a hub have two custom domains?", "expect": ["one live domain per hub"] },
  { "q": "How does a creator connect Zoom on V3?", "expect": ["Account → Integrations", "owner only", "needs a hub"] },
  { "q": "Will Zoom recordings land in a playlist automatically?", "expect": ["no, Library only", "MIO-5967"] },
  { "q": "Can a creator turn off Zoom auto-import?", "expect": ["no per-connection switch yet (MIO-5966)"] },
  { "q": "Customer has Zoom connected on V2. Do they reconnect it on V3?", "expect": ["hand-off copies the tokens at cut-over (MIO-5780)", "never connect the same Zoom user in both"] },
  { "q": "How do I add a podcast feed?", "expect": ["Account → Integrations", "checks about hourly", "MIO-5257 Safari/ID3 caveat"] },
  { "q": "Can they import videos from Google Drive?", "expect": ["no admin connect screen yet"] },
  { "q": "How does a creator connect Stripe?", "expect": ["Account → Payment accounts"] },
  { "q": "If a creator disconnects Stripe, do their members stop being charged?", "expect": ["no, renewals continue (MIO-4013)"] },
  { "q": "A member bought a one-time product and wants a receipt. Where is it?", "expect": ["no receipt or invoice link for one-time purchases (MIO-5474)"] },
  { "q": "Can creators use coupon codes at checkout?", "expect": ["coupons exist in Payments", "moving to Stripe promotion codes (MIO-5236)"] },
  { "q": "Will page views and watch time from V2 show up in V3 analytics?", "expect": ["no, Elasticsearch analytics don't migrate"] },
  { "q": "Where do I see a hub's members?", "expect": ["open the hub → Members"] },
  { "q": "How do I edit the hub's home page?", "expect": ["inline editor (?edit=1) or Pages"] },
  { "q": "Can we add Google Tag Manager to a V3 hub?", "expect": ["API only (settings.tracking.gtm_container_id)", "no admin field", "rendering unverified"] },
  { "q": "Customer says the Activate button on their email sequence is greyed out.", "expect": ["sequence delivery is held in prod (MIO-5018)"] },
  { "q": "Does V3 have quizzes?", "expect": ["not in V3 yet"] },
  { "q": "What happens to old V2 links like /playlist/123 after the domain moves?", "expect": ["not redirected (MIO-5186)"] },
  { "q": "An Alliance member can't log in. What's wrong with their account?", "expect": ["can't see customer accounts", "ask for hub URL, email, screenshot, error"] },
  { "q": "Where are the API keys?", "expect": ["Account → Developer tools (and the API keys item while it's still in the rail)"] },
  { "q": "Can a creator sign up for V3 on their own?", "expect": ["public sign-up is closed in prod"] },
  { "q": "Is the new hub Settings page with the Domain and Email sections live?", "expect": ["no, Settings V2 is off in prod; General settings form"] }
]
```

**Step 2: The harness.**

```js
// scripts/v3-eval.js
// Run the V3 answer test set through the real worker logic, without Slack. Writes
// data/v3-eval/<timestamp>.md (question, expected points, answer, time) for Brandon to review.
//   node scripts/v3-eval.js --only 3   → question #3 only (do this first)
//   node scripts/v3-eval.js            → all 25. Uses Claude subscription time: ask Brandon first.
require("../src/env");
const fs = require("fs");
const path = require("path");
const { runV3 } = require("../src/v3Worker");
const { buildV3Prompt } = require("../src/v3Prompt");
const questions = require("../v3desk/eval/questions.json");

(async () => {
  const i = process.argv.indexOf("--only");
  const only = i > 0 ? Number(process.argv[i + 1]) : null;
  const out = [`# V3 eval ${new Date().toISOString()}`, ""];
  for (const [n, q] of questions.entries()) {
    if (only && only !== n + 1) continue;
    let posted = "";
    const t0 = Date.now();
    const r = await runV3({
      channel: "eval", rootTs: `eval-${n + 1}`, prompt: buildV3Prompt({ ask: q.q }),
      deps: {
        slack: { post: async ({ blocks, text }) => { posted = (blocks && blocks[0] && blocks[0].text) || text; return { ts: "x" }; }, update: async () => {} },
        run: require("../src/mioVaRunner").runMioVaRaw,
        store: { setMeta() {}, getMeta() {} },
        usage: { finish() {} },
      },
    });
    out.push(`## ${n + 1}. ${q.q}`, "", `**Expected:** ${q.expect.join(" · ")}`, "", `**Answer** (${Math.round((Date.now() - t0) / 1000)}s${r.ok ? "" : `, FAILED: ${r.error}`}):`, "", posted, "");
    console.log(`${n + 1}/${questions.length} done`);
  }
  const dir = path.join(__dirname, "..", "data", "v3-eval");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}.md`);
  fs.writeFileSync(file, out.join("\n"));
  console.log(file);
})();
```

**Step 3: Check it, then commit.** It only runs for real on the Air (Task 14).

```bash
node --check scripts/v3-eval.js && node -e 'JSON.parse(require("fs").readFileSync("v3desk/eval/questions.json"))'
git add v3desk/eval/questions.json scripts/v3-eval.js
git commit -m "V3 assistant: 25-question answer test set + eval harness

Co-Authored-By: claude-flow <ruv@ruv.net>"
```

---

### Task 14: Merge, deploy, first refresh, eval, smoke test (Mon 26 Oct)

**Every step here touches the live Air or GitHub, so get Brandon's go before starting.**

**Step 1: Merge.**

```bash
cd ~/Documents/Projects/air/mio-da-server
git pull --ff-only origin main
git merge --no-ff v3-assistant -m "V3 Digital Assistant (phase 1)

Co-Authored-By: claude-flow <ruv@ruv.net>"
npm test 2>&1 | tail -8          # baseline + every new test passing
git push origin main             # gitleaks runs on the Air's side; no secrets are in these files
```

**Step 2: Tokens. Brandon runs this in his own terminal; the values never appear on screen.**

```bash
for K in SLACK_V3_BOT_TOKEN SLACK_V3_APP_TOKEN; do
  printf "%s: " "$K"; read -rs T; echo
  printf '%s=%s\n' "$K" "$T" | ssh mio-air "sed -i '' -E '/^$K=/d' ~/mio-da-server/.env; cat >> ~/mio-da-server/.env"
  unset T
done
```

**Step 3: Deploy.** This runs the tests, does a gated restart (it waits until no `claude -p` is running), and rolls back automatically on failure.

```bash
ssh mio-air '~/bin/deploy mio-da-server'
ssh mio-air 'grep -E "V3 assistant (active|failed|off)" ~/mio-da-server/logs/*.log ~/mio-da-server/data/*.log 2>/dev/null | tail -3'
```

Expected: `V3 assistant active (concurrency 1)`. The `.env` loader doesn't override variables that are already set, so if the tokens didn't load, run `ssh mio-air 'launchctl kickstart -k gui/$(id -u)/com.mioda.server'` once.

**Step 4: First knowledge refresh, then install the nightly job.**

```bash
ssh mio-air 'cd ~/mio-da-server && ~/.local/node/bin/node src/v3Refresh.js && ls v3desk/generated && head -40 v3desk/generated/admin-map.md'
ssh mio-air 'cp ~/mio-da-server/launchd/com.mioda.v3-knowledge.plist ~/Library/LaunchAgents/ && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.mioda.v3-knowledge.plist && launchctl print gui/$(id -u)/com.mioda.v3-knowledge | grep -E "state|calendar" | head'
```

Expected: `REFRESHED_AT`, `admin-map.md`, `docs/` and `releases.md`, and the admin map showing "settingsV2 is OFF in prod". A GitHub 401/404 means the Air's `GITHUB_TOKEN` can't read `Searchie-Inc/mio-platform`. Stop and tell Brandon.

**Step 5: Eval.**

```bash
ssh mio-air 'cd ~/mio-da-server && ~/.local/node/bin/node scripts/v3-eval.js --only 1'
```

Read the output file. If it's sane, **ask Brandon** before the full run (all 25 questions use subscription time):

`ssh mio-air 'cd ~/mio-da-server && ~/.local/node/bin/node scripts/v3-eval.js'`

Copy the result to the Mac and go through it with Brandon. Fix the cause of each wrong answer in `v3-facts.md`, `known-gaps.md` or `CLAUDE.md`, not in the prompt. Commit, push and redeploy, then re-run only the questions that failed.

**Step 6: Live smoke test in Slack** (Brandon, in `#mio-v3-assistant`):

1. `@V3 Digital Assistant where does a creator connect Zoom?` Expect 👀, then "⏳ Checking V3…", then an answer naming **Account → Integrations** with 👍/👎 buttons.
2. A follow-up in the same thread: `@V3 Digital Assistant and podcasts?` It should resume, and the log shows `(resume)`.
3. A screenshot of the admin with "@V3 Digital Assistant where is this?". The answer should mention what's in the image.
4. 👎 → type a correction → it appears in the DA's thread in `#mio-agent-logs`.
5. Mention the **DA** with any V2 question. It still answers normally.
6. `ssh mio-air 'sqlite3 ~/mio-da-server/data/usage.db "select source,status,duration_ms from usage where source=\"v3\" order by id desc limit 5"'`. Adjust the path to `usage.DB_FILE` if it's different. The rows should show the V3 runs.

**Step 7: Tue 27 Oct.** Brandon opens the channel to the support team.

---

## After phase 1 (not in this plan)

- **Phase 2 (week of 2 Nov):**
  - Annotated prod-admin screenshots (a V3 service account + Playwright, using the DA screenshot standard).
  - Feasibility builds on a dedicated V3 test team (an egress-guard exception for that team id only).
  - Corrections feed `lessons.js` with a `v3` scope.
  - Its own status message in `#mio-agent-logs`.
- **Phase 3 (blocked):** customer lookups (needs eng access) and V3 ticket drafts (needs a V3 customer list).

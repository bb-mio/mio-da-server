// prefetch — the investigation type, a tool plan and the first lookups, done by the server
// before the DA starts (Brandon, 2026-10-14: "Add the Jev identifier"; 2026-10-16: "decide
// what tools should be used to run a lookup").
//
// One Jev call (about 1 s) answers four things: the investigation type (the rows of "First
// batch by investigation type" in desk/, engineer/ and mio-va/CLAUDE.md), and three yes/no
// questions: does the account record alone answer this (then src/fastLane.js answers it in
// seconds), does it need billing records, does it need earlier emails. Meanwhile the account
// lookup (src/lookup.js) runs for the customer email the request names, any SRCH key gets
// its Jira status and production deploy (jira.js), and any searchie-<uuid> error id gets the
// error Laravel logged for it (Loki, below). What Jev asks for comes next: Chargebee
// invoices and refunds, HubSpot email history, or the owner's newest files for an upload
// ticket. Things plain text already shows (an email, a SRCH key) are matched, not asked.
//
// Only the request goes to Jev, redacted like tickets (jev.redact): no email addresses,
// phone numbers or long numbers, and links cut to their host. Never blocks a run: anything
// that fails or isn't back within PREFETCH_MAX_MS is left out, and the DA looks it up
// itself. Off with PREFETCH=0.
const jev = require("./jev");

const TYPES = {
  pricing: "a hub's own pricing, plans, checkout or payment page, its Stripe connection or tax, one-time payment links, or a MEMBER who paid (or was charged) but has the wrong access",
  billing: "the customer's OWN membership.io subscription: cancelling, refunds, charges or invoices from membership.io, disputes, upgrading or downgrading, plan limits and usage",
  playback: "video or audio playback, the player, freezing or buffering, view counts, or members' watch activity and progress tracking",
  hub: "building or setting up a hub: pages, sections, courses, menus, design, copying or deleting a hub, how to set something up in it",
  files: "uploading, importing or processing media: uploads that fail or stay grey, transcoding, transcripts, and Vimeo, YouTube, Zoom or Google Drive imports and syncing",
  other: "anything else: community posts, comments and spaces, notifications, emails and unsubscribes, the mobile app, Zapier and other integrations, contacts and exports, the public API, a Jira ticket's status, or a customer's contact history",
};
// The matching row of the "First batch by investigation type" table.
const ROWS = {
  pricing: "Pricing, checkout, \"member paid but…\"",
  billing: "Billing, cancel, refund",
  playback: "Video plays, views, the player",
  hub: "Hub building, how-to",
  files: "Upload, import, processing",
};
const QUESTION = "Which kind of support investigation is this? Judge by what the support agent needs answered about the customer's situation.";
// The tool plan: one yes/no per lookup the server can run. Kept in the same call as the type.
// Tested 2026-10-16 on 65 requests (49 past, 16 written): lookup_only put all 8 simple account
// questions at 90-95% and everything else at 33% or below (cut 0.85); billing caught 5/5 with
// no false yes at 0.7; history, worded this way, caught 5/6 with no false yes at 0.8. The first
// wording ("does answering this need earlier emails") said yes to almost everything.
const PLAN = {
  lookup_only: "Is this ONLY a quick factual question about one customer's account that their account record alone answers: their plan or subscription status, next billing date, which hubs they own or belong to, their team, or their hubs' prices? Answer no if it also asks why something happened, asks to check, fix, change, cancel or investigate anything, asks for a reply or draft, needs their history, or asks how the product works.",
  billing: "Does answering this need the customer's billing records with membership.io itself: invoices, charges, refunds, failed payments or subscription changes? Answer no for payments that their own members make to them.",
  // A content-analytics export goes to its own pipeline (exportPipeline.js), not a DA run.
  content_export: require("./exportPipeline").EXPORT_Q,
  history: "Does the support agent need to know what was said in this customer's EARLIER emails or past support conversations with membership.io, because they ask about it (for example: check their correspondence or history, what did we tell them, have they asked or complained before, what was agreed in a dispute)? Answer no if the request can be handled from current account data, the messages shown here, or how the product works.",
};

// Pure: the request as Jev sees it. Slack markup and our own wrapper text are dropped first,
// so the 1500 characters are spent on the request itself.
function requestState(text) {
  const s = String(text || "")
    .replace(/^A support agent mentioned me in this Slack thread and asked \/ forwarded: /, "")
    .replace(/^A support agent messaged me directly \(DM\) and asked: /, "")
    .replace(/Use the thread below as context[^\n]*\n?/g, "")
    .replace(/The referenced HubSpot ticket\(s\) below were fetched for you[^\n]*\n?/g, "")
    .replace(/Answer their request directly\./g, "")
    .replace(/<@[UW][A-Z0-9]+>:?/g, "")
    .replace(/<mailto:[^|>]+\|([^>]+)>/g, "$1")
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 $1")
    .replace(/^--- (?:END )?THREAD ---$/gm, "")
    .replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
  return jev.redact(s, 1500);
}

// Pure: the customer email a request names (the first one that isn't ours).
const OURS = /@(?:[\w-]+\.)*(?:membership\.io|northresults\.[a-z]+|searchie\.[a-z]+|mioemail\.com|hs-inbox\.com|hubspot\.com|slack\.com|atlassian\.net)$/i;
const ROBOT = /^(?:no-?reply|do-?not-?reply|notifications?|mailer-daemon|postmaster)@/i;
function customerEmail(text) {
  for (const m of String(text || "").matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) {
    const e = m[0].replace(/\.+$/, "").toLowerCase();
    if (!OURS.test(e) && !ROBOT.test(e)) return e;
  }
  return null;
}

// Pure: the SRCH keys a request names (at most 3).
const srchKeys = (text) => [...new Set(String(text || "").match(/\bSRCH-\d+\b/g) || [])].slice(0, 3);
// Pure: the searchie-<uuid> error ids a request names (at most 2), as bare lowercase uuids.
const traceIds = (text) => [...new Set((String(text || "").match(/\bsearchie-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi) || []).map((s) => s.slice(9).toLowerCase()))].slice(0, 2);

// Pure: Jev's answer → { type, confidence, probs }.
function readKind(answers) {
  const k = answers && answers.kind;
  if (!k || !k.choice || !TYPES[k.choice]) return null;
  const probs = k.probabilities || {};
  return { type: k.choice, confidence: Number(probs[k.choice] ?? k.confidence ?? 0), probs };
}
// Pure: Jev's answer → { kind, lookupOnly, billing, history } (each a probability or null).
function readPlan(answers) {
  if (!answers) return null;
  const p = (k) => (answers[k] && answers[k].noul != null ? Number(answers[k].noul) : null);
  return { kind: readKind(answers), lookupOnly: p("lookup_only"), billing: p("billing"), history: p("history"), contentExport: p("content_export") };
}

// Workers are separate processes, so jev.js's in-memory daily cap doesn't see these calls.
// Count them in the shared store instead: at most PREFETCH_DAILY_MAX a UTC day.
function underDailyCap(log) {
  try {
    const path = require("path");
    const store = require("./store").createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
    try {
      const key = `jev:itype:${new Date().toISOString().slice(0, 10)}`;
      const n = Number(store.getMeta(key) || 0);
      if (n >= Number(process.env.PREFETCH_DAILY_MAX || 150)) { log(`prefetch: Jev daily cap (${n}) reached, skipping the type`); return false; }
      store.setMeta(key, String(n + 1));
      return true;
    } finally { store.close(); }
  } catch (e) { log(`prefetch: cap check failed (${e.message}), skipping the type`); return false; }
}

async function classify(text, { decide = jev.decide, log = () => {}, capCheck = underDailyCap } = {}) {
  if (!jev.configured() || !capCheck(log)) return null;
  try {
    const questions = { kind: { type: "choice", instructions: QUESTION, criteria: TYPES } };
    for (const [k, q] of Object.entries(PLAN)) questions[k] = { type: "noul", instructions: q };
    return readPlan(await decide(requestState(text), questions, { log }));
  } catch (e) { log(`prefetch: Jev ${e.message}`); return null; }
}

// The owner's most recent files with their processing status (upload/import tickets).
async function recentFiles(account, nova) {
  const teams = [...new Map((account.teamHubs || []).map((t) => [t.team.id, t.team])).values()].slice(0, 2);
  const out = [];
  for (const team of teams) {
    const j = await nova(`/nova-api/files?viaResource=teams&viaResourceId=${team.id}&viaRelationship=files&relationshipType=hasMany&perPage=8&orderBy=id&orderByDirection=desc`);
    const rows = (j.resources || []).map((r) => Object.fromEntries((r.fields || []).map((f) => [f.attribute, f.value])));
    out.push({ team, rows });
  }
  return out;
}

function renderFiles(list) {
  const L = ["", "THEIR MOST RECENT FILES (Nova, newest first; upload / transcode / transcription status):"];
  for (const { team, rows } of list) {
    L.push(`• team ${team.id} "${team.f.name || "?"}": ${rows.length ? "" : "no files"}`);
    for (const f of rows) {
      const st = [f.status_upload, f.status_transcode, f.status_transcription].map((x) => x || "null").join(" / ");
      // All three empty is the fingerprint of a remote-folder file that was listed but never
      // imported (folder still on Manual), not of a failed upload.
      const never = !f.status_upload && !f.status_transcode && !f.status_transcription;
      const odd = !/processed/.test(String(f.status_upload)) || !/processed/.test(String(f.status_transcode));
      const flag = never ? " ⚠️ never processed: all statuses empty (usually listed from a remote folder, not imported)" : odd ? " ⚠️ not fully processed" : "";
      L.push(`  – ${f.id} "${String(f.title || "?").slice(0, 60)}" · ${st} · created ${String(f.created_at || "?").slice(0, 16)}${flag}`);
    }
  }
  return L.join("\n");
}

const day = (sec) => (sec ? new Date(Number(sec) * 1000).toISOString().slice(0, 10) : "?");
function renderBilling(b) {
  const L = ["", "BILLING RECORDS (Chargebee, newest first):"];
  if (!b.invoices.length) L.push("• no invoices");
  for (const i of b.invoices) L.push(`• invoice ${i.id} ${day(i.date)}: ${i.total} ${i.currency || ""} · ${i.status}${i.due ? ` · due ${i.due}` : ""}${i.dunning ? ` · dunning ${i.dunning}` : ""}`);
  for (const c of b.credits) L.push(`• credit note ${c.id} ${day(c.date)}: ${c.total} ${c.currency || ""} · ${c.status}${c.refunded ? ` · refunded ${c.refunded}` : ""}${c.reason ? ` · ${c.reason}` : ""}${c.invoice ? ` · for invoice ${c.invoice}` : ""}`);
  return L.join("\n");
}
function renderHistory(h) {
  const L = ["", `THEIR EARLIER EMAILS (HubSpot, oldest first${h.emails.length ? `, last ${h.emails.length}` : ""}):`];
  if (!h.found) L.push("• no HubSpot contact with this email");
  else if (!h.emails.length) L.push("• no emails on file");
  for (const e of h.emails) L.push(`• ${e.ts ? new Date(e.ts).toISOString().slice(0, 10) : "?"} ${/INCOMING/i.test(e.direction) ? "from them" : "from us"} · "${String(e.subject || "").slice(0, 80)}": ${String(e.text || "").replace(/\s+/g, " ").slice(0, 220)}`);
  return L.join("\n");
}

// ---------- error traces ----------
// A searchie-<uuid> is the id on the "Oops, something went wrong on our end" page. Laravel logs each
// one as an array dump ('error_id', 'message', 'trace'), next to the exception's own line, which adds
// where it was thrown, the full stack and the signed-in user's id. So Loki answers it in one query.
// (Brandon, 2026-10-20: the DA retried Sentry 9 times through a gateway outage and never looked in
// Loki, which had the exact error.) Searches run one at a time (see lookupTrace).
const RELEASE = /\/var\/www\/webapp\/releases\/(build-\d+)\//;
const logEntries = (out) => String(out || "").split(/\n(?=\d{4}-\d\d-\d\dT[\d:.]+Z )/).filter((e) => /^\d{4}-\d\d-\d\dT/.test(e));
const unslash = (s) => String(s).replace(/\\\\/g, "\\").replace(/\\'/g, "'");
const shortFn = (f) => String(f).replace(/\(\)$/, "").split("\\").pop(); // App\Http\…\Controller->fn → Controller->fn
const entryTs = (e) => e.slice(0, e.indexOf(" "));

// Pure: the logged error for one uuid in a loki-ro query's output, or null.
function parseTraceHit(out, uuid) {
  const e = logEntries(out).find((x) => x.includes(uuid)); if (!e) return null;
  const msg = e.match(/'message' => '((?:[^'\\]|\\.)*)'/) || e.match(/"(?:message|error)":"((?:[^"\\]|\\.)*)"/);
  const f = e.match(/=> '\/var\/www\/webapp\/releases\/build-\d+\/(\S+?):(\d+)\s+([^']+)'/);
  return {
    ts: entryTs(e), message: msg ? unslash(msg[1]) : null, build: (e.match(RELEASE) || [])[1] || null,
    frame0: f ? { file: f[1], line: Number(f[2]), fn: shortFn(unslash(f[3])) } : null,
    raw: msg ? null : e.split("\n").slice(0, 8).map((l) => l.slice(0, 220)).join("\n"),
  };
}
// Pure: the same request's exception line (same message, nearest in time: two can share a second).
function parseRequestLine(out, hit) {
  if (!hit || !hit.message) return null;
  const head = `production.ERROR: ${hit.message.slice(0, 60)}`, t = Date.parse(hit.ts);
  const best = logEntries(out).filter((x) => x.includes(head) && !x.includes("error_id"))
    .map((x) => ({ x, d: Math.abs(Date.parse(entryTs(x)) - t) })).filter((o) => o.d <= 1000).sort((a, b) => a.d - b.d)[0];
  if (!best) return null;
  const user = best.x.match(/\{"userId":(\d+)/);
  const at = best.x.match(/ at \/var\/www\/webapp\/releases\/build-\d+\/(\S+?):(\d+)\)/);
  const calls = [...best.x.matchAll(/^#\d+ \S+: (App\\\\[^\s(]+)\(\)/gm)].map((m) => unslash(m[1])).filter((c) => !/\\Middleware\\|\{closure\}|\\Http\\Kernel->/.test(c)).map(shortFn);
  return { userId: user ? Number(user[1]) : null, thrownAt: at ? `${at[1]}:${at[2]}` : null, calls: [...new Set(calls)].slice(0, 4) };
}
const lokiWhy = (o) => (typeof o === "string" ? (o.trim().split("\n").filter(Boolean).pop() || "no answer from Loki").slice(0, 160) : o.error);

// How often the same error happened, split by signed-in user: the exception line, its text as a
// LogQL raw string. 24 h takes about 4 s (7 days about 25 s: the DA's call).
const countQuery = (message) => `{service_name="laravel"} |= \`production.ERROR: ${String(message).split("`")[0].slice(0, 120)}\` | regexp \`"userId":(?P<user>[0-9]+)\``;
// Pure: loki-ro `count --by user` output → { total, users: [{ user, n }], anonymous }.
function parseUserCount(out) {
  const m = String(out || "").match(/^# (\d+) matching lines/m); if (!m) return null;
  const r = { total: Number(m[1]), users: [], anonymous: 0 };
  for (const g of String(out).matchAll(/^\s*(\d+)\s+(?:\(no label\)|user=(\d+))\s*$/gm)) { if (g[2]) r.users.push({ user: Number(g[2]), n: Number(g[1]) }); else r.anonymous += Number(g[1]); }
  return r;
}

// ---------- the code behind an error (github-ro, default branch) ----------
// So the DA can say WHEN it breaks (the conditions that lead to that line), not just what the
// message says (2026-10-20: from the message alone it told a customer an invite bug hit everyone).
const sourceOf = (out) => { const s = String(out || ""); return /^# \S+ \(\d+ bytes\)/.test(s) ? s.split("\n").slice(1) : null; }; // line 1 is github-ro's header
const isComment = (l) => /^\s*(\/\/|#|\*|\/\*)/.test(l);
const fnName = (call) => String(call || "").split(/->|::/).pop();
const classFile = (cls) => (/^App\\/.test(cls) ? `${cls.replace(/^App\\/, "app/").replace(/\\/g, "/")}.php` : null);
// Pure: [start, end] (1-based) of `function name(`, by brace depth with strings and // comments set aside.
function fnRange(lines, name) {
  const i = lines.findIndex((l) => new RegExp(`function\\s+${name}\\s*\\(`).test(l) && !isComment(l));
  if (i < 0) return null;
  let depth = 0, opened = false;
  for (let j = i; j < lines.length && j < i + 400; j++) {
    for (const ch of lines[j].replace(/(["'])(?:\\.|(?!\1).)*\1/g, "").replace(/\/\/.*$/, "")) { if (ch === "{") { depth++; opened = true; } else if (ch === "}") depth--; }
    if (opened && depth <= 0) return [i + 1, j + 1];
  }
  return [i + 1, Math.min(lines.length, i + 60)];
}
// Pure: the function around line n (the nearest `function x(` above it).
function enclosingFn(lines, n) { for (let i = Math.min(n, lines.length) - 1; i >= 0; i--) { const m = lines[i].match(/function\s+(\w+)\s*\(/); if (m && !isComment(lines[i])) return m[1]; } return null; }
// Pure: numbered lines of a function, "→" on the marked ones; a long one is cut to `max` lines ending just past its last mark.
function excerpt(lines, [from, to], isMark, max) {
  const marks = []; for (let n = from; n <= to; n++) if (isMark(lines[n - 1], n)) marks.push(n);
  let a = from, b = to;
  if (b - a + 1 > max) { b = Math.min(to, (marks.length ? marks[marks.length - 1] : from) + 3); a = Math.max(from, b - max + 1); }
  const row = (n, mark) => `    ${mark ? "→" : " "} ${String(n).padStart(4)} | ${lines[n - 1].replace(/^ {4}/, "").replace(/\s+$/, "").slice(0, 160)}`;
  const out = a > from ? [row(from, false), "           | …"] : [];
  for (let n = a; n <= b; n++) out.push(row(n, marks.includes(n)));
  return out;
}
const commitOf = (out) => { const m = String(out || "").match(/^([0-9a-f]{7,40})\t(\d{4}-\d\d-\d\d)\S*\t([^\t]*)\t(.*)$/m); return m ? { sha: m[1].slice(0, 8), date: m[2], author: m[3], msg: m[4].slice(0, 90) } : null; };
const lastChange = (out) => { const c = commitOf(out); return c ? `last changed ${c.date}, ${c.sha} "${c.msg}" (${c.author})` : null; };

// The lines behind a trace: the function it broke in (the failing line marked), the function that
// called it up to the call (its `if`s are WHEN this happens), when each file last changed, and for
// "Call to undefined method X::m()" whether m exists in X's file today.
async function codeContext(t, { github }) {
  const r = t.request || {};
  const get = (a) => github(a).catch(() => null);
  const und = String(t.message || "").match(/^Call to undefined method ([\w\\]+)::(\w+)\(\)/);
  let file, line, fn, caller = null;
  if (r.thrownAt && /^app\//.test(r.thrownAt)) {
    [file, line] = [r.thrownAt.replace(/:\d+$/, ""), Number(r.thrownAt.split(":").pop())];
    fn = r.calls && r.calls[0] ? fnName(r.calls[0]) : null;
    if (t.frame0 && r.calls && r.calls[1]) caller = { file: t.frame0.file, fn: fnName(r.calls[1]) };
  } else if (t.frame0) [file, line] = [t.frame0.file, t.frame0.line]; // thrown in vendor code: start from the first app frame
  else return null;
  const cls = und ? classFile(und[1]) : null;
  const [src, hist, callSrc, clsSrc, clsHist] = await Promise.all([
    get(["file", "searchie", file]), get(["commits", "searchie", file, "--limit", "1"]),
    caller && caller.file !== file ? get(["file", "searchie", caller.file]) : null,
    cls ? get(["file", "searchie", cls]) : null, cls ? get(["commits", "searchie", cls, "--limit", "1"]) : null,
  ]);
  const lines = sourceOf(src); if (!lines) return null;
  fn = fn || enclosingFn(lines, line);
  const out = [`  code (searchie, default branch; prod ran ${t.build || "a build"} then, so line numbers can differ):`];
  const callsFn = (name) => (l) => new RegExp(`(->|::)${name}\\s*\\(`).test(l) && !isComment(l);
  const cl = caller && sourceOf(caller.file === file ? src : callSrc);
  const cr = cl && fnRange(cl, caller.fn);
  if (cr) out.push(`    ${caller.fn}() in ${caller.file}, up to its call to ${fn}():`, ...excerpt(cl, [cr[0], Math.min(cr[1], (cl.findIndex((l, i) => i >= cr[0] - 1 && callsFn(fn)(l)) + 1) || cr[1])], callsFn(fn), 40));
  const fr = fn && fnRange(lines, fn);
  if (fr) out.push(`    ${fn}() in ${file}, where it broke:`, ...excerpt(lines, fr, und ? callsFn(und[2]) : (_, n) => n === line, 30));
  else out.push(`    ${file}:${line}: ${String(lines[line - 1] || "").trim().slice(0, 160)}`);
  const h = lastChange(hist); if (h) out.push(`    ${file}: ${h}`);
  if (und && cls) {
    const c = sourceOf(clsSrc);
    if (c) {
      const i = c.findIndex((l) => new RegExp(`function\\s+${und[2]}\\s*\\(`).test(l));
      const gone = i < 0 || isComment(c[i]), ch = commitOf(clsHist);
      const state = i < 0 ? "not defined in that file (check its parent class and traits)" : gone ? `commented out (line ${i + 1})` : `defined at line ${i + 1} (so prod ran older or different code)`;
      // The file's last change bounds it: unchanged since then, so it has been this way at least that long. When it was removed isn't known.
      const since = ch && gone ? `; the file is unchanged since ${ch.date} (${ch.sha} "${ch.msg}", ${ch.author}), so it has been this way since at least then (when it was removed isn't known)` : ch ? `; the file ${lastChange(clsHist)}` : "";
      out.push(`    ${und[2]}() in ${cls}: ${state}${since}`);
    }
  }
  return out;
}

// One uuid, a day per query, newest day first, ONE AT A TIME: Loki has answered searches that ran
// at the same time with empty results (2026-10-20: three identical searches at once came back with
// 1, 0 and nothing; one at a time, 10 of 10 found it). An empty newest day is asked once more. A
// day takes 5-13 s (older days up to 18), so no new day starts after `startBy` ms. Found: the
// request's own line, then the 24 h count (Loki) side by side with the code (GitHub). `into` is
// filled as it goes, so a cut-off lookup still shows what it found.
async function lookupTrace(uuid, { loki, github = null, days = Number(process.env.PREFETCH_TRACE_DAYS || 2), startBy = 12000, now = Date.now, into = {} }) {
  const t = Object.assign(into, { uuid });
  const q = `{service_name="laravel"} |= "${uuid}"`, t0 = now();
  const day = (i) => loki(["query", q, "--from", `${(i + 1) * 24}h`, ...(i ? ["--to", `${i * 24}h`] : []), "--limit", "5"]).catch((e) => ({ error: e.message }));
  const outs = [];
  for (let i = 0; i < days && (i === 0 || now() - t0 < startBy); i++) {
    let o = await day(i);
    if (i === 0 && typeof o === "string" && /^# 0 lines/m.test(o)) o = await day(0);
    outs.push(o);
    const hit = typeof o === "string" ? parseTraceHit(o, uuid) : null;
    if (!hit) continue;
    Object.assign(t, hit);
    if (hit.message) {
      const at = Date.parse(hit.ts);
      const near = await loki(["query", '{service_name="laravel"} |= "production.ERROR"', "--from", new Date(at - 2000).toISOString(), "--to", new Date(at + 2000).toISOString(), "--limit", "100"]).catch(() => "");
      t.request = parseRequestLine(near, hit);
      const codeP = github ? codeContext(t, { github }).then((c) => { t.code = c; }, () => {}) : null;
      t.count = parseUserCount(await loki(["count", countQuery(hit.message), "--by", "user", "--from", "24h"]).catch(() => ""));
      await codeP;
    }
    return t;
  }
  const bad = outs.find((o) => typeof o !== "string" || !/^# \d+ lines/m.test(o));
  return Object.assign(t, { missing: true, days: outs.length, error: bad ? lokiWhy(bad) : null });
}
function renderTraces(list) {
  const q = (u) => `loki-ro query '{service_name="laravel"} |= "${u}"'`;
  const L = ["", "ERROR TRACES (loki-ro on Laravel's logs, already run for each searchie-<uuid> in the request; don't run these again). Laravel logs every one with its error and stack, so this IS the error the person hit: lead with it. Sentry only adds counts and first-seen; if Sentry is down, this is enough:"];
  for (const t of list) {
    const id = `searchie-${t.uuid}`;
    if (t.timedOut || (!t.ts && !t.missing)) { L.push(`• ${id}: the lookup wasn't back in time. Run it yourself: ${q(t.uuid)} --from 24h (24 h per call; then --from 48h --to 24h, and so on).`); continue; }
    if (t.missing) { L.push(`• ${id}: Loki returned nothing for it in the last ${t.days * 24} h${t.error ? ` (part of the search failed: ${t.error})` : ""}. Loki has returned empty results for searches that overlap others, so run it once more on its own before concluding it isn't there: ${q(t.uuid)} --from 24h. Older: --from ${(t.days + 1) * 24}h --to ${t.days * 24}h, and further back 24 h at a time (Loki keeps 60+ days); or Sentry.`); continue; }
    L.push(`• ${id} · ${t.ts.slice(0, 19).replace("T", " ")} UTC${t.build ? ` · ${t.build}` : ""}`);
    if (t.message) L.push(`  error: ${t.message.slice(0, 300)}`);
    else if (t.raw) L.push("  log entry:", ...t.raw.split("\n").map((l) => `    ${l}`));
    const r = t.request || {};
    if (r.thrownAt) L.push(`  thrown at: ${r.thrownAt}`);
    if (r.calls && r.calls.length) L.push(`  app calls, innermost first: ${r.calls.join(" ← ")}`);
    else if (t.frame0) L.push(`  first app frame: ${t.frame0.file}:${t.frame0.line} (${t.frame0.fn})`);
    if (t.request) L.push(`  signed in: ${r.userId ? `app user ${r.userId}` : "no app user (no userId on the request's error line)"}`);
    if (t.count) {
      const who = [...t.count.users.map((u) => `user ${u.user} ×${u.n}`), t.count.anonymous ? `not signed in ×${t.count.anonymous}` : null].filter(Boolean).join(", ");
      L.push(`  same error, last 24 h: ${t.count.total}${who ? ` (${who})` : ""}. For 7 days (about 25 s): loki-ro count '${countQuery(t.message)}' --by user --from 7d`);
    } else if (t.message) L.push(`  same error: not counted in time. Run: loki-ro count '${countQuery(t.message)}' --by user --from 24h`);
    if (t.code && t.code.length) L.push(...t.code);
    else if (t.message) L.push("  code: not fetched in time. Read it: github-ro.mjs file searchie <the thrown-at path>, and github-ro.mjs commits searchie <path> --limit 1 for when it last changed.");
  }
  if (list.some((t) => t.message)) L.push("Use this to explain the bug in the required shape: what the code does at that step and the condition (the `if`s above) that sends this customer's request to the failing line; who else (the count) and since when (last changed) only from these facts.");
  return L.join("\n");
}

// The ticket-draft path (runMioVaForTicket) has no prefetch: it gets just the error traces, as its
// own ALREADY LOOKED UP block. Kept per worker, so the review re-run of the same ticket doesn't
// search Loki again; a lookup cut off the first time can finish for the re-run.
const traceRuns = new Map();
async function traceBlock(text, { deps, timeoutMs = Number(process.env.PREFETCH_TRACE_MAX_MS || 25000), log = () => {} } = {}) {
  if (process.env.PREFETCH === "0") return "";
  const ids = traceIds(text); if (!ids.length) return "";
  const key = ids.join(",");
  if (!traceRuns.has(key)) {
    const D = { ...realDeps(), ...(deps || {}) };
    const parts = ids.map((uuid) => ({ uuid }));
    const done = (async () => { for (const p of parts) await lookupTrace(p.uuid, { loki: D.loki, github: D.github, into: p }); })().catch((e) => log(`trace lookup failed: ${e.message}`));
    traceRuns.set(key, { parts, done });
  }
  const { parts, done } = traceRuns.get(key);
  let timer;
  await Promise.race([done, new Promise((r) => { timer = setTimeout(r, timeoutMs); })]);
  clearTimeout(timer);
  log(`trace lookup: ${parts.filter((p) => p.message || p.raw).length} of ${parts.length} found`);
  return ["", "", "--- ALREADY LOOKED UP FOR YOU (by the server, before you started) ---", renderTraces(parts), "--- END OF WHAT WAS LOOKED UP ---"].join("\n");
}

// Pure: the block that goes into the DA's prompt.
function render({ kind, plan, minConfidence, email, accountText, accountError, filesText, jiraText, billingText, historyText, tracesText }) {
  const L = ["", "", "--- ALREADY LOOKED UP FOR YOU (by the server, before you started) ---"];
  if (kind && kind.confidence >= minConfidence && ROWS[kind.type]) {
    L.push(`Investigation type: "${ROWS[kind.type]}" (Jev ${Math.round(kind.confidence * 100)}%). Follow that row of "First batch by investigation type": what's below is done, so start with the rest of the row.`);
  } else if (kind && kind.confidence >= minConfidence) {
    L.push(`Investigation type: none of the set paths (Jev ${Math.round(kind.confidence * 100)}%: integrations, community, email, mobile app and the like). Use the general rules for your first batch.`);
  }
  const why = [billingText && plan && `billing records (Jev ${Math.round(plan.billing * 100)}%)`, historyText && plan && `earlier emails (Jev ${Math.round(plan.history * 100)}%)`].filter(Boolean);
  if (why.length) L.push(`Also fetched because the request needs them: ${why.join(", ")}. Don't fetch these again.`);
  if (email && accountText) L.push(`Account lookup for ${email} is below (lookup.js, already run: don't run it again for this email).`, "", accountText);
  else if (email && accountError) L.push(`The account lookup for ${email} failed (${accountError}); run lookup.js yourself.`);
  for (const t of [tracesText, jiraText, billingText, historyText, filesText]) if (t) L.push(t);
  L.push("--- END OF WHAT WAS LOOKED UP ---");
  return L.join("\n");
}

// Real lookups (injected in tests).
function realDeps() {
  const { execFile } = require("child_process");
  const path = require("path");
  return {
    jira: (key) => new Promise((resolve, reject) => execFile(process.execPath, [path.join(__dirname, "jira.js"), key], { timeout: 12000, maxBuffer: 1 << 20 }, (e, out) => (e && !out ? reject(e) : resolve(String(out || ""))))),
    loki: (args) => new Promise((resolve, reject) => execFile(process.execPath, ["--network-family-autoselection-attempt-timeout=5000", process.env.LOKI_RO || "/Users/brandon/nova-tools/loki-ro.mjs", ...args], { timeout: 30000, maxBuffer: 4 << 20 },
      (e, out, err) => (e && !out ? reject(new Error(String(err || e.message).trim().split("\n").pop().slice(0, 160))) : resolve(String(out || ""))))),
    github: (args) => new Promise((resolve, reject) => execFile(process.execPath, ["--network-family-autoselection-attempt-timeout=5000", process.env.GITHUB_RO || "/Users/brandon/nova-tools/github-ro.mjs", ...args], { timeout: 15000, maxBuffer: 4 << 20 },
      (e, out, err) => (e && !out ? reject(new Error(String(err || e.message).trim().split("\n").pop().slice(0, 160))) : resolve(String(out || ""))))),
    chargebee: () => require("./chargebeeClient").createChargebeeClient(),
    hubspot: () => require("./hubspotClient").createHubspotClient(),
  };
}

// Everything at once, capped at timeoutMs. Returns { kind, plan, email, fastLane, block, ms } or null.
async function prefetch(text, { log = () => {}, timeoutMs = Number(process.env.PREFETCH_MAX_MS || 15000), traceTimeoutMs = Number(process.env.PREFETCH_TRACE_MAX_MS || 25000), decide, nova, lookup, capCheck, deps } = {}) {
  if (process.env.PREFETCH === "0") return null;
  const started = Date.now();
  const D = { ...realDeps(), ...(deps || {}) };
  const L = lookup || require("./lookup");
  const novaRead = nova || L.novaRo;
  const email = customerEmail(text);
  const keys = srchKeys(text);
  const got = {};
  const cut = (k, d) => Number(process.env[k] || d);
  const planP = classify(text, { decide, log, capCheck }).then((p) => { got.plan = p; got.kind = p && p.kind; });
  const acctP = email
    ? L.lookupAccount(email, novaRead ? { nova: novaRead } : {}).then((r) => { got.account = r; got.accountText = L.format(r); }, (e) => { got.accountError = e.message; })
    : Promise.resolve();
  const jiraP = keys.length
    ? Promise.all(keys.map((k) => D.jira(k).then((o) => o.trim().slice(0, 1500), (e) => `${k}: lookup failed (${e.message})`)))
      .then((outs) => { got.jiraText = ["", "JIRA (jira.js, with production deploy status):", ...outs].join("\n"); })
    : Promise.resolve();
  const traces = traceIds(text);
  const traceParts = traces.map((uuid) => ({ uuid })); // filled as the lookups go, so a cut-off one still shows what it found
  got.traces = traceParts;
  const traceP = traces.length
    ? (async () => { for (const part of traceParts) await lookupTrace(part.uuid, { loki: D.loki, github: D.github, into: part }); })() // one Loki search at a time
      .then(() => { got.tracesText = renderTraces(traceParts); }, (e) => log(`prefetch: trace lookup failed: ${e.message}`))
    : Promise.resolve();
  // What the plan asks for, once the plan and the account are both in.
  const followP = Promise.all([planP, acctP]).then(() => {
    const p = got.plan || {};
    const tasks = [];
    if (got.kind && got.kind.type === "files" && got.account && novaRead) {
      tasks.push(recentFiles(got.account, novaRead).then((r) => { got.filesText = renderFiles(r); }, (e) => log(`prefetch: recent files failed: ${e.message}`)));
    }
    const b = got.account && got.account.billing;
    if (p.billing >= cut("PREFETCH_BILLING_MIN", 0.7) && b && b.kind === "one") {
      tasks.push(Promise.resolve().then(() => D.chargebee().recentBilling(b.customer.id)).then((r) => { got.billingText = renderBilling(r); }, (e) => log(`prefetch: billing records failed: ${e.message}`)));
    }
    // A HubSpot ticket fetched into the prompt already carries the contact's other threads.
    if (p.history >= cut("PREFETCH_HISTORY_MIN", 0.8) && email && !/EARLIER EMAILS/.test(text)) {
      tasks.push(Promise.resolve().then(() => D.hubspot().contactHistoryByEmail(email, { limit: 12 })).then((r) => { got.historyText = renderHistory(r); }, (e) => log(`prefetch: email history failed: ${e.message}`)));
    }
    return Promise.all(tasks);
  });
  // An error id gets longer: its answer is the root cause, and searching for it costs the DA far more.
  const cap = traces.length ? Math.max(timeoutMs, traceTimeoutMs) : timeoutMs;
  let timer;
  await Promise.race([Promise.all([followP, jiraP, traceP]), new Promise((r) => { timer = setTimeout(r, cap); })]);
  clearTimeout(timer);
  if (email && !got.accountText && !got.accountError) got.accountError = `not back within ${Math.round(cap / 1000)}s`;
  if (traces.length && !got.tracesText) got.tracesText = renderTraces(traceParts);
  // 0.7: on 49 past requests, 42 of the 44 typed at 0.7+ matched a hand label (2026-10-14).
  const minConfidence = cut("PREFETCH_TYPE_MIN", 0.7);
  if (!got.kind && !email && !got.jiraText && !got.tracesText) return null;
  const ms = Date.now() - started;
  const p = got.plan || {};
  const tracesFound = (got.traces || []).filter((t) => t.message || t.raw).length;
  // The fast lane needs Jev to be sure the record answers it, and the record itself. An error id is never a record question.
  const fastLane = p.lookupOnly >= cut("FAST_LANE_MIN", 0.85) && Boolean(email && got.accountText) && !keys.length && !traces.length;
  const fetched = [got.accountText && "account", got.jiraText && "jira", tracesFound && `${tracesFound} trace${tracesFound > 1 ? "s" : ""}`, got.billingText && "billing", got.historyText && "emails", got.filesText && "files"].filter(Boolean);
  log(`prefetch: type ${got.kind ? `${got.kind.type} ${Math.round(got.kind.confidence * 100)}%` : "unknown"} · plan lookupOnly ${fmtP(p.lookupOnly)} billing ${fmtP(p.billing)} history ${fmtP(p.history)} · fetched ${fetched.join(", ") || "nothing"}${fastLane ? " · FAST LANE" : ""} in ${(ms / 1000).toFixed(1)}s`);
  rememberType(got.kind, p, ms);
  return {
    kind: got.kind || null, plan: got.plan || null, email, ms, fastLane, accountText: got.accountText || null, account: got.account || null, traces: tracesFound,
    block: render({ kind: got.kind, plan: got.plan, minConfidence, email, accountText: got.accountText, accountError: got.accountError, filesText: got.filesText, jiraText: got.jiraText, billingText: got.billingText, historyText: got.historyText, tracesText: got.tracesText }),
  };
}
const fmtP = (x) => (x == null ? "-" : `${Math.round(x * 100)}%`);

// Keep the type and plan with the run's usage row, so speed can be re-measured per type later.
function rememberType(kind, plan, ms) {
  const usageId = Number(process.env.MIODA_USAGE_ID || 0);
  if (!usageId || !kind) return;
  try {
    const path = require("path");
    const store = require("./store").createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
    try { store.setMeta(`itype:uid:${usageId}`, JSON.stringify({ type: kind.type, confidence: kind.confidence, lookupOnly: plan.lookupOnly ?? null, billing: plan.billing ?? null, history: plan.history ?? null, ms })); } finally { store.close(); }
  } catch { /* best effort */ }
}

// A one-line status for the live Slack card.
function statusLine(r) {
  if (!r) return null;
  const t = r.kind && ROWS[r.kind.type] ? ROWS[r.kind.type] : null;
  return `🧭 ${t ? `Looks like: ${t}` : "Type: general"}${r.email ? " · account looked up" : ""}${r.traces ? ` · error trace${r.traces > 1 ? "s" : ""} found in the logs` : ""}`;
}

module.exports = { prefetch, classify, requestState, customerEmail, srchKeys, traceIds, parseTraceHit, parseRequestLine, lookupTrace, renderTraces, parseUserCount, fnRange, excerpt, codeContext, traceBlock, readKind, readPlan, render, renderFiles, renderBilling, renderHistory, recentFiles, statusLine, TYPES, ROWS, QUESTION, PLAN };

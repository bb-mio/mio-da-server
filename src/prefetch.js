// prefetch — the investigation type and the first lookups, done by the server before the
// DA starts (Brandon, 2026-10-14: "Add the Jev identifier").
//
// Jev names the investigation type in one call (about 1 s), using the rows of "First batch
// by investigation type" in desk/, engineer/ and mio-va/CLAUDE.md. At the same time the
// account lookup (src/lookup.js) runs for the customer email the request names: it fed the
// answer in 41-78% of runs, whatever the type. For an upload or import ticket, the owner's
// most recent files and their processing status come too. The DA gets all of it in its
// prompt and starts from the rest of that row instead of from scratch.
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

// Pure: Jev's answer → { type, confidence, probs }.
function readKind(answers) {
  const k = answers && answers.kind;
  if (!k || !k.choice || !TYPES[k.choice]) return null;
  const probs = k.probabilities || {};
  return { type: k.choice, confidence: Number(probs[k.choice] ?? k.confidence ?? 0), probs };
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
    return readKind(await decide(requestState(text), { kind: { type: "choice", instructions: QUESTION, criteria: TYPES } }, { log }));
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

// Pure: the block that goes into the DA's prompt.
function render({ kind, minConfidence, email, accountText, accountError, filesText }) {
  const L = ["", "", "--- ALREADY LOOKED UP FOR YOU (by the server, before you started) ---"];
  if (kind && kind.confidence >= minConfidence && ROWS[kind.type]) {
    L.push(`Investigation type: "${ROWS[kind.type]}" (Jev ${Math.round(kind.confidence * 100)}%). Follow that row of "First batch by investigation type": the account lookup below is done, so start with the rest of the row.`);
  } else if (kind && kind.confidence >= minConfidence) {
    L.push(`Investigation type: none of the set paths (Jev ${Math.round(kind.confidence * 100)}%: integrations, community, email, mobile app and the like). Use the general rules for your first batch.`);
  }
  if (email && accountText) L.push(`Account lookup for ${email} is below (lookup.js, already run: don't run it again for this email).`, "", accountText);
  else if (email && accountError) L.push(`The account lookup for ${email} failed (${accountError}); run lookup.js yourself.`);
  if (filesText) L.push(filesText);
  L.push("--- END OF WHAT WAS LOOKED UP ---");
  return L.join("\n");
}

// Everything at once, capped at timeoutMs. Returns { kind, email, block, ms } or null.
async function prefetch(text, { log = () => {}, timeoutMs = Number(process.env.PREFETCH_MAX_MS || 15000), decide, nova, lookup, capCheck } = {}) {
  if (process.env.PREFETCH === "0") return null;
  const started = Date.now();
  const L = lookup || require("./lookup");
  const novaRead = nova || L.novaRo;
  const email = customerEmail(text);
  const got = {};
  const kindP = classify(text, { decide, log, capCheck }).then((k) => { got.kind = k; });
  const acctP = email
    ? L.lookupAccount(email, novaRead ? { nova: novaRead } : {}).then((r) => { got.account = r; got.accountText = L.format(r); }, (e) => { got.accountError = e.message; })
    : Promise.resolve();
  const filesP = Promise.all([kindP, acctP]).then(async () => {
    if (!got.kind || got.kind.type !== "files" || !got.account || !novaRead) return;
    got.filesText = renderFiles(await recentFiles(got.account, novaRead));
  }).catch((e) => log(`prefetch: recent files failed: ${e.message}`));
  let timer;
  await Promise.race([filesP, new Promise((r) => { timer = setTimeout(r, timeoutMs); })]);
  clearTimeout(timer);
  if (email && !got.accountText && !got.accountError) got.accountError = `not back within ${Math.round(timeoutMs / 1000)}s`;
  // 0.7: on 49 past requests, 42 of the 44 typed at 0.7+ matched a hand label (2026-10-14).
  const minConfidence = Number(process.env.PREFETCH_TYPE_MIN || 0.7);
  if (!got.kind && !email) return null;
  const ms = Date.now() - started;
  log(`prefetch: type ${got.kind ? `${got.kind.type} ${Math.round(got.kind.confidence * 100)}%` : "unknown"}${email ? `, account ${got.accountText ? "looked up" : "failed"}` : ", no customer email"}${got.filesText ? ", recent files" : ""} in ${(ms / 1000).toFixed(1)}s`);
  rememberType(got.kind, ms);
  return { kind: got.kind || null, email, ms, block: render({ kind: got.kind, minConfidence, email, accountText: got.accountText, accountError: got.accountError, filesText: got.filesText }) };
}

// Keep the type with the run's usage row, so speed can be re-measured per type later.
function rememberType(kind, ms) {
  const usageId = Number(process.env.MIODA_USAGE_ID || 0);
  if (!usageId || !kind) return;
  try {
    const path = require("path");
    const store = require("./store").createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
    try { store.setMeta(`itype:uid:${usageId}`, JSON.stringify({ type: kind.type, confidence: kind.confidence, ms })); } finally { store.close(); }
  } catch { /* best effort */ }
}

// A one-line status for the live Slack card.
function statusLine(r) {
  if (!r) return null;
  const t = r.kind && ROWS[r.kind.type] ? ROWS[r.kind.type] : null;
  return `🧭 ${t ? `Looks like: ${t}` : "Type: general"}${r.email ? " · account looked up" : ""}`;
}

module.exports = { prefetch, classify, requestState, customerEmail, readKind, render, renderFiles, recentFiles, statusLine, TYPES, ROWS, QUESTION };

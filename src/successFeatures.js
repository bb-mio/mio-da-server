"use strict";
// successFeatures: how far a customer got into the features their plan includes, for a Success escalation (Brandon,
// 2026-11-26: "add information if they have used any automations, zapier, webhooks, segmentation, or other features
// available to their plan - we want to know the extents of their usage rather than a surface level").
//
// Their setup is read the way they see it: nova-tools/owner-read.mjs signs the shared Nova session in as the team's
// owner, runs allowlisted GETs only, signs back out and verifies it, under the session lock, and logs every run to
// owner-read-audit.log (Brandon chose this over Loki, HubSpot and the public API, 2026-11-26: the HubSpot usage fields
// stopped syncing in Nov 2025, the public API shows pages only). It runs once per card, when someone clicks Escalate.
// SUCCESS_FEATURES=off skips it.
//   What the plan includes: the Chargebee subscription's entitlements (read-only, through the billing vault).
// Only counts, kinds, dates and hub titles (already on the card) leave this file: never member names, emails, URLs or secrets. owner-read already
// redacts secrets before writing its files, and the files are deleted here as soon as they're counted.
const { execFile } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");

const OWNER_READ = process.env.OWNER_READ || "/Users/brandon/nova-tools/owner-read.mjs";
const NODE = process.env.NOVA_NODE || "/usr/local/bin/node";
const MAX_HUBS = 4, PAGES = 3;
// Paths are relative to /api/internal/v2; {hub} runs once per hub. All are in owner-read's allowlist.
const GETS = [
  "hubs/{hub}?include=esp", // custom email host (is it on, is it failing), hub switcher, mobile app
  "hubs/{hub}/attributes", // the questions a hub asks its members (onboarding / profile)
  "hubs/{hub}/discussion-category", // community spaces
  "hubs/{hub}/email-templates", // the hub's own emails
  "segments?limit=100",
  "webhooks?limit=100",
  "data/attributes?limit=100",
  "achievements?limit=100",
  "playlists?limit=100",
  "team-invitations?limit=100",
  "audience/imports?limit=100",
  "connections",
  "widgets",
];

const on = () => !/^(off|0|false|no)$/i.test(String(process.env.SUCCESS_FEATURES || "on"));
// API times are ISO with microseconds ("2026-08-12T14:38:39.000000Z"); Date.parse wants at most milliseconds.
const ts = (v) => { if (!v) return null; const t = Date.parse(String(v).replace(/(\.\d{3})\d+/, "$1")); return Number.isFinite(t) ? t : null; };
const latest = (rows, ...keys) => rows.reduce((m, r) => Math.max(m, ...keys.map((k) => ts(r[k]) || 0)), 0) || null;
const count = (rows, f) => rows.filter(f).length;

// The kind of place a webhook sends to, from its host only (the path of a Zapier hook is a secret of sorts).
function hookKind(url) {
  let h = "";
  try { h = new URL(String(url)).host.toLowerCase(); } catch { return "other"; }
  if (/(^|\.)zapier\.com$/.test(h)) return "zapier";
  if (/(^|\.)make\.com$|integromat/.test(h)) return "make";
  if (/pabbly/.test(h)) return "pabbly";
  if (/n8n/.test(h)) return "n8n";
  return "other";
}
// Webhook event names grouped into what a Success reader recognises.
function eventGroup(e) {
  const n = String(e || "");
  if (/^segment\./.test(n)) return "segment changes";
  if (/onboarding/.test(n)) return "onboarding done";
  if (/^audience\.activity|activity/.test(n)) return "member activity";
  if (/^(hub\.)?audience\./.test(n)) return "member updates";
  if (/purchase|payment|subscription|price/.test(n)) return "purchases";
  return n.replace(/[._]/g, " ");
}
const SOURCE_NAMES = { zoom: "Zoom", youtube: "YouTube", dropbox: "Dropbox", googledrive: "Google Drive", "googledrive-old": "Google Drive", graph: "OneDrive", onedrive: "OneDrive", vimeo: "Vimeo", wistia: "Wistia", podcast: "Podcast", facebook: "Facebook", instagram: "Instagram", tiktok: "TikTok", convertkit: "Kit", kit: "Kit", obvio: "Obvio" };

// What each read is called on the card when it fails.
const LABEL = { "hubs/{hub}?include=esp": "hub settings", "hubs/{hub}/attributes": "onboarding questions", "hubs/{hub}/discussion-category": "spaces", "hubs/{hub}/email-templates": "hub emails", "segments?limit=100": "segments", "webhooks?limit=100": "webhooks", "data/attributes?limit=100": "attributes", "achievements?limit=100": "achievements", "playlists?limit=100": "playlists", "team-invitations?limit=100": "team seats", "audience/imports?limit=100": "imports", connections: "import sources", widgets: "widgets" };

// owner-read's output → counts. `load(file)` returns a saved read ({ data, total }).
function summarize(res, load) {
  const errors = [];
  const one = (p, hub = null) => {
    const r = (res.reads || []).find((x) => x.path === p && (!hub || x.hub === hub));
    const j = r && !r.error ? load(r.file) : null; // a read that failed, or whose file can't be loaded, is named, never zero
    if (!j) { if (!errors.includes(LABEL[p] || p)) errors.push(LABEL[p] || p); return null; }
    const rows = Array.isArray(j.data) ? j.data : null;
    return { rows: rows || [], obj: rows ? null : j.data, total: j.total != null ? Number(j.total) : rows ? rows.length : null, more: Boolean(r.truncated) };
  };
  const hubs = (res.hubs || [res.hub]).filter((h) => h && h.readable !== false);
  const perHub = (p) => hubs.map((h) => ({ h, r: one(p, res.hubs ? h.hash : null) })).filter((x) => x.r);
  const out = { hubs: hubs.length, skippedHubs: (res.hubs || []).filter((h) => !h.readable).length };

  const seg = one("segments?limit=100");
  if (seg) {
    const conds = seg.rows.flatMap((s) => (s.groups || []).flatMap((g) => (g.conditions || []).map((c) => String(c.condition || ""))));
    const kinds = new Set(conds.map((c) => (/^\d+$/.test(c) ? "member attributes" : c === "tags" ? "tags" : c === "date_registered" ? "signup date (drip)" : c === "plans" ? "paid plans" : /^date_last_seen|activity/.test(c) ? "activity" : c === "achievements" ? "achievements" : c === "email" ? "email" : c.replace(/_/g, " "))));
    out.segments = { count: seg.total, more: seg.more, withMembers: count(seg.rows, (s) => Number(s.audiences_count) > 0), rules: [...kinds], drip: count(seg.rows, (s) => (s.groups || []).some((g) => (g.conditions || []).some((c) => c.condition === "date_registered"))), last: latest(seg.rows, "created_at", "updated_at") };
  }
  const wh = one("webhooks?limit=100");
  if (wh) {
    const z = wh.rows.filter((w) => hookKind(w.url) === "zapier"), o = wh.rows.filter((w) => hookKind(w.url) !== "zapier");
    const groups = [...new Set(o.flatMap((w) => (w.events || []).map((e) => eventGroup(e.event || e.name || e.type))))];
    const kinds = o.reduce((m, w) => { const k = hookKind(w.url); m[k] = (m[k] || 0) + 1; return m; }, {});
    out.zapier = { count: z.length, on: count(z, (w) => w.enabled), last: latest(z, "created_at") };
    out.webhooks = { count: o.length, on: count(o, (w) => w.enabled), to: kinds, events: groups, last: latest(o, "created_at") };
  }
  const at = one("data/attributes?limit=100");
  if (at) out.attributes = { count: at.total, last: latest(at.rows, "created_at") };
  const ach = one("achievements?limit=100");
  if (ach) out.achievements = { count: ach.total, on: count(ach.rows, (a) => a.enabled), more: ach.more };
  const pl = one("playlists?limit=100");
  if (pl) out.playlists = { count: pl.total, read: pl.rows.length, scheduled: count(pl.rows, (p) => p.scheduled_at), locked: count(pl.rows, (p) => (p.segments || []).length) };
  const tm = one("team-invitations?limit=100");
  if (tm) out.seats = { count: count(tm.rows, (t) => t.status !== "pending"), pending: count(tm.rows, (t) => t.status === "pending"), active30: count(tm.rows, (t) => t.status !== "pending" && ts(t.last_seen_at) && Date.now() - ts(t.last_seen_at) < 30 * 864e5) };
  const im = one("audience/imports?limit=100");
  if (im) out.imports = { count: im.total, failed: count(im.rows, (i) => /fail/i.test(i.status || "")), last: latest(im.rows, "created_at") };
  const cn = one("connections");
  if (cn) {
    const types = cn.rows.map((c) => String(c.type || "").toLowerCase());
    out.sources = [...new Set(types.map((t) => SOURCE_NAMES[t]).filter(Boolean))].filter((n) => n !== "Kit");
    out.kit = types.some((t) => t === "convertkit" || t === "kit");
    out.zapierApp = types.includes("zapier");
  }
  const wd = one("widgets");
  if (wd) out.widgets = { count: wd.total };

  const hd = perHub("hubs/{hub}?include=esp");
  if (hd.length) {
    out.emailHost = hd.map(({ h, r }) => { const e = r.obj && r.obj.esp; const set = Boolean(e && (e.mail_host || e.is_enabled)); return { hub: h.title || null, set, enabled: Boolean(e && e.is_enabled), failingSince: e && ts(e.credentials_failed_at) }; });
    out.switcher = count(hd, ({ r }) => r.obj && (r.obj.hub_switchers || []).length);
    out.mobileApp = count(hd, ({ r }) => r.obj && r.obj.has_mobile_app);
  }
  const qs = perHub("hubs/{hub}/attributes");
  if (qs.length) out.questions = { count: qs.reduce((s, { r }) => s + (r.total || 0), 0), hubs: count(qs, ({ r }) => r.total > 0) };
  const sp = perHub("hubs/{hub}/discussion-category");
  if (sp.length) { const all = sp.flatMap(({ r }) => r.rows); out.spaces = { count: all.length, made: count(all, (s) => !s.is_default), secret: count(all, (s) => s.access_level === "secret"), locked: count(all, (s) => s.segment_id) }; }
  const et = perHub("hubs/{hub}/email-templates");
  if (et.length) out.emails = { count: et.reduce((s, { r }) => s + (r.total || r.rows.length || 0), 0) };
  out.errors = errors;
  return out;
}

// What the plan includes: Chargebee entitlement name → value ("true", "5", "Unlimited"); off ones dropped.
function planFeatures(list) {
  if (!Array.isArray(list)) return null;
  const m = {};
  for (const x of list) {
    const e = x.subscription_entitlement || x;
    const v = String(e.value == null ? "" : e.value);
    if (e.is_enabled === false || /^(false|0)$/i.test(v)) continue;
    m[String(e.feature_name || e.name || "").toLowerCase()] = v;
  }
  return m;
}

// A short reason an owner read failed, for the card (never the raw error, which can carry an id or a path).
function reasonOf(msg) {
  const m = String(msg || "");
  // First: a sign-out that didn't verify is the serious case (its message also names novaReauth).
  if (/still impersonating|LEAVE-FAILED/i.test(m)) return "the sign-out check failed (Nova needs a re-login)";
  if (/isn't readable as its owner/.test(m)) return "their account is switched to another team";
  if (/different teams|another owner/.test(m)) return "their hubs are on different accounts";
  if (/session (expired|stuck)|novaReauth|Unauthenticated|HTTP 401/i.test(m)) return "the Nova sign-in had expired";
  if (/lock|busy|try again/i.test(m)) return "Nova was busy";
  if (/timed? ?out|ETIMEDOUT|killed/i.test(m)) return "it took too long";
  return "the lookup failed";
}

function runOwnerRead(hubIds, dir, { timeoutMs = 100000 } = {}) {
  const args = [OWNER_READ, ...hubIds.flatMap((h) => ["--hub", String(h)]), ...GETS.flatMap((g) => ["--get", g]), "--pages", String(PAGES), "--out", dir, "--i-am-authorized"];
  return new Promise((resolve) => execFile(NODE, args, { maxBuffer: 1 << 22, timeout: timeoutMs }, (err, out) => {
    try { const j = JSON.parse(String(out || "").trim().split("\n").filter(Boolean).pop()); if (j) return resolve(j); } catch {}
    resolve({ ok: false, error: err && err.killed ? "timed out" : (err && err.message) || "no reply" });
  }));
}

// team: a usage team ({ id, name, hubs: [{ id, title, trashed }] }). Never throws: { ok: false, reason } instead.
async function featureFacts({ team }, { run = runOwnerRead, tmp = os.tmpdir() } = {}) {
  if (!on()) return { ok: false, off: true, reason: "switched off (SUCCESS_FEATURES=off)" };
  const hubs = ((team && team.hubs) || []).filter((h) => !h.trashed && h.id).slice(0, MAX_HUBS);
  if (!hubs.length) return { ok: false, reason: "no live hub to read" };
  const dir = fs.mkdtempSync(path.join(tmp, "succ-features-"));
  try {
    const res = await run(hubs.map((h) => h.id), dir);
    if (!res || !res.ok) return { ok: false, reason: reasonOf(res && res.error), error: String((res && res.error) || "no reply").slice(0, 300) }; // error: for the log, never the card
    const load = (file) => { try { return path.dirname(path.resolve(file)) === path.resolve(dir) ? JSON.parse(fs.readFileSync(file, "utf8")) : null; } catch { return null; } };
    const titles = new Map(hubs.map((h) => [String(h.id), h.title]));
    for (const h of res.hubs || []) h.title = titles.get(String(h.id)) || h.title || null;
    return { ok: true, team: team.name || null, seconds: res.seconds || null, ...summarize(res, load) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = { featureFacts, summarize, planFeatures, reasonOf, hookKind, eventGroup, GETS, on };

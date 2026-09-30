// zapierPolicy — what the DA may call through the Zapier MCP (Brandon, 2026-09-30).
// The Zapier account's Membership.io app has 9 connections: 2 are the test
// account (team+scraper, test team 86888) and 7 are Brandon's real brandon.b@
// accounts that run his live Zaps. The MCP has no default connection, so every
// app call is pinned to an allowed connection here: the DA can't name another.
// Apps without a pin are refused outright.
const BLOCKED = new Set([
  "enable_zapier_action", "disable_zapier_action", "auto_provision_mcp", "manage_zapier_connections",
  "write_code_action", "create_zapier_skill", "update_zapier_skill", "delete_zapier_skill", "send_feedback",
]);
const WRITE = "execute_zapier_write_action";
const READ = "execute_zapier_read_action";

// selected_api -> allowed connection ids (the first is the default). Add apps via
// ZAPIER_PINS='{"GoogleFormsCLIAPI":["123"]}' once their test connection is known.
const DEFAULT_PINS = { SearchieCLIAPI: ["66597108", "66597109"] };

function parsePins(json) {
  if (!json) return { ...DEFAULT_PINS };
  const extra = JSON.parse(json);
  const out = { ...DEFAULT_PINS };
  for (const [api, ids] of Object.entries(extra)) out[api] = [].concat(ids).map(String);
  return out;
}

// Within a pinned account, the only Google Forms the DA may touch (team@ also owns
// real forms with real responses). Override with ZAPIER_FORM_IDS='["id1","id2"]'.
const DEFAULT_FORM_IDS = ["1Z9zqQILFLYMuneb4U34PeO3HRdJwtx4pFWiXKhgYRCw"];
const parseFormIds = (json) => (json ? [].concat(JSON.parse(json)).map(String) : [...DEFAULT_FORM_IDS]);

// Google Forms calls must name an allowed form: a raw API URL (/forms/<id>) or a
// `form` field. Nothing else in team@'s Drive is reachable.
function formRefusal(args, formIds) {
  const p = args.params || {};
  const ids = [...String(p.url || "").matchAll(/\/forms\/([A-Za-z0-9_-]{20,})/g)].map((m) => m[1]);
  if (p.form) ids.push(String(p.form));
  if (p.url && !ids.length) return `raw Google Forms requests must target a specific allowed form (${formIds.join(", ")})`;
  if (!ids.length && /_raw_request$/.test(String(args.action || ""))) return "raw Google Forms requests need a form URL";
  const bad = ids.filter((id) => !formIds.includes(id));
  return bad.length ? `form ${bad.join(", ")} is not a DA test form (allowed: ${formIds.join(", ")})` : null;
}

// { ok: true, args } (args with the pinned connection filled in) or { ok: false, why }.
function decideCall(name, args = {}, { writes = false, pins = DEFAULT_PINS, formIds = DEFAULT_FORM_IDS } = {}) {
  if (BLOCKED.has(name)) return { ok: false, why: `${name} is not available to the DA` };
  if (name === WRITE && !writes) return { ok: false, why: "this run is read-only" };
  if (name !== WRITE && name !== READ) return { ok: true, args };
  const api = String(args.selected_api || "");
  const allowed = pins[api];
  if (!allowed || !allowed.length) return { ok: false, why: `${api || "this app"} has no test connection pinned for the DA` };
  if (args.connection_id != null && !allowed.includes(String(args.connection_id))) {
    return { ok: false, why: `connection ${args.connection_id} is not a test connection for ${api} (allowed: ${allowed.join(", ")})` };
  }
  if (api === "GoogleFormsCLIAPI") { const why = formRefusal(args, formIds); if (why) return { ok: false, why }; }
  return { ok: true, args: { ...args, connection_id: String(args.connection_id != null ? args.connection_id : allowed[0]) } };
}

module.exports = { decideCall, parsePins, parseFormIds, BLOCKED, WRITE, READ, DEFAULT_PINS, DEFAULT_FORM_IDS };

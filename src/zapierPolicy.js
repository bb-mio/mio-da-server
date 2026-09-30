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

// Within a pinned Google account, the only files the DA may touch (team@ also owns
// real forms and sheets with real data). Every Google Forms / Sheets call must name
// an allowed file: in a raw API URL or a file field. Overrides: ZAPIER_FORM_IDS,
// ZAPIER_SHEET_IDS (JSON arrays).
const DEFAULT_FORM_IDS = ["1Z9zqQILFLYMuneb4U34PeO3HRdJwtx4pFWiXKhgYRCw"];
const DEFAULT_SHEET_IDS = ["1GQRd4K_UdqjLOevK5udjvWC3bpZy41upb1etTNYme0w"]; // the test form's linked responses sheet
const parseFormIds = (json) => (json ? [].concat(JSON.parse(json)).map(String) : [...DEFAULT_FORM_IDS]);
const parseSheetIds = (json) => (json ? [].concat(JSON.parse(json)).map(String) : [...DEFAULT_SHEET_IDS]);

const FILE_RULES = {
  GoogleFormsCLIAPI: { kind: "form", url: /\/forms\/([A-Za-z0-9_-]{20,})/g, fields: ["form", "form_id", "formId"] },
  GoogleSheetsV2CLIAPI: { kind: "spreadsheet", url: /\/spreadsheets\/(?:d\/)?([A-Za-z0-9_-]{20,})/g, fields: ["spreadsheet", "spreadsheet_id", "spreadsheetId"] },
};

function fileRefusal(api, args, allowed) {
  const rule = FILE_RULES[api];
  if (!rule) return null;
  const p = args.params || {};
  const ids = [...String(p.url || "").matchAll(rule.url)].map((m) => m[1]);
  for (const f of rule.fields) if (p[f]) ids.push(String(p[f]));
  if (!ids.length) return `${api} calls must name the DA's test ${rule.kind} (${allowed.join(", ")})`;
  const bad = ids.filter((id) => !allowed.includes(id));
  return bad.length ? `${rule.kind} ${bad.join(", ")} is not a DA test ${rule.kind} (allowed: ${allowed.join(", ")})` : null;
}

// { ok: true, args } (args with the pinned connection filled in) or { ok: false, why }.
function decideCall(name, args = {}, { writes = false, pins = DEFAULT_PINS, formIds = DEFAULT_FORM_IDS, sheetIds = DEFAULT_SHEET_IDS } = {}) {
  if (BLOCKED.has(name)) return { ok: false, why: `${name} is not available to the DA` };
  if (name === WRITE && !writes) return { ok: false, why: "this run is read-only" };
  if (name !== WRITE && name !== READ) return { ok: true, args };
  const api = String(args.selected_api || "");
  const allowed = pins[api];
  if (!allowed || !allowed.length) return { ok: false, why: `${api || "this app"} has no test connection pinned for the DA` };
  if (args.connection_id != null && !allowed.includes(String(args.connection_id))) {
    return { ok: false, why: `connection ${args.connection_id} is not a test connection for ${api} (allowed: ${allowed.join(", ")})` };
  }
  const files = api === "GoogleFormsCLIAPI" ? formIds : api === "GoogleSheetsV2CLIAPI" ? sheetIds : null;
  if (files) { const why = fileRefusal(api, args, files); if (why) return { ok: false, why }; }
  return { ok: true, args: { ...args, connection_id: String(args.connection_id != null ? args.connection_id : allowed[0]) } };
}

module.exports = { decideCall, parsePins, parseFormIds, parseSheetIds, BLOCKED, WRITE, READ, DEFAULT_PINS, DEFAULT_FORM_IDS, DEFAULT_SHEET_IDS };

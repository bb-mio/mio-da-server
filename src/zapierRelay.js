// zapierRelay — a stdio MCP server that sits between the DA's Claude and the
// Zapier MCP (mcp.zapier.com). It forwards everything except what zapierPolicy
// refuses, pins every app call to a test connection, hides blocked tools (and the
// write tool on read-only runs), and logs each call without its field values.
// Started per run by zapierMcp.js; env: ZAPIER_MCP_URL, ZAPIER_RELAY_WRITES=1|0,
// ZAPIER_PINS (optional JSON), ZAPIER_RELAY_LOG (optional audit file).
const fs = require("fs");
const readline = require("readline");
const { decideCall, parsePins, parseFormIds, parseSheetIds, BLOCKED, WRITE } = require("./zapierPolicy");

function createUpstream(url, fetchImpl = fetch) {
  let session = null, id = 0, ready = null;
  async function rpc(method, params, notify = false) {
    const body = notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: ++id, method, params };
    const r = await fetchImpl(url, { method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session } : {}) } });
    const sid = r.headers.get("mcp-session-id");
    if (sid) session = sid;
    const text = await r.text();
    if (notify) return null;
    if (!r.ok) throw new Error(`upstream ${method} HTTP ${r.status}`);
    if ((r.headers.get("content-type") || "").includes("text/event-stream")) {
      const msgs = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => { try { return JSON.parse(l.slice(5)); } catch { return null; } }).filter(Boolean);
      return msgs.find((m) => m.id === body.id) || msgs.pop();
    }
    return JSON.parse(text);
  }
  const init = () => (ready = ready || (async () => {
    const r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mio-da-zapier-relay", version: "1.0" } });
    await rpc("notifications/initialized", {}, true);
    return r && r.result;
  })());
  return { init, rpc };
}

function createRelay({ upstream, writes, pins, formIds, sheetIds, log = () => {} }) {
  const hidden = (name) => BLOCKED.has(name) || (!writes && name === WRITE);
  return async function handle(msg) {
    const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
    if (msg.id === undefined) return null; // notifications need no answer
    try {
      if (msg.method === "initialize") {
        const up = await upstream.init();
        return reply({ protocolVersion: (msg.params && msg.params.protocolVersion) || "2025-06-18", capabilities: { tools: {} },
          serverInfo: { name: "zapier-relay", version: "1.0" }, ...(up && up.instructions ? { instructions: up.instructions } : {}) });
      }
      if (msg.method === "ping") return reply({});
      if (msg.method === "tools/list") {
        await upstream.init();
        const r = await upstream.rpc("tools/list", msg.params || {});
        return reply({ ...r.result, tools: (r.result.tools || []).filter((t) => !hidden(t.name)) });
      }
      if (msg.method === "tools/call") {
        const { name, arguments: args } = msg.params || {};
        const d = decideCall(name, args || {}, { writes, pins, ...(formIds ? { formIds } : {}), ...(sheetIds ? { sheetIds } : {}) });
        const app = (args && args.selected_api) || "";
        if (!d.ok) {
          log({ tool: name, app, action: args && args.action, blocked: d.why });
          return reply({ content: [{ type: "text", text: `Refused by the DA's Zapier safety relay: ${d.why}.` }], isError: true });
        }
        await upstream.init();
        const r = await upstream.rpc("tools/call", { name, arguments: d.args });
        log({ tool: name, app, action: d.args.action, connection: d.args.connection_id, ok: !(r.result && r.result.isError) });
        return r.error ? fail(r.error.code || -32000, r.error.message) : reply(r.result);
      }
      return fail(-32601, `method not found: ${msg.method}`);
    } catch (e) {
      return fail(-32000, String(e.message).replace(/token=[^&\s"]+/g, "token=<redacted>"));
    }
  };
}

if (require.main === module) {
  const url = process.env.ZAPIER_MCP_URL;
  if (!url) { process.stderr.write("zapier-relay: ZAPIER_MCP_URL missing\n"); process.exit(1); }
  const logFile = process.env.ZAPIER_RELAY_LOG;
  const log = (entry) => { if (logFile) { try { fs.appendFileSync(logFile, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 }); } catch {} } };
  const handle = createRelay({ upstream: createUpstream(url), writes: process.env.ZAPIER_RELAY_WRITES === "1", pins: parsePins(process.env.ZAPIER_PINS), formIds: parseFormIds(process.env.ZAPIER_FORM_IDS), sheetIds: parseSheetIds(process.env.ZAPIER_SHEET_IDS), log });
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const out = await handle(msg);
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
  });
}

module.exports = { createRelay, createUpstream };

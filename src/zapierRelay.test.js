const test = require("node:test");
const assert = require("node:assert");
const { decideCall, parsePins } = require("./zapierPolicy");
const { createRelay } = require("./zapierRelay");

const BRANDON_REAL = "51746979"; // a brandon.b@ Membership.io connection (runs 24 live Zaps)

test("policy: Membership.io calls are pinned to the test connection; real accounts refused", () => {
  const w = decideCall("execute_zapier_write_action", { selected_api: "SearchieCLIAPI", action: "add_audience_tag", params: {} }, { writes: true });
  assert.equal(w.ok, true);
  assert.equal(w.args.connection_id, "66597108"); // filled in when the DA doesn't name one
  assert.equal(decideCall("execute_zapier_write_action", { selected_api: "SearchieCLIAPI", connection_id: "66597109" }, { writes: true }).ok, true);
  const bad = decideCall("execute_zapier_write_action", { selected_api: "SearchieCLIAPI", connection_id: BRANDON_REAL }, { writes: true });
  assert.equal(bad.ok, false);
  assert.match(bad.why, /not a test connection/);
  assert.equal(decideCall("execute_zapier_read_action", { selected_api: "SearchieCLIAPI", connection_id: BRANDON_REAL }).ok, false); // reads too
});

test("policy: read-only runs refuse writes; unpinned apps refused; blocked tools refused; the rest pass", () => {
  assert.match(decideCall("execute_zapier_write_action", { selected_api: "SearchieCLIAPI" }, { writes: false }).why, /read-only/);
  assert.match(decideCall("execute_zapier_read_action", { selected_api: "GoogleDocsV2CLIAPI" }).why, /no test connection pinned/);
  assert.equal(decideCall("enable_zapier_action", {}, { writes: true }).ok, false);
  assert.equal(decideCall("inspect_zapier_actions", { selected_api: "SearchieCLIAPI" }).ok, true);
  const pins = parsePins('{"GoogleFormsCLIAPI":"777"}');
  assert.deepEqual(pins.GoogleFormsCLIAPI, ["777"]);
  assert.deepEqual(pins.SearchieCLIAPI, ["66597108", "66597109"]); // defaults kept
  assert.equal(decideCall("execute_zapier_read_action", { selected_api: "GoogleFormsCLIAPI", params: { form: "1Z9zqQILFLYMuneb4U34PeO3HRdJwtx4pFWiXKhgYRCw" } }, { pins }).args.connection_id, "777");
});

function fakeUpstream() {
  const calls = [];
  const tools = ["inspect_zapier_actions", "execute_zapier_read_action", "execute_zapier_write_action", "enable_zapier_action", "write_code_action"].map((name) => ({ name }));
  return {
    calls,
    init: async () => ({ instructions: "hi" }),
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (method === "tools/list") return { result: { tools } };
      return { result: { content: [{ type: "text", text: "done" }] } };
    },
  };
}

test("relay: hides blocked tools (and the write tool on read-only runs)", async () => {
  const names = async (writes) => (await createRelay({ upstream: fakeUpstream(), writes, pins: parsePins() })({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.map((t) => t.name);
  assert.deepEqual(await names(false), ["inspect_zapier_actions", "execute_zapier_read_action"]);
  assert.deepEqual(await names(true), ["inspect_zapier_actions", "execute_zapier_read_action", "execute_zapier_write_action"]);
});

test("relay: forwards allowed calls with the pinned connection; refuses the rest without reaching Zapier; logs both", async () => {
  const up = fakeUpstream(), logs = [];
  const handle = createRelay({ upstream: up, writes: true, pins: parsePins(), log: (e) => logs.push(e) });
  const ok = await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "execute_zapier_write_action", arguments: { selected_api: "SearchieCLIAPI", action: "add_audience_tag", params: { tags: "x" } } } });
  assert.equal(ok.result.content[0].text, "done");
  assert.equal(up.calls.at(-1).params.arguments.connection_id, "66597108");
  const before = up.calls.length;
  const no = await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "execute_zapier_write_action", arguments: { selected_api: "SearchieCLIAPI", connection_id: BRANDON_REAL } } });
  assert.equal(no.result.isError, true);
  assert.match(no.result.content[0].text, /safety relay/);
  assert.equal(up.calls.length, before); // never forwarded
  assert.deepEqual(logs.map((l) => (l.blocked ? "blocked" : "ok")), ["ok", "blocked"]);
  assert.ok(!JSON.stringify(logs).includes('"x"')); // field values aren't logged
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
});

test("policy: Google Forms calls may only touch the DA test form", () => {
  const pins = parsePins('{"GoogleFormsCLIAPI":["66597132"]}');
  const TEST = "1Z9zqQILFLYMuneb4U34PeO3HRdJwtx4pFWiXKhgYRCw", OTHER = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-real";
  const raw = (url, method) => ({ selected_api: "GoogleFormsCLIAPI", action: "_zap_raw_request", params: { url, ...(method ? { method } : {}) } });
  assert.equal(decideCall("execute_zapier_read_action", raw(`https://forms.googleapis.com/v1/forms/${TEST}`), { pins }).ok, true);
  assert.equal(decideCall("execute_zapier_write_action", raw(`https://forms.googleapis.com/v1/forms/${TEST}:batchUpdate`, "POST"), { pins, writes: true }).ok, true);
  assert.match(decideCall("execute_zapier_read_action", raw(`https://forms.googleapis.com/v1/forms/${OTHER}/responses`), { pins }).why, /not a DA test form/);
  assert.match(decideCall("execute_zapier_read_action", raw("https://forms.googleapis.com/v1/forms"), { pins }).why, /must name the DA.s test form/);
  assert.match(decideCall("execute_zapier_read_action", { selected_api: "GoogleFormsCLIAPI", action: "new_response", params: { form: OTHER } }, { pins }).why, /not a DA test form/);
  assert.equal(decideCall("execute_zapier_read_action", { selected_api: "GoogleFormsCLIAPI", action: "new_response", params: { form: TEST } }, { pins }).ok, true);
});

test("policy: Google Sheets calls may only touch the DA test spreadsheet (no creating, finding or other sheets)", () => {
  const pins = parsePins('{"GoogleSheetsV2CLIAPI":["111"]}');
  const SHEET = "1GQRd4K_UdqjLOevK5udjvWC3bpZy41upb1etTNYme0w", OTHER = "1XyZrealCustomerSheet00000000000000000000000";
  const call = (params, action = "_zap_raw_request") => decideCall("execute_zapier_write_action", { selected_api: "GoogleSheetsV2CLIAPI", action, params }, { pins, writes: true });
  assert.equal(call({ url: `https://sheets.googleapis.com/v4/spreadsheets/${SHEET}/values/N1?valueInputOption=USER_ENTERED`, method: "PUT" }).ok, true);
  assert.equal(call({ spreadsheet: SHEET, worksheet: "Form Responses 1" }, "update_row").ok, true);
  assert.match(call({ url: `https://sheets.googleapis.com/v4/spreadsheets/${OTHER}/values/A1` }).why, /not a DA test spreadsheet/);
  assert.match(call({ title: "New sheet" }, "create_spreadsheet").why, /must name the DA.s test spreadsheet/);
  assert.equal(call({ spreadsheet: SHEET }, "x").args.connection_id, "111");
});

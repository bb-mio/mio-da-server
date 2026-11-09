#!/usr/bin/env node
// testHub.js: the desk's one hub write (Brandon, 2026-11-05). Creates (or reuses) a PRIVATE test
// hub on the test team 86888 for a Zapier test, e.g. a router "start" hub.
//
//   node src/testHub.js create --title "Zap Start Hub" --i-am-authorized
//   node src/testHub.js list
//
// Enforced here, not just in the prompt:
//   - the token must be the team+scraper user (86838) and land on team 86888 (teamGuard), checked
//     again right before the write;
//   - create only: no edits beyond making the new hub private, no deletes, no pages or content;
//   - a hub with the same title on 86888 is reused, never duplicated;
//   - every call is appended to data/test-hub-audit.log.
require("./env");
const fs = require("fs");
const path = require("path");
const guard = require("./teamGuard");

const TEST_TEAM = 86888, TEST_USER = 86838;
const HOST = "https://app.membership.io";
const UA = "Mozilla/5.0 (Macintosh) mio-da test-hub";
const AUDIT = path.join(__dirname, "..", "data", "test-hub-audit.log");
const out = (o) => { console.log(JSON.stringify(o)); };
const audit = (m) => fs.appendFileSync(AUDIT, `${new Date().toISOString()} ${m}\n`);
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };

async function api(method, p, body) {
  const r = await fetch(HOST + p, { method, headers: { Authorization: "Bearer " + process.env.MIO_BEARER_TOKEN,
    Accept: "application/json", "Content-Type": "application/json", "User-Agent": UA }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, data: j && j.data !== undefined && !Array.isArray(j) ? j.data : j };
}

async function onTestTeam() {
  if (guard.HOME_TEAM_ID !== TEST_TEAM) throw new Error(`team guard home is ${guard.HOME_TEAM_ID}, not the test team ${TEST_TEAM}; refusing`);
  const me = await api("GET", "/api/v2/me");
  if (me.status !== 200) throw new Error(`/me HTTP ${me.status}`);
  const meId = (me.data && me.data.id) || (me.data && me.data.data && me.data.data.id);
  if (Number(meId) !== TEST_USER) throw new Error(`token is user ${meId}, not the team+scraper test user ${TEST_USER}; refusing`);
  if (!(await guard.ensureHomeTeam(undefined, () => {}))) throw new Error(`could not confirm the token is on team ${TEST_TEAM}; refusing`);
}

async function listHubs() {
  const r = await api("GET", "/api/v2/hubs?per_page=100");
  if (r.status !== 200) throw new Error(`hub list HTTP ${r.status}`);
  return (Array.isArray(r.data) ? r.data : []).map((h) => ({ id: h.id, hash: h.hash, title: h.title }));
}

(async () => {
  const cmd = args[0];
  if (cmd === "list") { await onTestTeam(); return out({ ok: true, team: TEST_TEAM, hubs: await listHubs() }); }
  if (cmd !== "create") return out({ ok: false, error: "usage: create --title <name> --i-am-authorized | list" });
  if (!args.includes("--i-am-authorized")) return out({ ok: false, error: "create needs --i-am-authorized" });
  const title = (opt("title") || "").trim();
  if (!title || title.length > 80) return out({ ok: false, error: "--title is required (max 80 chars)" });

  await onTestTeam();
  const existing = (await listHubs()).find((h) => h.title.toLowerCase() === title.toLowerCase());
  if (existing) { audit(`REUSE ${existing.id}/${existing.hash} "${title}"`); return out({ ok: true, reused: true, team: TEST_TEAM, ...existing }); }

  await onTestTeam();
  const c = await api("POST", "/api/v2/hubs", { title });
  if (c.status !== 200 && c.status !== 201) { audit(`CREATE FAILED "${title}" HTTP ${c.status}`); return out({ ok: false, error: `create HTTP ${c.status}` }); }
  const hub = { id: c.data.id, hash: c.data.hash, title };
  await api("PUT", `/api/v2/hubs/${hub.hash}`, { auth: true });
  const check = await api("GET", `/api/internal/v2/hubs/${hub.hash}`);
  const team = check.data && check.data.team_id, priv = check.data && check.data.auth;
  audit(`CREATE ${hub.id}/${hub.hash} "${title}" team=${team} private=${priv}`);
  if (Number(team) !== TEST_TEAM) return out({ ok: false, error: `CRITICAL: hub ${hub.hash} landed on team ${team}; tell Brandon` });
  out({ ok: true, created: true, team: TEST_TEAM, private: priv === true, ...hub,
        url: check.data && (check.data.subdomain_url || check.data.link) });
})().catch((e) => { try { audit(`ERROR ${e.message}`); } catch {} out({ ok: false, error: e.message }); process.exit(1); });

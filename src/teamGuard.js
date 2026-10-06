// Team safety for the shared owner token.
//
// THE HAZARD: current team is SERVER-SIDE state on one shared token, not a
// per-request parameter. Impersonating a customer (screenshot.js mintMagicLink)
// switches the token to THEIR team to mint the magic link. Nothing switched it
// back, so the token stayed parked on a customer team — and the next build
// created hubs inside a live customer account. Observed 2026-08-24: the token
// was sitting on TME (team 3001 / 6Mlmnz8) with a stray "DupRich test" hub on it.
//
// THE RULE: reads may roam. WRITES happen on the home team or on dev, never on a
// customer team. Anything that switches away is responsible for switching back.

const HOME_TEAM_ID = Number(process.env.MIO_HOME_TEAM_ID || 66252);
const HOME_TEAM_HASH = process.env.MIO_HOME_TEAM_HASH || "V53nWL8";

// Teams that must NEVER be written to, by id or hash. TME is a live customer
// account with real members; a stray hub there is customer-visible.
const FORBIDDEN = new Set(
  (process.env.MIO_FORBIDDEN_TEAMS || "3001,6Mlmnz8")
    .split(",").map((x) => x.trim()).filter(Boolean)
);

const MIO_HOST = process.env.MIO_HOST || "https://app.membership.io";
// The edge 403s a request with no browser User-Agent — a bot filter, not auth.
// Without this the guard's own check fails open-looking ("403") and reads as a
// token problem. See reference_ua_bot_block_false_site_down.
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function headers(token) {
  return { Authorization: "Bearer " + (token || process.env.MIO_BEARER_TOKEN), Accept: "application/json", "User-Agent": UA };
}

async function currentTeam(token) {
  const r = await fetch(`${MIO_HOST}/api/v2/me`, { headers: headers(token) });
  if (!r.ok) throw new Error(`/me failed (HTTP ${r.status})`);
  const me = await r.json();
  // NOTE: /me is NOT data-wrapped — reading me.data.current_team_id yields
  // undefined, which silently looks like "no team" and defeats the check.
  return { id: me.current_team_id, hash: me.current_team_hash };
}

async function switchTeam(teamHash, token) {
  const r = await fetch(`${MIO_HOST}/api/internal/v2/teams/${teamHash}/switch`, { method: "PUT", headers: headers(token) });
  return r.ok;
}

function isForbidden(team) {
  if (!team) return false;
  return FORBIDDEN.has(String(team.id)) || FORBIDDEN.has(String(team.hash));
}

// Force the token onto the home team and PROVE it landed. Callers that write
// must await this and must abort if it returns false — failing closed, because
// the alternative is building in someone's live account.
async function ensureHomeTeam(token, log = () => {}) {
  let team;
  try { team = await currentTeam(token); } catch (e) { log(`team guard: could not read current team (${e.message})`); return false; }
  if (team.id === HOME_TEAM_ID) return true;
  log(`team guard: token was on team ${team.id} (${team.hash})${isForbidden(team) ? " — FORBIDDEN for writes" : ""}, switching home`);
  await switchTeam(HOME_TEAM_HASH, token);
  let after;
  try { after = await currentTeam(token); } catch (e) { log(`team guard: verify failed (${e.message})`); return false; }
  if (after.id !== HOME_TEAM_ID) { log(`team guard: switch did NOT take (still ${after.id}) — refusing to continue`); return false; }
  log(`team guard: now on home team ${after.id}`);
  return true;
}

// Replicate on dev (fkw): the write target is fkw, so the guard proves the DEV token works
// there instead of checking the production token's team (Brandon, 2026-10-06: stay in dev,
// production has the live Stripe integration). Fails closed like ensureHomeTeam.
const FKW_HOST = process.env.FKW_BASE || "https://fkw1d1yjj47n6gp.membership.io";
async function devReady(token = process.env.MIO_BEARER_TOKEN_FKW, log = () => {}, fetchImpl = fetch) {
  if (!token) { log("dev guard: no fkw token"); return false; }
  try {
    const r = await fetchImpl(`${FKW_HOST}/api/v2/me`, { headers: headers(token) });
    if (!r.ok) { log(`dev guard: fkw /me failed (HTTP ${r.status})`); return false; }
    const me = await r.json();
    log(`dev guard: fkw token OK (user ${me.id}, team ${me.current_team_id})`);
    return true;
  } catch (e) { log(`dev guard: fkw unreachable (${e.message})`); return false; }
}

// Run fn with the token pointed at `teamHash`, then put it back where it was.
// Use for any read that needs a customer's team context.
async function withTeam(teamHash, fn, token, log = () => {}) {
  let prior = null;
  try { prior = await currentTeam(token); } catch { /* restore to home below */ }
  if (teamHash) await switchTeam(teamHash, token);
  try {
    return await fn();
  } finally {
    const back = (prior && prior.hash) || HOME_TEAM_HASH;
    await switchTeam(back, token).catch(() => {});
    log(`team guard: restored token to ${back}`);
  }
}

module.exports = { ensureHomeTeam, devReady, withTeam, currentTeam, switchTeam, isForbidden, HOME_TEAM_ID, HOME_TEAM_HASH, FORBIDDEN };

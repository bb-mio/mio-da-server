// Capability drift audit.
//
// The most expensive class of bug on this server has not been bad reasoning — it is
// the agent not KNOWING a capability exists. `dataq` (Chargebee + Sentry queries) was
// invisible to the engineer context for weeks; the unsubscribe worker was invisible to
// every context for days after it shipped. In both cases the code was fine and the
// docs simply never mentioned it, silently.
//
// So: compare what is WIRED in the code against what the capability registry claims,
// and say so loudly at startup. Advisory only — it never blocks the server.

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const REGISTRY = path.join(ROOT, "capabilities.md");

// Things the agent could actually invoke, and the token that must appear in the
// registry for it to be discoverable. Keep this list honest: adding an entry here
// without documenting it is exactly the failure we are guarding against.
const WIRED = [
  { name: "dataq (Chargebee + Sentry queries)", file: "src/dataq.js", token: "dataq" },
  { name: "sentry (single issue detail)", file: "src/sentry.js", token: "sentry.js" },
  { name: "jira (read-only issue lookup + search)", file: "src/jira.js", token: "jira.js" },
  { name: "creatorlab (read-only Creator Lab / member.dev lookups)", file: "src/creatorlab.js", token: "creatorlab.js" },
  { name: "loki-ro (read-only Grafana Loki logs)", file: "../nova-tools/loki-ro.mjs", token: "loki-ro" },
  { name: "github-ro (read-only searchie-inc source)", file: "../nova-tools/github-ro.mjs", token: "github-ro" },
  { name: "test-member (30-minute test member on a client hub, Brandon only)", file: "../nova-tools/test-member.mjs", token: "test-member.mjs" },
  { name: "test inbox (read the test member's emails: magic links, resets)", file: "../nova-tools/inbox.py", token: "inbox.py" },
  { name: "test phone (member flows in client apps: screenshots + recording)", file: "../nova-tools/phone.py", token: "phone.py" },
  { name: "Firefox (Gecko) page check on the test phone", file: "../nova-tools/firefox-check.js", token: "firefox-check.js" },
  { name: "test iPhone (old-iPhone Safari 15 checks, Player V2 compat verdict)", file: "../nova-tools/iphone.py", token: "iphone.py" },
  { name: "hub-template (any hub's Template URL + a copy in the testing account)", file: "../nova-tools/hub-template.mjs", token: "hub-template.mjs" },
  { name: "unsubscribe worker", file: "src/unsubscribe.js", token: "8790" },
  { name: "community scraper", file: "src/communityScraper.js", token: "communityScraper" },
  { name: "HubSpot ticket/attachment reads", file: "src/hubspotClient.js", token: "HUBSPOT_TOKEN" },
  { name: "Slack thread reader (permalink → transcript)", file: "src/slackReader.js", token: "slackReader" },
  { name: "team guard (no writes on a customer team)", file: "src/teamGuard.js", token: "teamGuard" },
  { name: "integration watch (vendor change or outage vs our end)", file: "src/integrationWatch.js", token: "integrationWatch.js" },
  { name: "deploy watch (what shipped to production + its HubSpot tickets)", file: "src/deployWatch.js", token: "deployWatch.js" },
  { name: "watch a customer video (Loom / screencast / upload → frames + transcript)", file: "src/watchVideo.js", token: "watchVideo.js" },
  { name: "Cloudflare watch (custom-domain hubs vs Cloudflare status)", file: "src/cloudflareWatch.js", token: "cloudflareWatch.js" },
  { name: "Grok live web/X search (locked down)", file: "src/grok.js", token: "grok.js" },
  { name: "customer success precedent (Karleigh's and Paulina's Slack messages)", file: "src/successPrecedent.js", token: "successPrecedent.js" },
  { name: "client value + who they work for (caution check, canvas, team members, tickets)", file: "src/clientValue.js", token: "clientValue.js" },
  { name: "client list from the VIP/Enterprise canvas", file: "src/clientRegistry.js", token: "clientRegistry.js" },
  { name: "Stripe dispute evidence, one PDF per evidence type", file: "src/dispute.js", token: "dispute.js" },
  { name: "workshop sales pages kept as dated screenshots (a workshop's own terms)", file: "src/workshopPages.js", token: "workshopPages.js" },
];

// Contexts that must each be able to SEE the registry (they are separate loads).
const CONTEXTS = [
  { name: "desk", file: "desk/CLAUDE.md" },
  { name: "deep (mio-va)", file: "mio-va/CLAUDE.md" },
  { name: "engineer", file: "engineer/CLAUDE.md" },
];

function read(p) {
  try { return fs.readFileSync(path.join(ROOT, p), "utf8"); } catch { return null; }
}

function auditCapabilities(log = console.log) {
  const registry = read("capabilities.md");
  if (!registry) {
    log("⚠️  capabilities.md is MISSING — the agent has no capability registry to read.");
    return 1;
  }
  let problems = 0;

  for (const w of WIRED) {
    const exists = fs.existsSync(path.join(ROOT, w.file));
    const documented = registry.includes(w.token);
    if (exists && !documented) {
      problems++;
      log(`⚠️  capability drift: ${w.file} is wired but "${w.token}" is not in capabilities.md — the agent cannot know ${w.name} exists.`);
    }
    if (!exists && documented) {
      problems++;
      log(`⚠️  capability drift: capabilities.md documents ${w.name} but ${w.file} is gone — the agent will try to run something that no longer exists.`);
    }
  }

  for (const c of CONTEXTS) {
    const body = read(c.file);
    if (body === null) { problems++; log(`⚠️  context "${c.name}" is missing (${c.file}).`); continue; }
    if (!body.includes("capabilities.md")) {
      problems++;
      log(`⚠️  context "${c.name}" never points at capabilities.md — it will not read the registry.`);
    }
  }

  if (!problems) log(`capability registry OK (${WIRED.length} wired capabilities documented, ${CONTEXTS.length} contexts pointing at it)`);
  return problems;
}

// Nova session liveness. Nova is the DA's cross-team read "database", but its
// session is a persisted 2FA cookie that expires and CANNOT auto-refresh (2FA is
// interactive). When it lapses, every cross-team read returns "Unauthenticated"
// and the DA silently concludes "no record / Partial" on tickets the data would
// have answered — a false negative with no warning. This turns a multi-day silent
// rot into one line at startup. Advisory: never blocks boot. It reuses nova-ro.mjs
// (the exact path the agent uses), so a pass here means a pass for the agent.
function auditNovaSession(log = console.log) {
  const { execFileSync } = require("child_process");
  const NODE = process.env.NOVA_NODE || "/usr/local/bin/node";
  const RO = process.env.NOVA_RO || path.join(process.env.HOME || "/Users/brandon", "nova-tools", "nova-ro.mjs");
  if (!fs.existsSync(RO)) { log(`⚠️  Nova: ${RO} not found — cross-team reads unavailable.`); return 1; }
  // Detect health POSITIVELY, don't grep for failure words. A SUCCESSFUL Nova
  // users response contains a two-factor field in its schema, so a loose
  // /2fa|401/ match false-flags live data as expired (learned the hard way). A
  // healthy Nova index response has a "resources" array; the lapsed cases give a
  // nonzero exit (302→login) or a bare {"message":"Unauthenticated."} body.
  // Run nova-recover first: it ensures the session is the ADMIN, auto-recovering
  // (via leave) if a botched impersonation left it stuck as a customer — the
  // failure mode that otherwise silently poisons every cross-team read. Exit 0 =
  // clean or recovered; 4 = genuinely expired (needs 2FA); 5 = stuck.
  const RECOVER = process.env.NOVA_RECOVER || path.join(process.env.HOME || "/Users/brandon", "nova-tools", "nova-recover.mjs");
  let out = "", code = 0;
  try {
    out = execFileSync(NODE, [RECOVER], { timeout: 25000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) { code = e.status || 1; out = String((e.stdout || "") + (e.stderr || "") + (e.message || "")); }
  if (code === 0 && /recovered/i.test(out)) { log("⚠️  Nova session was STUCK impersonating — auto-recovered to admin at boot."); return 0; }
  if (code === 0) { log("Nova session OK (cross-team read database reachable)"); return 0; }
  if (code === 4) { log(`⚠️  Nova session EXPIRED — cross-team reads will fail until you re-run nova_login.mjs (2FA) and rsync .session/.`); return 1; }
  log(`⚠️  Nova session could not be verified/recovered (${out.replace(/\s+/g, " ").slice(0, 120)}) — re-run nova_login.mjs.`);
  return 1;
}

module.exports = { auditCapabilities, auditNovaSession, WIRED, CONTEXTS };

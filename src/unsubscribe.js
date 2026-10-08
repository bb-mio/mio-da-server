// "Unsubscribe from Community" — turns off notification emails + mobile push for
// the person who wrote in, in EVERY hub of ours they belong to (Brandon, 2026-10-08).
//
// It does NOT hold the membership.io token. That lives only in ~/mio-unsubscribe
// (worker.js, bound to 127.0.0.1), which is the same flow the public opt-out page
// and KibanaToolUI use: switch team → resolve audience by email → impersonate into
// the hub → write preferences. We just drive it, once per target hub.
//
// Notification prefs are per member PER HUB (`audience_hub`), so each hub needs
// its own call — there is no account-wide switch.

const WORKER = process.env.UNSUB_WORKER_URL || "http://127.0.0.1:8790";
const TIMEOUT_MS = Number(process.env.UNSUB_TIMEOUT_MS || 60000);

// Which hubs: every hub of ours the person belongs to, found by the worker (/hubs) on
// each team its token is on (Membership.io Team and TME). Brandon, 2026-10-08: "scope
// the DA to all hubs rather than specifics", after the fixed pair below missed Donna
// Johnson's five TME hubs (notifications on in three). Other creators' hubs are on
// teams the token isn't on, and aren't ours to change.
// DEFAULT_TARGETS is only the fallback when the hub list can't be fetched.
// Override with UNSUB_TARGETS as JSON: [{label,team,hub}, …].
const DEFAULT_TARGETS = [
  { label: "Membership.io Community", team: "J5e6kjw", hub: "54V7rOaR3m" },
  { label: "The Membership Experience™", team: "6Mlmnz8", hub: "KxVbm0OR1P" },
];

function targets() {
  if (!process.env.UNSUB_TARGETS) return DEFAULT_TARGETS;
  try {
    const parsed = JSON.parse(process.env.UNSUB_TARGETS);
    return Array.isArray(parsed) && parsed.length ? parsed : DEFAULT_TARGETS;
  } catch { return DEFAULT_TARGETS; }
}

// Two different "they're not here" shapes, both expected rather than failures:
//   • "no audience member for x@y.com"  — not in that TEAM at all
//   • "impersonation did not take …"    — in the team but not in that HUB. The
//     worker raises this instead of silently operating on the token owner's own
//     account, which is what it used to do (see the guard in lib/optout.js).
function isNotAMember(msg) {
  const m = String(msg || "");
  return /no audience member/i.test(m) || /impersonation did not take/i.test(m);
}

async function call(path, body, fetchImpl = fetch) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetchImpl(`${WORKER}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
    if (!r.ok) throw new Error(`worker ${path} returned ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

// The hubs to act on, plus anything worth reporting about how they were found.
async function targetsFor(email, fetchImpl) {
  if (process.env.UNSUB_TARGETS) return { list: targets() };
  try {
    const r = await call("/hubs", { email }, fetchImpl);
    if (!r || !r.ok || !Array.isArray(r.hubs)) throw new Error((r && r.error) || "no hub list");
    return { list: r.hubs.map((h) => ({ label: h.title || h.hub, team: h.team, hub: h.hub })), teams: r.teams || [] };
  } catch (e) {
    return { list: DEFAULT_TARGETS, discoveryError: e.message };
  }
}

// dryRun hits /read so nothing is mutated — used to show current state.
// enable = the target state for a write (false = unsubscribe, true = re-subscribe);
// defaults false so existing "unsubscribe" callers are unchanged.
async function unsubscribe(email, { dryRun = false, enable = false, fetchImpl = fetch, log } = {}) {
  if (!email) throw new Error("email required");
  const out = [];
  const { list, teams, discoveryError } = await targetsFor(email, fetchImpl);
  if (discoveryError) {
    out.push({ label: "Finding all their hubs", status: "error", error: `${discoveryError}; checked the two main community hubs instead` });
    if (log) log(`unsubscribe ${email}: hub list failed (${discoveryError}), using the main two`);
  } else if (!list.length) {
    out.push({ label: `Any of our hubs (${(teams || []).join(", ") || "Membership.io, TME"})`, status: "not_a_member" });
  }
  for (const t of list) {
    const body = dryRun
      ? { team: t.team, hub: t.hub, email }
      : { team: t.team, hub: t.hub, email, email_enabled: enable, mobile_enabled: enable };
    try {
      const r = await call(dryRun ? "/read" : "/write", body, fetchImpl);
      if (!r.ok) {
        out.push({ ...t, status: isNotAMember(r.error) ? "not_a_member" : "error", error: r.error });
      } else {
        out.push({
          ...t,
          status: "ok",
          name: r.member && r.member.name,
          email: r.member && r.member.email,
          email_enabled: r.email_enabled,
          mobile_enabled: r.mobile_enabled,
        });
      }
    } catch (e) {
      out.push({ ...t, status: "error", error: e.message });
    }
    if (log) log(`unsubscribe ${email} @ ${t.label}: ${out[out.length - 1].status}`);
  }
  return out;
}

// Slack summary. Says plainly what changed, what was already off, and where the
// person simply isn't a member — an agent needs to know which of those it was.
function formatResults(email, results, by) {
  const lines = [`🔕 *Unsubscribe from Community* — \`${email}\`${by ? ` _(by <@${by}>)_` : ""}`];
  for (const r of results) {
    if (r.status === "ok") {
      const off = r.email_enabled === false && r.mobile_enabled === false;
      lines.push(`• ${r.label} — ${off ? "✅ notifications off" : `⚠️ still email=${r.email_enabled} mobile=${r.mobile_enabled}`}`);
    } else if (r.status === "not_a_member") {
      lines.push(`• ${r.label} — ➖ not a member, nothing to change`);
    } else {
      lines.push(`• ${r.label} — ❌ ${String(r.error || "failed").slice(0, 120)}`);
    }
  }
  const any = results.some((r) => r.status === "ok");
  if (!any) lines.push("", "_Nothing was changed._");
  return lines.join("\n");
}

// State-aware ON/OFF toggle: read the member's current community-notification
// state, then flip it (anything currently ON → turn all OFF; all OFF → turn ON).
// Returns { results, enabled, member }. `enabled` is the state we set (null if
// they aren't a member of any target hub, so nothing was changed).
async function toggle(email, { fetchImpl = fetch, log } = {}) {
  if (!email) throw new Error("email required");
  const state = await unsubscribe(email, { dryRun: true, fetchImpl, log });
  const members = state.filter((r) => r.status === "ok");
  if (!members.length) return { results: state, enabled: null, member: false };
  const anyOn = members.some((r) => r.email_enabled || r.mobile_enabled);
  const enable = !anyOn; // currently on anywhere → turn off; all off → turn on
  const results = await unsubscribe(email, { enable, fetchImpl, log });
  return { results, enabled: enable, member: true };
}

// Slack summary for a toggle — leads with the new state, then the per-hub result.
function formatToggle(email, { results, enabled, member }, by) {
  // "Not a member" only when every hub said so. A failed check (e.g. the service's token
  // rejected, "team switch 401" from 2026-09-26) used to read as "isn't a member" too.
  const failed = (results || []).filter((r) => r.status !== "ok" && r.status !== "not_a_member");
  if (!member && failed.length) {
    return [`🔔 *Couldn't check community notifications* for \`${email}\`. Nothing was changed.`,
      ...failed.map((r) => `• ${r.label} — ❌ ${String(r.error || "failed").slice(0, 100)}`)].join("\n");
  }
  if (!member) return `🔔 *Community notifications* — \`${email}\` isn't a member of the community hubs, nothing to toggle.`;
  const lines = [`🔔 *Community notifications turned ${enabled ? "ON" : "OFF"}* — \`${email}\`${by ? ` _(by <@${by}>)_` : ""}`];
  for (const r of results) {
    if (r.status === "ok") lines.push(`• ${r.label} — email ${r.email_enabled ? "on" : "off"}, push ${r.mobile_enabled ? "on" : "off"}`);
    else if (r.status === "not_a_member") lines.push(`• ${r.label} — ➖ not a member`);
    else lines.push(`• ${r.label} — ❌ ${String(r.error || "failed").slice(0, 100)}`);
  }
  return lines.join("\n");
}

module.exports = { unsubscribe, toggle, formatResults, formatToggle, targets, targetsFor, DEFAULT_TARGETS };

// The DA's command: node src/unsubscribe.js <email> [--read]
//   --read  shows every hub of ours they're in and their current settings; changes nothing.
//   default turns email AND push off in all of them.
if (require.main === module) {
  require("./env");
  const [email, flag] = process.argv.slice(2);
  if (!email) { console.log("usage: node src/unsubscribe.js <email> [--read]"); process.exit(2); }
  const read = flag === "--read";
  unsubscribe(email, { dryRun: read }).then((res) => {
    if (!read) return console.log(formatResults(email, res));
    for (const r of res) {
      console.log(`• ${r.label} — ${r.status === "ok" ? `email ${r.email_enabled ? "on" : "off"}, push ${r.mobile_enabled ? "on" : "off"}` : r.status === "not_a_member" ? "not a member" : `❌ ${r.error}`}`);
    }
  }).catch((e) => { console.error("failed:", e.message); process.exit(1); });
}

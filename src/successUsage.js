"use strict";
// successUsage: how much a customer used membership.io, for a Success escalation (Brandon, 2026-11-26: "we did not
// add any usage history for the client"). What it reads is what the Success team cites when deciding refunds (102
// refund threads in #8-mio-success-questions and the Nov 23 refund report): content uploaded (hours, videos), hubs
// (how many, empty or not, custom domain, payments set up), members, tenure, earlier support tickets. Logins are left
// out on purpose: the owner's last login is usually the day they came to cancel.
//
//   Nova (read-only, nova-ro.mjs): the team (matched by its Chargebee customer id, else the one this email owns), its
//     hours used of the plan and videos uploaded, its Audiences count (members; matches the database exactly for
//     small teams, within a few % for large ones, checked 2026-11-26), its hubs and each hub's content length.
//   PostHog (read-only, posthog-ro.mjs query): the days they were active in the creator app: days per month, and the
//     last active day BEFORE the ticket was opened. Page paths can't tell real work from a visit to cancel (on the day she
//     came to cancel, a customer also opened her hub page 7 times; 2026-11-26), so no "last real use" is guessed.
//   HubSpot: the contact's earlier tickets.
// Anything that can't be read is listed in `errors` and shown as unavailable, never as zero.
const { execFile } = require("child_process");
const { novaRo, rowsOf, via, gate } = require("./lookup");

const POSTHOG_RO = process.env.POSTHOG_RO || "/Users/brandon/nova-tools/posthog-ro.mjs";
const MAX_TEAMS = 2, MAX_HUBS = 6, MONTHS = 6;
const round1 = (n) => Math.round(Number(n || 0) * 10) / 10;
const hours = (sec) => round1(Number(sec || 0) / 3600);

// A Nova detail page's fields by name: plain fields by attribute, computed ones by their label.
function detail(j) {
  const out = {};
  for (const x of (j && j.resource && j.resource.fields) || []) out[x.attribute === "ComputedField" || !x.attribute ? x.name : x.attribute] = x.value;
  return out;
}
// "Total Video(s) Uploaded : 83 Total Hour(s) : 27 ... Total Zoom Video(s) Uploaded : 4 ..." → { total, sources }
function videosOf(text) {
  const t = String(text || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const total = t.match(/Total Video\(s\) Uploaded\s*:\s*(\d+)/i);
  const sources = [...t.matchAll(/Total ([A-Za-z][A-Za-z ]*?) Video\(s\) Uploaded\s*:\s*(\d+)/gi)].map((m) => ({ source: m[1].trim(), count: Number(m[2]) })).filter((s) => s.count > 0);
  return { total: total ? Number(total[1]) : null, sources };
}

// Their place on a team (Brandon, 2026-11-26: "One thing to be aware is if the escalated account is a team member or
// associated with a different account"). Nova lists a person's teams with their role on each ("Owner", "admin") and the
// owner's email; the owner's email matching theirs also counts as owning it.
function roleOf(t, email) {
  const r = String(t.f.role || "").trim();
  if (/^owner$/i.test(r) || String(t.f["owner->email"] || "").toLowerCase() === email) return "owner";
  return (r || "member").toLowerCase();
}

// PostHog, read-only: one bounded query for this login email. A strict email shape only (it goes into the query).
const SAFE_EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
function appQuery(email) {
  // 190 days covers the 6 months shown; a year was the heaviest query and hit PostHog's time limit once (504, 2026-11-26).
  return `SELECT toDate(timestamp) AS day FROM events WHERE timestamp >= now() - INTERVAL 190 DAY AND event = '$pageview' AND properties.$host = 'app.membership.io' AND person_id IN (SELECT person_id FROM person_distinct_ids WHERE distinct_id = '${email}') GROUP BY day ORDER BY day`;
}
// A short, safe reason (the failed command would carry the query and the customer's email into the card).
function cleanPosthogError(errOut, err) {
  const said = (String(errOut || "").match(/posthog-ro: ([^\n]+)/) || [])[1] || "";
  if (/504|max execution time|timed? ?out/i.test(said) || (err && err.killed)) return "PostHog took too long";
  return (said || (err && err.message) || "no reply").replace(/See our docs.*$/i, "").replace(/\S+@\S+/g, "<email>").replace(/SELECT[\s\S]*$/i, "").trim().slice(0, 100) || "no reply";
}
function posthogQuery(sql) {
  const once = () => new Promise((resolve, reject) => execFile(process.execPath, [POSTHOG_RO, "query", sql, "--json"], { maxBuffer: 1 << 22, timeout: 30000 }, (err, out, errOut) => {
    try { const j = JSON.parse(String(out || "").trim().split("\n").filter(Boolean).pop()); if (j && j.columns) return resolve(j); } catch {}
    reject(new Error(cleanPosthogError(errOut, err)));
  }));
  return once().catch((e) => (/took too long/.test(e.message) ? once() : Promise.reject(e))); // one retry when PostHog is busy
}
// Nova's "2026-02-11 02:14:33(.000000)" has no zone: it's the app's UTC, so read it as UTC (Node would read it as the
// Air's local time and shift the date). ISO strings with a zone (HubSpot, PostHog) are read as they are.
const tsOf = (v) => {
  if (v == null || v === "") return null;
  const s = String(v);
  const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s) ? `${s.replace(" ", "T").replace(/\.\d+$/, "")}Z` : s);
  return Number.isFinite(t) && t > 0 ? t : null;
};

async function usageFacts({ email, chargebeeIds = [], contactId = null, ticketId = null, ticketAt = null }, { nova = novaRo, posthog = posthogQuery, hs = null, now = Date.now } = {}) {
  email = String(email || "").trim().toLowerCase();
  const out = { teams: [], otherTeams: [], memberOf: [], app: null, tickets: null, errors: [] };
  const limit = gate(Number(process.env.LOOKUP_CONCURRENCY || 6));
  const read = (p) => limit(() => nova(p));
  const soft = (p, what) => Promise.resolve(p).catch((e) => { out.errors.push(`${what}: ${e.message}`); return null; });

  const appP = SAFE_EMAIL.test(email) ? soft(posthog(appQuery(email)), "app activity (PostHog)") : Promise.resolve(null);
  const ticketsP = hs && contactId ? soft(require("./clientValue").pastTickets(hs, contactId), "earlier tickets (HubSpot)") : Promise.resolve(null);

  // The account: this email's users → their teams → the team the escalation is about.
  const users = await soft(read(`/nova-api/users?search=${encodeURIComponent(email)}&perPage=25`).then(rowsOf), "account (Nova)");
  if (users) {
    const mine = users.filter((u) => String(u.f.email || "").toLowerCase() === email);
    const teams = (await Promise.all(mine.map((u) => soft(read(via("teams", "users", u.id, "teams", "belongsToMany")).then(rowsOf), "teams (Nova)")))).flat().filter(Boolean);
    const unique = [...new Map(teams.map((t) => [String(t.id), t])).values()];
    const details = await Promise.all(unique.slice(0, 5).map(async (t) => ({ t, d: detail(await soft(read(`/nova-api/teams/${t.id}`), "team (Nova)")), role: roleOf(t, email), owner: String(t.f["owner->email"] || "").toLowerCase() || null })));
    // The account: the team billed on their Chargebee customer, else one they own, else (a team member writing in
    // for someone else's account) the teams they're on, each named with its owner.
    const billed = details.filter((x) => chargebeeIds.includes(String(x.d["Chargebee Customer ID"] || "")));
    const owned = details.filter((x) => x.role === "owner");
    const chosen = (billed.length ? billed : owned.length ? owned : details).slice(0, MAX_TEAMS);
    out.otherTeams = details.filter((x) => !chosen.includes(x)).slice(0, 4).map((x) => ({ name: x.t.f.name || `team ${x.t.id}`, role: x.role, owner: x.role === "owner" ? null : x.owner }));
    out.teams = await Promise.all(chosen.map(async ({ t, d }) => {
      const base = `viaResource=teams&viaResourceId=${t.id}&viaRelationship=audiences&relationshipType=hasMany`;
      const [count, hubRows] = await Promise.all([
        soft(read(`/nova-api/audiences/count?${base}`), "members (Nova)"),
        soft(read(via("hubs", "teams", t.id, "hubs", "hasMany")).then(rowsOf), "hubs (Nova)"),
      ]);
      const hubs = await Promise.all((hubRows || []).slice(0, MAX_HUBS).map(async (h) => {
        const hd = detail(await soft(read(`/nova-api/hubs/${h.id}`), "hub (Nova)"));
        const secs = String(hd["Total content length"] || "").match(/(\d+)/);
        return { id: h.id, title: h.f.title || `hub ${h.id}`, created: tsOf(h.f.created_at), edited: tsOf(h.f.updated_at), trashed: Boolean(h.f.deleted_at), domain: h.f.domain || null, payments: Boolean(h.f.paymentgateway), contentHours: secs ? hours(secs[1]) : null };
      }));
      const v = videosOf(d["Uploaded Video(s)"]);
      return {
        id: t.id, name: t.f.name || null, billed: billed.some((x) => x.t === t),
        role: chosen.find((x) => x.t === t).role, owner: chosen.find((x) => x.t === t).role === "owner" ? null : chosen.find((x) => x.t === t).owner,
        chargebeeId: String(d["Chargebee Customer ID"] || "").trim() || null,
        since: tsOf(t.f.created_at || d.created_at),
        hoursUsed: d.quota_used != null ? hours(d.quota_used) : t.f.quota_used != null ? hours(t.f.quota_used) : null,
        hoursPlan: d.quota != null ? hours(d.quota) : t.f.quota != null ? hours(t.f.quota) : null,
        videos: v.total, videoSources: v.sources,
        members: count && count.count != null ? Number(count.count) : null,
        hubs, moreHubs: Math.max(0, (hubRows || []).length - MAX_HUBS),
      };
    }));
  }

  // No creator account of their own: the hubs they're a member of (a Creator Lab customer is usually a member of the
  // Creator Lab hub, not a creator; Orly Katz, 2026-11-26).
  if (users && !out.teams.length) {
    const auds = (await soft(read(`/nova-api/audiences?search=${encodeURIComponent(email)}&perPage=25`).then(rowsOf), "hub memberships (Nova)")) || [];
    const mine = auds.filter((a) => String(a.f.email || "").toLowerCase() === email).slice(0, 3);
    const hubs = (await Promise.all(mine.map((a) => soft(read(via("hubs", "audiences", a.id, "hubs", "belongsToMany")).then(rowsOf), "member hubs (Nova)")))).flat().filter(Boolean);
    out.memberOf = [...new Map(hubs.map((h) => [String(h.id), h.f.title || `hub ${h.id}`])).values()];
  }

  const app = await appP;
  if (app && Array.isArray(app.rows)) {
    const days = app.rows.map((r) => String(r[app.columns.indexOf("day")]).slice(0, 10)).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort();
    const byMonth = new Map();
    for (const x of days) byMonth.set(x.slice(0, 7), (byMonth.get(x.slice(0, 7)) || 0) + 1);
    const months = [];
    const d = new Date(now());
    for (let i = MONTHS - 1; i >= 0; i--) { const k = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7); months.push({ month: k, days: byMonth.get(k) || 0 }); }
    const ticketDay = ticketAt ? new Date(ticketAt).toISOString().slice(0, 10) : null;
    const before = ticketDay ? days.filter((x) => x < ticketDay) : days;
    out.app = { months, yearDays: days.length, lastAny: days.length ? days[days.length - 1] : null, lastBeforeTicket: before.length ? before[before.length - 1] : null, ticketDay };
  }
  const tickets = await ticketsP;
  if (tickets) {
    const earlier = tickets.filter((t) => String(t.id) !== String(ticketId)).sort((a, b) => (tsOf(b.createdAt) || 0) - (tsOf(a.createdAt) || 0));
    out.tickets = { count: earlier.length, latest: earlier.slice(0, 3).map((t) => ({ id: t.id, subject: t.subject || "(no subject)", at: tsOf(t.createdAt) })) };
  }
  return out;
}

module.exports = { usageFacts, roleOf, videosOf, detail, appQuery, cleanPosthogError, SAFE_EMAIL };

// Community reply/mention watcher — pure logic (no native deps, unit-testable).
//
// What it watches: replies to a MEMBER-OF-STAFF's comment, and mentions of one,
// in the Membership.io community. The platform has no outbound webhook for
// comments (the webhook catalog is 26 audience/file/folder/hub/segment events),
// but it DOES broadcast a per-audience notification over Pusher — see
// communityListener.js. This module turns either signal (push or the polling
// backstop) into a Slack alert + an SLA clock.
//
// SLA: a reply must be answered or Liked within 12 BUSINESS hours (Mon-Fri
// 9am-5pm ET, same clock as the ticket SLA), else we ping in the post's Slack
// thread; a second ping at 24 business hours.

const sla = require("./sla");
const { excerpt } = require("./format");

const COMMUNITY_BASE = "https://community.membership.io";

// audienceId -> Slack user id. Env COMMUNITY_WATCH is a JSON object; keys are
// community audience IDS (not emails — the member-facing API never exposes other
// members' emails, but every comment carries `audience_id`).
//
// A value of "" means WATCH SILENTLY: the reply is still mirrored into Slack with
// its contents, but nobody is @mentioned and no SLA clock runs. Pings are scoped
// to the support team; other staff (e.g. Karleigh on Product Updates / What's
// Happening) are watched this way so their threads are visible without paging them.
// Hence the `!== undefined` tests below — "" is a real entry, not an absence.
function parseWatchMap(json) {
  if (!json) return {};
  const raw = typeof json === "string" ? JSON.parse(json) : json;
  const out = {};
  for (const [k, v] of Object.entries(raw)) out[String(k).trim()] = String(v).trim();
  return out;
}

// "/hub/54V7rOaR3m/discussions/lBqLMb61N2/help-with-7-day-trial?comment=w6O4pqKZOY&reply=abc"
// -> { postHash, slug, commentHash, replyHash }
function parseActionUrl(actionUrl) {
  if (!actionUrl) return null;
  const m = String(actionUrl).match(/\/discussions\/([A-Za-z0-9]+)\/([^?#]*)/);
  if (!m) return null;
  const qs = String(actionUrl).split("?")[1] || "";
  const params = {};
  for (const pair of qs.split("&")) {
    const i = pair.indexOf("=");
    if (i > 0) params[pair.slice(0, i)] = decodeURIComponent(pair.slice(i + 1));
  }
  return { postHash: m[1], slug: m[2] || "", commentHash: params.comment || null, replyHash: params.reply || null };
}

function communityUrl({ postHash, slug, commentHash, replyHash }) {
  let u = `${COMMUNITY_BASE}/discussions/${postHash}${slug ? "/" + slug : ""}`;
  const q = [];
  if (commentHash) q.push(`comment=${commentHash}`);
  if (replyHash) q.push(`reply=${replyHash}`);
  return q.length ? `${u}?${q.join("&")}` : u;
}

// A hub notification (from Pusher or GET /notifications) -> an alert, or null if
// it isn't a reply/mention aimed at somebody we watch. `audienceId` is whose feed
// the notification belongs to; on the Pusher path it comes from the channel name,
// since the broadcast payload omits it.
function classifyNotification(notif, watchMap, audienceId) {
  if (!notif) return null;
  const kind = notif.event_type;
  if (kind !== "reply" && kind !== "mention") return null; // ignore broadcast/reaction
  const watched = String(audienceId != null ? audienceId : notif.audience_id || "");
  const slackId = watchMap[watched];
  if (slackId === undefined) return null;
  const parts = parseActionUrl(notif.action_url);
  if (!parts || !parts.postHash) return null;
  return {
    id: notif.id ? String(notif.id) : null,
    kind,
    audienceId: watched,
    slackId,
    actorId: notif.created_by != null ? String(notif.created_by) : null,
    createdAt: notif.created_at || null,
    ...parts,
  };
}

// The polling backstop sees raw comments instead of notifications: a reply whose
// parent was written by somebody we watch, or any comment mentioning them.
// `reply` is the normalized comment (see communityScraper.fetchReplies).
function classifyReply(reply, parentComment, watchMap) {
  if (!reply || !parentComment) return null;
  const owner = String(parentComment.audienceId || "");
  const slackId = watchMap[owner];
  if (slackId === undefined) return null;
  if (String(reply.audienceId) === owner) return null;                    // their own follow-up
  if (watchMap[String(reply.audienceId)] !== undefined) return null;      // a teammate answered
  return {
    id: `reply:${reply.hash}`,
    kind: "reply",
    audienceId: owner,
    slackId,
    ownerName: parentComment.authorName || null,   // used when nobody is pinged
    actorId: String(reply.audienceId),
    actorHash: reply.audienceHash || null,
    actorName: reply.authorName,
    body: reply.bodyText,
    createdAt: reply.createdAt,
    commentHash: parentComment.hash,
    replyHash: reply.hash,
  };
}

// The watch map is keyed by BOTH the numeric audience id and the audience hash,
// because a mention inside a top-level comment only exists as a ProseMirror
// mention node carrying the hash (that resource has no `mentioned_audiences`).
function classifyMention(comment, watchMap) {
  if (!comment) return null;
  if (watchMap[String(comment.audienceId)] !== undefined) return null;   // staff mentioning staff
  const mentioned = [...(comment.mentionedIds || []), ...(comment.mentionedHashes || [])];
  for (const id of mentioned) {
    const slackId = watchMap[String(id)];
    if (slackId === undefined) continue;
    return {
      id: `mention:${comment.hash}`,
      kind: "mention",
      audienceId: String(id),
      slackId,
      actorId: String(comment.audienceId),
      actorHash: comment.audienceHash || null,
      actorName: comment.authorName,
      body: comment.bodyText,
      createdAt: comment.createdAt,
      commentHash: comment.parentHash || comment.hash,
      replyHash: comment.parentHash ? comment.hash : null,
    };
  }
  return null;
}

// ---- Coverage clock --------------------------------------------------------
// Community escalations do NOT use the ticket SLA's Mon-Fri 9-5 ET clock: support
// is spread across timezones, so we count a wide daily window seven days a week
// (default 6am-10pm ET). Detection is always 24/7 — this only governs how fast
// the escalation clock burns, so nobody gets paged at 3am.
// Setting 0-24 over all seven days degenerates to plain wall-clock.
const DAY_MS = 86400000;
const dparts = (est) => { const d = new Date(est); return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), day: d.getUTCDate(), h: d.getUTCHours(), dow: d.getUTCDay() }; };
const mkEst = (y, mo, day, h) => Date.UTC(y, mo, day, h, 0, 0, 0);

function coverageFromEnv(env = process.env) {
  return {
    startHour: Number(env.COMMUNITY_COVERAGE_START_HOUR ?? 6),
    endHour: Number(env.COMMUNITY_COVERAGE_END_HOUR ?? 22),
    days: String(env.COMMUNITY_COVERAGE_DAYS || "0,1,2,3,4,5,6").split(",").map(Number).filter((n) => !Number.isNaN(n)),
  };
}

function inCoverage(est, cov) {
  const p = dparts(est);
  return cov.days.includes(p.dow) && p.h >= cov.startHour && p.h < cov.endHour;
}

function nextCoverageStart(est, cov) {
  const p = dparts(est);
  let d = mkEst(p.y, p.mo, p.day, cov.startHour);
  if (est >= d) d += DAY_MS;                                   // today's window already opened
  while (!cov.days.includes(dparts(d).dow)) d += DAY_MS;
  return d;
}

// Deadline `hours` of covered time after `start`, as naive-EST ms.
function coverageDeadline(start, hours, cov) {
  let cur = sla.toEst(start instanceof Date ? start : new Date(start));
  if (!inCoverage(cur, cov)) cur = nextCoverageStart(cur, cov);
  let remaining = hours;
  for (let guard = 0; remaining > 0 && guard < 400; guard++) {
    const p = dparts(cur);
    const left = (mkEst(p.y, p.mo, p.day, cov.endHour) - cur) / 3600000;
    if (left >= remaining) return cur + remaining * 3600000;
    remaining -= left;
    cur = nextCoverageStart(cur, cov);
  }
  return cur;
}

// End of the coverage day that `est` falls in.
function endOfCoverageDay(est, cov) {
  const p = dparts(est);
  return mkEst(p.y, p.mo, p.day, cov.endHour);
}

// ---- Reply / mention SLA ---------------------------------------------------
// 0 = inside SLA, 12 = past 12 covered hours, 24 = past 24.
function slaStage(startIso, now = new Date(), cov = coverageFromEnv()) {
  if (!startIso) return 0;
  const nowEst = sla.toEst(now instanceof Date ? now : new Date(now));
  if (nowEst >= coverageDeadline(startIso, 24, cov)) return 24;
  if (nowEst >= coverageDeadline(startIso, 12, cov)) return 12;
  return 0;
}

// ---- Unanswered "Your Questions" posts -------------------------------------
// Separate clock from the reply SLA: a post nobody on the team has answered gets
// chased at 2 business hours, again at end of that day, and breached at 24.
// Stages are ordinal so `pinged` in the store can gate repeats: 1 → 2 → 3.
const STAGE_FIRST = 1, STAGE_EOD = 2, STAGE_BREACH = 3;

// EOD is anchored to the day the FIRST deadline lands in, not the calendar day of
// the post — otherwise a late-evening post would hit "end of day" before its
// 2-hour check and the stages would fire out of order.
function questionStage(createdAt, now = new Date(), { firstHours = 2, breachHours = 24, coverage } = {}) {
  if (!createdAt) return 0;
  const cov = coverage || coverageFromEnv();
  const nowEst = sla.toEst(now instanceof Date ? now : new Date(now));
  const first = coverageDeadline(createdAt, firstHours, cov);
  const breach = coverageDeadline(createdAt, breachHours, cov);
  if (nowEst >= breach) return STAGE_BREACH;
  if (nowEst >= endOfCoverageDay(first, cov)) return STAGE_EOD;
  if (nowEst >= first) return STAGE_FIRST;
  return 0;
}

function unansweredPostText(post, stage, mention, { firstHours = 2, breachHours = 24 } = {}) {
  const title = post.title ? `*${String(post.title).slice(0, 140)}*` : "This post";
  const link = post.url ? ` <${post.url}|Open in Community →>` : "";
  if (stage >= STAGE_BREACH) {
    return `🚨 ${mention} — SLA breach: ${title} has had *no reply from the team* after ${breachHours} hours. Please respond.${link}`;
  }
  if (stage === STAGE_EOD) {
    return `🌙 ${mention} — end of day and ${title} still has *no reply from the team*. A reply is needed.${link}`;
  }
  return `❓ ${mention} — ${title} has had *no reply from the team* after ${firstHours} hours. A reply is needed.${link}`;
}

// ---- Slack rendering -------------------------------------------------------

function alertText(alert) {
  const url = communityUrl(alert);
  const who = alert.actorName ? `*${alert.actorName}*` : "Someone";
  // No slackId = silently watched: mirror the reply, ping nobody.
  const ping = alert.slackId ? `<@${alert.slackId}> — ` : "";
  const whose = alert.slackId ? "your" : `${alert.ownerName ? alert.ownerName + "'s" : "a team"}`;
  const head = alert.kind === "mention"
    ? `🔔 ${ping}${who} mentioned ${alert.slackId ? "you" : (alert.ownerName || "a team member")} in the community`
    : `💬 ${ping}${who} replied to ${whose} comment`;
  const lines = [head];
  if (alert.actorEmail) lines.push(`📧 ${alert.actorEmail}`);
  const body = excerpt(alert.body || "");
  if (body) lines.push(`>${body}`);
  lines.push(`<${url}|Open in Community →>`);
  return lines.join("\n");
}

function slaPingText(alert, stage) {
  const url = communityUrl(alert);
  const what = alert.kind === "mention" ? "mention" : "reply";
  return stage >= 24
    ? `🚨 <@${alert.slackId}> — this ${what} is still unanswered after *24 hours*. Please reply or 👍 it. <${url}|Open it →>`
    : `⏰ <@${alert.slackId}> — heads up, this ${what} has been waiting *12 hours* with no reply or 👍. <${url}|Open it →>`;
}

module.exports = {
  parseWatchMap, parseActionUrl, communityUrl,
  classifyNotification, classifyReply, classifyMention,
  slaStage, alertText, slaPingText, COMMUNITY_BASE,
  questionStage, unansweredPostText,
  coverageFromEnv, coverageDeadline, endOfCoverageDay, inCoverage,
  STAGE_FIRST, STAGE_EOD, STAGE_BREACH,
};

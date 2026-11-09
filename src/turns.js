// turns — who said what, counted in turns, for the escalation watch (Brandon, 2026-11-05: "if we
// reply twice, and the client replies back to us for a third time without approval of resolution").
// Pure. Messages are [{ id, ts (ms), side: "client" | "us" | "skip", text }], oldest first.
// Design: docs/plans/2026-11-05-escalation-watch-design.md ("The core: counting turns").
const OUR_EMAIL = /@(membership\.io|searchie\.io|searchie\.com)\s*>?\s*$/i;
// Auto-replies, by subject or by how the body opens. A client who mentions being "out of office"
// mid-message is still writing to us, so the body test only looks at the start.
const AUTO_SUBJECT = /^\s*(?:automatic reply|auto(?:matic)?[- ]?(?:reply|response)|autoreply|out of (?:the )?office|ooo\b|undeliverable|delivery status notification|mail delivery (?:failed|subsystem)|returned mail)/i;
const AUTO_BODY = /^\s*(?:this is an automat(?:ed|ic) (?:reply|response|message)|thank you for your (?:email|message)[.,!]? (?:i am|i'm) (?:currently )?(?:out|away)|(?:i am|i'm) (?:currently )?(?:out of (?:the )?office|away from (?:my|the) (?:desk|office)|on (?:annual |parental |maternity )?leave)|auto-?response)/i;

// HubSpot email → side. "EMAIL" is what we sent; forwards and drafts are skipped.
function sideOfEmail(e) {
  const dir = String(e.direction || (e.inbound ? "INCOMING_EMAIL" : "EMAIL")).toUpperCase();
  if (dir === "EMAIL") return "us";
  if (dir !== "INCOMING_EMAIL") return "skip";
  if (OUR_EMAIL.test(String(e.from || ""))) return "skip"; // our team on CC
  if (AUTO_SUBJECT.test(String(e.subject || "")) || AUTO_BODY.test(String(e.text || ""))) return "skip";
  return "client";
}

// Slack message → side. Our own messages carry no user_team in client channels (checked
// 2026-11-05), so a message without another workspace's team is ours only if users.info says staff
// (our team, not a guest): isStaff(userId). Joins, renames, bot posts and tombstones are skipped.
const PERSON_SUBTYPES = new Set([undefined, "", "thread_broadcast", "file_share", "me_message"]);
function sideOfSlack(m, { ourTeam = "T0J5WJFQT", isStaff = () => false } = {}) {
  if (!m || !m.user || m.bot_id || !PERSON_SUBTYPES.has(m.subtype)) return "skip";
  if (m.user_team && m.user_team !== ourTeam) return "client";
  return isStaff(m.user) ? "us" : "client";
}

// Consecutive messages from the same side are one turn (a client's burst of three emails, our two
// back-to-back replies). A turn's id is its first message's id.
function toTurns(msgs) {
  const out = [];
  for (const m of msgs) {
    if (m.side === "skip") continue;
    const last = out[out.length - 1];
    if (last && last.side === m.side) { last.msgs.push(m); last.lastTs = m.ts; }
    else out.push({ side: m.side, id: m.id, firstTs: m.ts, lastTs: m.ts, msgs: [m] });
  }
  return out;
}

const DAY = 864e5;

// The current episode: from the client turn where the count last (re)started, to the end. A count
// restarts at the next client turn after a close or ✅ resolve (resets, ms), after 14+ days of quiet,
// or at a client turn marked "new topic" (restartIds: that turn's id). An episode always starts on
// a client turn: an opening message from us doesn't count.
function currentEpisode(turns, { resets = [], restartIds = [], quietDays = 14 } = {}) {
  let start = -1, pending = false;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i], prev = turns[i - 1];
    if (prev && resets.some((r) => r > prev.lastTs && r <= t.firstTs)) pending = true;
    if (t.side !== "client") continue;
    const quiet = prev && t.firstTs - prev.lastTs >= quietDays * DAY;
    if (start < 0 || pending || quiet || restartIds.includes(t.id)) { start = i; pending = false; }
  }
  if (start < 0) return null;
  const ep = turns.slice(start);
  return { id: ep[0].id, startTs: ep[0].firstTs, turns: ep, clientTurns: ep.filter((t) => t.side === "client").length, last: ep[ep.length - 1] };
}

// The escalation moment: the client's 3rd turn after two of ours, with nothing from us since.
const atTurnThree = (ep) => !!ep && ep.last.side === "client" && ep.clientTurns === 3;
// From there on (Brandon, 2026-11-09: "Unresolved turns should warn once"): their 3rd turn or any
// later one, while nothing from us has come since.
const fromTurnThree = (ep) => !!ep && ep.last.side === "client" && ep.clientTurns >= 3;

const ORD = ["zeroth", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const ordinal = (n) => ORD[n] || `${n}${[11, 12, 13].includes(n % 100) ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;

module.exports = { sideOfEmail, sideOfSlack, toTurns, currentEpisode, atTurnThree, fromTurnThree, ordinal };

// SLA math for support tickets — a JS port of Jamal's sla-alert-bot core
// (src/config.py + src/sla_calculator.py), adapted for the DA: instead of a
// webhook to an alerts channel, the caller replies into the ticket's own Slack
// thread and @mentions the owner.
//
// Business-hours model: Mon–Fri 9am–5pm America/New_York. SLA hours are counted
// in BUSINESS hours from the SLA start (the customer's last message, else the
// ticket's creation). Warning fires at 75% of the window elapsed, breach at 100%.
//
// All internal arithmetic runs in "naive-EST" milliseconds: an absolute instant
// shifted by its New-York UTC offset so the UTC-accessors on a Date read as EST
// wall-clock. This keeps the business-hour stepping DST-correct at the endpoints
// and fully deterministic for tests (inject `now`), independent of the host TZ.

const NY = "America/New_York";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const Priority = { P1: "P1", P2: "P2", P3: "P3", P4: "P4" };
const Tier = { ENTERPRISE: "enterprise", SCALE: "scale", GROW: "grow", START: "start" };

// (priority|tier) -> SLA business hours. Tier only bites for P1/P2; P3/P4 are 24h.
const SLA_HOURS = {
  "P1|enterprise": 2, "P1|scale": 8, "P1|grow": 8, "P1|start": 8,
  "P2|enterprise": 8, "P2|scale": 24, "P2|grow": 24, "P2|start": 24,
  "P3|enterprise": 24, "P3|scale": 24, "P3|grow": 24, "P3|start": 24,
  "P4|enterprise": 24, "P4|scale": 24, "P4|grow": 24, "P4|start": 24,
};
// ACV ($) -> tier (first threshold met wins, descending).
const TIER_THRESHOLDS = [
  [15000, Tier.ENTERPRISE], [5995, Tier.ENTERPRISE], [2190, Tier.SCALE],
  [1190, Tier.GROW], [490, Tier.START], [0, Tier.START],
];
const PRIORITY_MAP = { LOW: Priority.P4, MEDIUM: Priority.P3, HIGH: Priority.P2, CRITICAL: Priority.P1 };

const BUSINESS_START_HOUR = 9, BUSINESS_END_HOUR = 17, AFTER_2PM_CUTOFF = 14, NEXT_DAY_DEADLINE_HOUR = 11;
const WARNING_THRESHOLD = 0.75;
const DEFAULT_PRIORITY = Priority.P3, DEFAULT_TIER = Tier.GROW;
const DAY_MS = 86400000;

function getSlaHours(priority, tier) { return SLA_HOURS[`${priority}|${tier}`] ?? 24; }
function tierFromAcv(acv) { for (const [t, tier] of TIER_THRESHOLDS) if (acv >= t) return tier; return DEFAULT_TIER; }
function mapPriority(hs) { return PRIORITY_MAP[String(hs || "").toUpperCase()] || DEFAULT_PRIORITY; }

// (wall-clock-as-UTC) minus (real UTC) for a given instant in NY, in ms. ~ -5h/-4h.
function nyOffsetMs(date) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: NY, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(date).reduce((a, x) => ((a[x.type] = x.value), a), {});
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour === "24" ? 0 : p.hour, p.minute, p.second);
  return asUTC - date.getTime();
}
// absolute instant (Date) -> naive-EST ms (UTC-accessors then read as EST wall-clock)
function toEst(date) { return date.getTime() + nyOffsetMs(date); }

const parts = (est) => { const d = new Date(est); return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), day: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), dow: d.getUTCDay() }; };
const mk = (y, mo, day, h, mi) => Date.UTC(y, mo, day, h, mi, 0, 0);

function isBusinessHours(est) {
  const p = parts(est);
  if (p.dow === 0 || p.dow === 6) return false;
  if (p.h < BUSINESS_START_HOUR || p.h >= BUSINESS_END_HOUR) return false;
  return true;
}
function nextBusinessDayStart(est) {
  const p = parts(est);
  let d = mk(p.y, p.mo, p.day, BUSINESS_START_HOUR, 0) + DAY_MS; // tomorrow 9am
  while (parts(d).dow === 0 || parts(d).dow === 6) d += DAY_MS;
  return d;
}

function sameDayDeadline(startEst) {
  let s = startEst;
  if (!isBusinessHours(s)) s = nextBusinessDayStart(s);
  const p = parts(s);
  if (p.h < AFTER_2PM_CUTOFF) return mk(p.y, p.mo, p.day, BUSINESS_END_HOUR, 0); // 5pm same day
  const nd = parts(nextBusinessDayStart(s));
  return mk(nd.y, nd.mo, nd.day, NEXT_DAY_DEADLINE_HOUR, 0); // 11am next business day
}
function hoursDeadline(startEst, slaHours) {
  let cur = isBusinessHours(startEst) ? startEst : nextBusinessDayStart(startEst);
  let remaining = slaHours;
  while (remaining > 0) {
    const hoursUntilClose = BUSINESS_END_HOUR - parts(cur).h; // integer-hour, matches reference
    if (hoursUntilClose >= remaining) return cur + remaining * 3600000;
    remaining -= hoursUntilClose;
    cur = nextBusinessDayStart(cur);
  }
  return cur;
}
// Business minutes (Mon-Fri 09:00-17:00 ET) between two naive-EST instants. Used
// for "how overdue": wall-clock minutes made a Friday-noon breach read "70h
// overdue" on Monday morning when only ~6 business hours had passed.
function businessMinutesBetween(fromEst, toEstMs) {
  if (!(toEstMs > fromEst)) return 0;
  let total = 0, cur = fromEst;
  while (cur < toEstMs) {
    const p = parts(cur);
    if (p.dow !== 0 && p.dow !== 6) {
      const s = Math.max(cur, mk(p.y, p.mo, p.day, BUSINESS_START_HOUR, 0));
      const e = Math.min(toEstMs, mk(p.y, p.mo, p.day, BUSINESS_END_HOUR, 0));
      if (e > s) total += e - s;
    }
    cur = mk(p.y, p.mo, p.day, 0, 0) + DAY_MS; // next midnight
  }
  return Math.round(total / 60000);
}

function calculateDeadline(startEst, priority, tier) {
  const sameDay = (priority === Priority.P1 && tier !== Tier.ENTERPRISE) ||
                  (priority === Priority.P2 && tier === Tier.ENTERPRISE);
  return sameDay ? sameDayDeadline(startEst) : hoursDeadline(startEst, getSlaHours(priority, tier));
}

// Public: resolve SLA state for a ticket. `now`, `createdAt`, `lastCustomerResponseAt`
// are Dates/ISO strings; hsPriority is the raw HubSpot value; acv may be null.
function slaStatusFor({ createdAt, lastCustomerResponseAt, hsPriority, acv }, now = new Date()) {
  const priority = mapPriority(hsPriority);
  const tier = acv != null && acv > 0 ? tierFromAcv(acv) : DEFAULT_TIER;
  const startEst = toEst(new Date(lastCustomerResponseAt || createdAt));
  const nowEst = toEst(now instanceof Date ? now : new Date(now));
  const deadlineEst = calculateDeadline(startEst, priority, tier);

  let status = "ok";
  if (nowEst >= deadlineEst) status = "breached";
  else {
    // 75% of the BUSINESS window (wall-clock put the warning at night/weekends).
    const total = businessMinutesBetween(startEst, deadlineEst);
    status = total > 0 && businessMinutesBetween(startEst, nowEst) / total >= WARNING_THRESHOLD ? "warning" : "ok";
  }
  return { status, priority, tier, deadlineEst, nowEst, overdueMinutes: Math.max(0, Math.round((nowEst - deadlineEst) / 60000)),
    overdueBusinessMinutes: businessMinutesBetween(deadlineEst, nowEst) };
}

function isBusinessHoursNow(now = new Date()) { return isBusinessHours(toEst(now instanceof Date ? now : new Date(now))); }

// The ticket stage must mean the ball is in OUR court for an SLA to be running.
function stageIsOurCourt(stageName) {
  const s = String(stageName || "");
  return /waiting on us/i.test(s) || /\bnew\b/i.test(s);
}

const PRIORITY_LABEL = { P1: "P1 Critical", P2: "P2 High", P3: "P3 Standard", P4: "P4 Low" };
function fmtEst(est) {
  const p = parts(est);
  let h = p.h % 12; if (h === 0) h = 12;
  const ap = p.h < 12 ? "AM" : "PM";
  return `${MONTHS[p.mo]} ${p.day}, ${h}:${String(p.mi).padStart(2, "0")} ${ap} EST`;
}
function fmtOverdueBusiness(mins) {
  const m = Math.max(0, Math.round(mins || 0));
  if (m < 60) return `overdue by ${m} business minute${m === 1 ? "" : "s"}`;
  const h = Math.round(m / 30) / 2; // nearest half hour
  return `overdue by ${h} business hour${h === 1 ? "" : "s"}`;
}
function fmtOverdue(mins) {
  if (mins < 60) return `${mins}m overdue`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m overdue`;
}

// Concise in-thread replies. The ticket's subject + HubSpot link already sit in
// the card above, so these lead with the SLA state, the owner ping, and the when.
function warningReply({ priority, tier, deadlineEst, mention }) {
  return `⚠️ *SLA warning* — ${mention} this ${PRIORITY_LABEL[priority]} · ${tier[0].toUpperCase() + tier.slice(1)} ticket is past 75% of its SLA window. Response due by *${fmtEst(deadlineEst)}*.`;
}
function breachReply({ priority, tier, deadlineEst, overdueMinutes, overdueBusinessMinutes, mention }) {
  return `🚨 *SLA breach* — ${mention} this ${PRIORITY_LABEL[priority]} · ${tier[0].toUpperCase() + tier.slice(1)} ticket missed its SLA (was due *${fmtEst(deadlineEst)}*, ${overdueBusinessMinutes != null ? fmtOverdueBusiness(overdueBusinessMinutes) : fmtOverdue(overdueMinutes)}). Please respond.`;
}

// Deadline N BUSINESS hours after `start` (Date | ISO), in naive-EST ms. The
// community reply watcher reuses this so its 12h / 24h clock is the same
// Mon-Fri 9-5 ET one the ticket SLA uses.
function businessHoursDeadline(start, hours) {
  return hoursDeadline(toEst(start instanceof Date ? start : new Date(start)), hours);
}

module.exports = {
  Priority, Tier, slaStatusFor, isBusinessHoursNow, stageIsOurCourt,
  mapPriority, tierFromAcv, calculateDeadline, toEst, warningReply, breachReply, businessMinutesBetween, fmtOverdueBusiness,
  fmtEst, PRIORITY_LABEL, businessHoursDeadline,
};

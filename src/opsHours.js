// Posting window for the ticket watch and bug report: Mon-Fri 08:00-18:00
// America/New_York (Brandon, 2026-09-29: standard hours plus 2). The SLA *clock*
// stays sla.js's 09:00-17:00; this only gates when the DA may post.
const TZ = "America/New_York";
const START = Number(process.env.OPS_START_HOUR || 8);
const END = Number(process.env.OPS_END_HOUR || 18);

function nyParts(date) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour12: false, weekday: "short", hour: "2-digit" })
    .formatToParts(date).reduce((a, x) => ((a[x.type] = x.value), a), {});
  return { dow: p.weekday, hour: Number(p.hour === "24" ? 0 : p.hour) };
}

function canPostNow(now = new Date(), { start = START, end = END } = {}) {
  const { dow, hour } = nyParts(now instanceof Date ? now : new Date(now));
  if (dow === "Sat" || dow === "Sun") return false;
  return hour >= start && hour < end;
}

module.exports = { canPostNow };

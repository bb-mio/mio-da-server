// TZ-aware date helpers for the weekly pipeline. Every "day"/"week" is computed
// in WEEKLY_TZ (default America/Toronto = Eastern), so an 11pm-Eastern collector
// and a Friday-5pm-Eastern drafter agree on which day/week they mean regardless
// of the host's own clock settings.
const TZ = process.env.WEEKLY_TZ || "America/Toronto";

// YYYY-MM-DD for an instant, in tz.
function ymdInTz(d = new Date(), tz = TZ) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
}

// Offset (ms) of tz from UTC at `date` such that local = utc + offset.
function tzOffsetMs(date, tz = TZ) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = dtf.formatToParts(date).reduce((a, x) => ((a[x.type] = x.value), a), {});
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUTC - date.getTime();
}

// UTC ms for local midnight of a YYYY-MM-DD in tz.
function zonedMidnightMs(ymd, tz = TZ) {
  const [y, m, d] = ymd.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0);
  return guess - tzOffsetMs(new Date(guess), tz);
}

// { startMs, endMs } spanning the local day `ymd` in tz (half-open).
function dayBoundsMs(ymd, tz = TZ) {
  const startMs = zonedMidnightMs(ymd, tz);
  const next = ymdShift(ymd, 1);
  const endMs = zonedMidnightMs(next, tz);
  return { startMs, endMs };
}

// Shift a YYYY-MM-DD by n calendar days (pure date math, tz-agnostic).
function ymdShift(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

// Monday..Friday YYYY-MM-DD for the ISO week containing `ymd`.
function weekMonFri(ymd = ymdInTz()) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 Sun..6 Sat
  const isoDow = dow === 0 ? 7 : dow;                       // 1 Mon..7 Sun
  const monday = ymdShift(ymd, -(isoDow - 1));
  return [0, 1, 2, 3, 4].map((i) => ymdShift(monday, i));
}

// ISO year+week id like "202629".
function weekId(ymd = ymdInTz()) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay() === 0 ? 7 : dt.getUTCDay();
  dt.setUTCDate(dt.getUTCDate() + 4 - day); // nearest Thursday
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const wk = Math.ceil(((dt - yearStart) / 86400000 + 1) / 7);
  return `${dt.getUTCFullYear()}${String(wk).padStart(2, "0")}`;
}

module.exports = { TZ, ymdInTz, tzOffsetMs, zonedMidnightMs, dayBoundsMs, ymdShift, weekMonFri, weekId };

// Weekly "who used Mio DA, for what" report, DM'd to Brandon.
//
//   node src/weekly/usageReport.js            → prior Mon..Sun, DM it
//   node src/weekly/usageReport.js --dry      → print, don't send
//   node src/weekly/usageReport.js --this     → current week so far
//
// Human invocations and the bot's own automatic ticket drafts are counted
// separately: "who invoked it" is a question about people, and folding the
// autodrafts in would drown that out.

require("../env");

const path = require("path");
const usage = require("../usage");
const { ymdInTz, ymdShift, zonedMidnightMs, TZ } = require("./dates");

const DRY = process.argv.includes("--dry");
const THIS_WEEK = process.argv.includes("--this");
const DM_TARGET = process.env.USAGE_REPORT_DM || process.env.SUPPORT_SPY_USER_ID || "";

// Slack user id -> display name, from SLACK_USER_MAPPING (email -> id) reversed,
// so the report says "paulina" instead of U01J778ALH1.
function nameMap() {
  const out = {};
  try {
    const raw = JSON.parse(process.env.SLACK_USER_MAPPING || "{}");
    // Collect ALL emails per id. A plain `out[id] = name` silently let the last
    // entry win, so when erika@ and jamal@ were both mapped to U01J778ALH1 the
    // report confidently attributed 25 of Erika's invocations to Jamal. If an id
    // is ambiguous, say so rather than picking one and looking authoritative.
    const byId = new Map();
    for (const [email, id] of Object.entries(raw)) {
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(String(email).split("@")[0]);
    }
    for (const [id, names] of byId) {
      out[id] = names.length === 1 ? names[0] : `${names.join("/")} ⚠️ ambiguous id`;
    }
  } catch {}
  return out;
}

// Monday 00:00 local of the week containing `ymd`.
function mondayOf(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const isoDow = dow === 0 ? 7 : dow;
  return ymdShift(ymd, -(isoDow - 1));
}

function windowIso() {
  const today = ymdInTz();
  const thisMon = mondayOf(today);
  const startYmd = THIS_WEEK ? thisMon : ymdShift(thisMon, -7);
  const endYmd = ymdShift(startYmd, 7); // half-open: Mon .. next Mon
  return {
    startYmd,
    endYmd,
    fromIso: new Date(zonedMidnightMs(startYmd)).toISOString(),
    toIso: new Date(zonedMidnightMs(endYmd)).toISOString(),
  };
}

function pct(n, d) { return d ? Math.round((n / d) * 100) : 0; }

function fmtDuration(ms) {
  if (ms == null) return "";
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

function buildReport(rows, win) {
  const names = nameMap();
  const human = rows.filter((r) => r.source !== "auto");
  const label = (r) => names[r.user_id] || r.user_name || r.user_id || "unattributed";

  const lines = [];
  const span = `${win.startYmd} → ${ymdShift(win.endYmd, -1)}`;
  lines.push(`*Mio DA — weekly usage* _(${span}, ${TZ})_`);
  lines.push("");

  if (!human.length) {
    lines.push("_No one invoked the bot this week._");
    return lines.join("\n");
  }

  // Who
  const byUser = {};
  for (const r of human) {
    const k = label(r);
    byUser[k] = byUser[k] || { n: 0, modes: {} };
    byUser[k].n++;
    const m = r.mode || "?";
    byUser[k].modes[m] = (byUser[k].modes[m] || 0) + 1;
  }
  const users = Object.entries(byUser).sort((a, b) => b[1].n - a[1].n);
  lines.push(`*${human.length} invocation${human.length === 1 ? "" : "s"} from ${users.length} ${users.length === 1 ? "person" : "people"}*`);
  for (const [who, v] of users) {
    const modes = Object.entries(v.modes).sort((a, b) => b[1] - a[1]).map(([m, c]) => `${m} ${c}`).join(", ");
    lines.push(`• *${who}* — ${v.n} (${modes})`);
  }
  lines.push("");

  // How it was invoked
  const bySource = {};
  for (const r of human) bySource[r.source || "?"] = (bySource[r.source || "?"] || 0) + 1;
  lines.push("*Entry points:* " + Object.entries(bySource).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(" · "));

  // What was asked. Only rows that actually captured a prompt.
  const asks = human.filter((r) => r.prompt && r.prompt.length > 8);
  if (asks.length) {
    lines.push("");
    lines.push("*What they asked:*");
    for (const r of asks.slice(-12)) {
      const who = label(r);
      const q = r.prompt.length > 130 ? r.prompt.slice(0, 130) + "…" : r.prompt;
      lines.push(`• _${who}_: ${q}`);
    }
    if (asks.length > 12) lines.push(`_…and ${asks.length - 12} more._`);
  }

  // Outcomes. Backfilled rows predate outcome tracking, so they are excluded
  // from the success rate rather than counted as either a success or a failure.
  const tracked = human.filter((r) => r.status === "ok" || r.status === "error");
  if (tracked.length) {
    const ok = tracked.filter((r) => r.status === "ok").length;
    const errs = tracked.filter((r) => r.status === "error");
    lines.push("");
    lines.push(`*Outcome:* ${ok}/${tracked.length} completed (${pct(ok, tracked.length)}%)`);
    const durations = tracked.filter((r) => r.duration_ms).map((r) => r.duration_ms).sort((a, b) => a - b);
    if (durations.length) {
      const median = durations[Math.floor(durations.length / 2)];
      lines.push(`*Median run:* ${fmtDuration(median)} (slowest ${fmtDuration(durations[durations.length - 1])})`);
    }
    if (errs.length) {
      const byErr = {};
      for (const r of errs) {
        const k = String(r.error || "unknown").slice(0, 80);
        byErr[k] = (byErr[k] || 0) + 1;
      }
      lines.push(`*Failures:* ${errs.length}`);
      for (const [e, n] of Object.entries(byErr).sort((a, b) => b[1] - a[1]).slice(0, 5)) {
        lines.push(`• ${n}× ${e}`);
      }
    }
  }

  const untracked = human.filter((r) => r.status === "unknown").length;
  if (untracked) lines.push(`_${untracked} invocation(s) recovered from the log predate outcome tracking, so they have no result recorded._`);

  // Backup LLM. Silence here is the good case, so only speak up when it fired.
  const fell = human.filter((r) => r.fallback_tier);
  if (fell.length) {
    const byTier = {};
    for (const r of fell) byTier[r.fallback_tier] = (byTier[r.fallback_tier] || 0) + 1;
    lines.push("");
    lines.push(`:warning: *Claude was unavailable for ${fell.length} run(s)* — answered by the backup chain:`);
    for (const [t, n] of Object.entries(byTier)) {
      const model = (fell.find((r) => String(r.fallback_tier) === String(t)) || {}).model || "?";
      lines.push(`• tier ${t} (${model}): ${n}`);
    }
  }

  return lines.join("\n");
}

async function main() {
  const win = windowIso();
  const rows = usage.rangeRows(win.fromIso, win.toIso);
  const text = buildReport(rows, win);

  if (DRY || !DM_TARGET) {
    if (!DM_TARGET && !DRY) console.log("(no USAGE_REPORT_DM / SUPPORT_SPY_USER_ID set — printing instead of sending)");
    console.log(text);
    return;
  }

  const { WebClient } = require("@slack/web-api");
  const web = new WebClient(process.env.SLACK_BOT_TOKEN);
  // A DM needs a conversation with the user opened first; the id from
  // conversations.open is what chat.postMessage wants as `channel`.
  const conv = await web.conversations.open({ users: DM_TARGET });
  await web.chat.postMessage({
    channel: conv.channel.id,
    text: "Mio DA — weekly usage",
    blocks: [{ type: "markdown", text }],
  });
  console.log(`sent weekly usage report to ${DM_TARGET} (${rows.length} row(s) in window)`);
}

main()
  .catch((e) => { console.error("usage report failed:", e.message); process.exitCode = 1; })
  .finally(() => usage.close());

module.exports = { buildReport, windowIso };

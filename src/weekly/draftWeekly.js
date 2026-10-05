#!/usr/bin/env node
// Weekly update drafter — launchd (com.mioda.weekly-draft) Fridays 1:00 PM ET, two
// hours before the form's 3:00 PM deadline (Brandon, 2026-10-05).
//
// Finds this week's form link in #0-announcements, reads the form's questions, drafts
// one answer per question in Brandon's voice from the week (tickets, his Slack, his DA
// asks and the DA commits), and DMs him the draft. Approve opens the prefilled form in
// his own signed-in browser; Give feedback redrafts (slackActions.js on the live server).
//
// Usage:
//   node draftWeekly.js                         draft + DM this week
//   node draftWeekly.js --dry                   print the draft, no DM
//   node draftWeekly.js --day 2026-10-02        the week containing that day
//   node draftWeekly.js --resuggest --week W --feedback "..."   redraft with notes
require("../env");
const fs = require("fs");
const path = require("path");
const { spawn, execFileSync } = require("child_process");
const { WebClient } = require("@slack/web-api");
const { createWeeklyStore } = require("./weeklyStore");
const { ymdInTz, weekMonFri, weekId: weekIdOf, dayBoundsMs, ymdShift } = require("./dates");
const { latestAnnouncedForm, fetchForm, firstJsonObject } = require("./weeklyForm");
const { renderBlocks, fitUrl, FEELING_TYPE } = require("./weeklyDm");

const DM_USER = process.env.WEEKLY_DM_USER || "U07EHN238HZ"; // Brandon
const DEFAULT_FORM = process.env.WEEKLY_FORM_ID || "1FAIpQLSdunTToE7DNvpZvOLVEr7WzUseR-RXeS5R_0QX9GTwnLYaAug";
const ROOT = path.join(__dirname, "..", "..");
const DATA_DIR = path.join(ROOT, "data", "weekly");
const ANSWER_BUDGET = 1800; // characters across all answers; keeps the link well under 3,000

function log(...a) { console.log(new Date().toISOString(), "[weekly-draft]", ...a); }
function arg(name) { const i = process.argv.indexOf(name); return i >= 0 ? (process.argv[i + 1] || true) : null; }

// This week's form: the newest link in #0-announcements, else the last one we used.
async function resolveForm(store) {
  let note = "";
  let formId = null;
  try { const hit = await latestAnnouncedForm(); if (hit) formId = hit.formId; } catch (e) { log("announcements read failed:", e.message); }
  const last = store.getMeta("weekly:formId");
  if (!formId) { formId = last || DEFAULT_FORM; note = "no form link posted this week, used the last one"; }
  else if (last && last !== formId) note = "new form this week";
  let questions;
  try { questions = (await fetchForm(formId)).questions; store.setMeta(`weekly:formQuestions:${formId}`, JSON.stringify(questions)); }
  catch (e) {
    const cached = store.getMeta(`weekly:formQuestions:${formId}`);
    if (!cached) throw new Error(`can't read the form's questions: ${e.message}`);
    questions = JSON.parse(cached); log("form fetch failed, using cached questions:", e.message);
  }
  store.setMeta("weekly:formId", formId);
  return { formId, questions, note };
}

// Brandon's DA asks and the DA's commits this week.
function daActivity(store, mon, fri) {
  const from = new Date(dayBoundsMs(mon).startMs).toISOString(), to = new Date(dayBoundsMs(fri).endMs).toISOString();
  let asks = [];
  try { asks = store.db.prepare("SELECT ts, action, mode, prompt FROM usage WHERE user_id = ? AND ts >= ? AND ts < ? ORDER BY ts").all(DM_USER, from, to); } catch {}
  let commits = [];
  try { commits = execFileSync("git", ["log", `--since=${mon} 00:00`, `--until=${ymdShift(fri, 1)} 00:00`, "--format=%ad %s", "--date=short"], { cwd: ROOT, encoding: "utf8" }).trim().split("\n").filter(Boolean); } catch {}
  return { asks, commits };
}

function buildContext(week, da, lastWeek) {
  const L = [];
  L.push(`HUBSPOT TICKETS BRANDON HANDLED (${week.tickets.length}):`);
  for (const t of week.tickets.slice(0, 80)) L.push(`  [${t.day}] ${t.subject} (${t.stage || "?"})`);
  if (!week.tickets.length) L.push("  (none recorded)");
  const byCh = {};
  for (const s of week.slack) (byCh[s.channel] = byCh[s.channel] || []).push(s);
  L.push("", `BRANDON'S SLACK MESSAGES (${week.slack.length} across ${Object.keys(byCh).length} channels):`);
  for (const ch of Object.keys(byCh).sort((a, b) => byCh[b].length - byCh[a].length).slice(0, 15)) {
    L.push(`  #${ch} (${byCh[ch].length}):`);
    for (const s of byCh[ch].slice(0, 8)) { const t = s.text.replace(/\s+/g, " ").slice(0, 200); if (t) L.push(`    - ${t}`); }
  }
  L.push("", `WHAT BRANDON ASKED THE DIGITAL ASSISTANT THIS WEEK (${da.asks.length} requests; his work, in his words):`);
  for (const a of da.asks.slice(-40)) L.push(`  [${a.ts.slice(0, 10)} ${a.mode || a.action}] ${String(a.prompt || "").replace(/<[^>|]*\|?([^>]*)>/g, "$1").replace(/\s+/g, " ").slice(0, 160)}`);
  L.push("", `DIGITAL ASSISTANT COMMITS THIS WEEK (features Brandon had built for the support team, ${da.commits.length}):`);
  for (const c of da.commits.slice(0, 40)) L.push(`  ${c}`);
  if (lastWeek) L.push("", `LAST WEEK'S "PRIORITIES FOR NEXT WEEK" ANSWER (follow up on these where the data shows progress; don't repeat last week's wording):`, `  ${lastWeek}`);
  return L.join("\n");
}

function buildPrompt({ monFri, questions, context, feedback, previous }) {
  const [mon, , , , fri] = monFri;
  const keyed = questions.map((q, i) => ({ key: `q${i + 1}`, q }));
  const qs = keyed.map(({ key, q }) => {
    const kind = q.type === FEELING_TYPE && q.choices ? `ONE of exactly these options, copied character for character: ${q.choices.map((c) => JSON.stringify(c)).join(", ")}` : "free text";
    return `${key}: ${q.text}${q.help ? ` (${q.help})` : ""} [${q.required ? "required" : "optional, may be an empty string"}; ${kind}]`;
  }).join("\n");
  return `You are drafting Brandon's weekly update for his lead, for the work week ${mon} to ${fri}. Brandon is Head of Support at membership.io. Write every answer in HIS voice, first person.

QUESTIONS (answer each; the key before the colon is the JSON key):
${qs}

HOW TO ANSWER
- Feeling: pick the option the week's data honestly supports. It is a guess he will check.
- What he worked on: the concrete things, naming real customers and ticket or Jira keys where the data has them. Favor long or hard threads he personally handled, and Digital Assistant features he shipped for the support team, over routine ticket churn.
- Blockers: real ones from the data, framed as decisions or help he needs. Empty string if none.
- Priorities: what actually carries over into next week.
- Anything else: only if there is something real; otherwise an empty string.
- Only use what the source data supports. Never invent tickets, names, numbers or outcomes.
- LENGTH: all answers together under ${ANSWER_BUDGET} characters. "What did you work on" may take up to about 900; every other answer one to three sentences. Short and specific beats long and vague. The answers go into a link that breaks if it gets too long.

STYLE (follow exactly)
- Short, warm, precise. Plain sentences, no promotional or inflated phrasing.
- NO em-dashes or en-dashes. Use periods, commas or parentheses.
- Straight quotes only. No emojis in free-text answers. No forced groups of three.
- Customer-experience language, not database or code terms. Say "membership.io".
${previous ? `\nYOUR PREVIOUS DRAFT (keep what his feedback doesn't change):\n${JSON.stringify(previous)}\n` : ""}${feedback ? `\nBRANDON'S FEEDBACK ON THAT DRAFT (apply it):\n${feedback}\n` : ""}
SOURCE DATA FOR THE WEEK:
${context}

Return ONLY one JSON object, no preamble, no code fence, nothing after it:
{${keyed.map(({ key }) => `"${key}":"..."`).join(",")}}`;
}

function runWorker(promptFile, outFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, "weeklyDraftWorker.js"), promptFile, outFile], { cwd: ROOT, env: process.env, stdio: "inherit" });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
    child.on("error", reject);
  });
}

// Model JSON (q1..qN) → answers by entry id. A feeling answer that isn't one of the
// form's options is dropped (Brandon picks it in the DM) rather than prefilled wrong.
function toAnswers(json, questions) {
  const answers = {};
  questions.forEach((q, i) => {
    let v = String(json[`q${i + 1}`] == null ? "" : json[`q${i + 1}`]).trim();
    if (q.type === FEELING_TYPE && q.choices) v = q.choices.find((c) => c === v) || q.choices.find((c) => v && c.toLowerCase().includes(v.toLowerCase().replace(/^\W+/, ""))) || "";
    else v = v.replace(/[—–]/g, ",").replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
    answers[q.entryId] = v;
  });
  return answers;
}

async function draft({ wid, monFri, questions, context, feedback, previous }) {
  const promptFile = path.join(DATA_DIR, `prompt-${wid}.txt`), outFile = path.join(DATA_DIR, `out-${wid}.txt`);
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    fs.writeFileSync(promptFile, buildPrompt({ monFri, questions, context, feedback, previous }) + (attempt > 1 ? `\n\nYour last reply could not be used (${lastErr}). Return exactly one JSON object and nothing else.` : ""));
    await runWorker(promptFile, outFile);
    try {
      const answers = toAnswers(firstJsonObject(fs.readFileSync(outFile, "utf8")), questions);
      const missing = questions.filter((q) => q.required && q.type !== FEELING_TYPE && !answers[q.entryId]);
      if (missing.length) throw new Error(`required answers missing: ${missing.map((q) => q.text).join("; ")}`);
      return answers;
    } catch (e) { lastErr = e.message; log(`draft attempt ${attempt} unusable: ${e.message}`); }
  }
  throw new Error(lastErr);
}

async function main() {
  const dry = process.argv.includes("--dry");
  const resuggest = process.argv.includes("--resuggest");
  const feedback = resuggest ? String(arg("--feedback") || "") : "";
  const ref = String(arg("--day") || ymdInTz());
  const wid = String(arg("--week") || weekIdOf(ref));
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const store = createWeeklyStore();
  const prior = (() => { try { return JSON.parse(store.getMeta(`weekly:${wid}`) || "null"); } catch { return null; } })();
  const monFri = resuggest && prior ? prior.monFri : weekMonFri(ref);
  const [mon, , , , fri] = monFri;

  // Today isn't in the nightly rollup yet at 1 PM: collect it now (the 11 PM run redoes it).
  if (!resuggest && !process.argv.includes("--no-collect") && ref === ymdInTz()) {
    try { execFileSync(process.execPath, [path.join(__dirname, "collectDaily.js"), ref], { cwd: ROOT, stdio: "inherit", timeout: 5 * 60 * 1000 }); }
    catch (e) { log("today's collect failed, drafting from the nightly data:", e.message); }
  }

  const form = resuggest && prior ? { formId: prior.formId, questions: prior.questions, note: prior.formNote } : await resolveForm(store);
  const week = store.getWeek(mon, fri);
  const da = daActivity(store, mon, fri);
  const lastWeekRec = (() => { try { return JSON.parse(store.getMeta(`weekly:${weekIdOf(ymdShift(mon, -3))}`) || "null"); } catch { return null; } })();
  const prioQ = form.questions.find((q) => /priorit/i.test(q.text));
  const lastWeek = lastWeekRec && prioQ && lastWeekRec.answers ? lastWeekRec.answers[prioQ.entryId] : null;
  const context = buildContext(week, da, lastWeek);
  log(`week ${wid} (${mon}..${fri}): ${week.tickets.length} tickets, ${week.slack.length} slack, ${da.asks.length} DA asks, ${da.commits.length} commits; form ${form.formId}${form.note ? ` (${form.note})` : ""}; drafting${feedback ? " with feedback" : ""}…`);

  const answers = await draft({ wid, monFri, questions: form.questions, context, feedback, previous: resuggest && prior ? prior.answers : null });
  const record = {
    weekId: wid, monFri, formId: form.formId, questions: form.questions, answers, formNote: form.note || "",
    sources: `${week.tickets.length} tickets, ${week.slack.length} Slack messages, ${da.asks.length} DA requests, ${da.commits.length} DA commits`,
    generatedAt: new Date().toISOString(), dm: prior && prior.dm, feedback: [...((prior && prior.feedback) || []), ...(feedback ? [feedback] : [])],
  };
  const fit = fitUrl(record.formId, answers);
  log(`link ${fit.url.length} chars${Object.keys(fit.trimmed).length ? ", shortened to fit" : ""}`);

  if (dry) {
    console.log("\n=== DRAFT (dry run, not sent) ===");
    for (const q of form.questions) console.log(`\n${q.text}${q.required ? " *" : ""}\n${answers[q.entryId] || "(blank)"}`);
    console.log(`\nApprove link (${fit.url.length} chars):\n${fit.url}`);
    store.close();
    return;
  }

  const web = new WebClient(process.env.SLACK_BOT_TOKEN);
  const channel = (record.dm && record.dm.channel) || (await web.conversations.open({ users: DM_USER })).channel.id;
  const blocks = renderBlocks(record);
  if (resuggest && record.dm && record.dm.ts) {
    await web.chat.update({ channel, ts: record.dm.ts, text: "Weekly update draft (redrafted)", blocks });
  } else {
    const r = await web.chat.postMessage({ channel, text: "Your weekly update draft is ready (due 3:00 PM)", blocks });
    record.dm = { channel, ts: r.ts };
  }
  store.setMeta(`weekly:${wid}`, JSON.stringify(record));
  store.close();
  log(`DM'd ${resuggest ? "redraft" : "draft"} for week ${wid} (ts ${record.dm.ts})`);
}

module.exports = { buildPrompt, toAnswers, buildContext };

if (require.main === module) main().catch((e) => {
  log("fatal:", e.message);
  // Say so in the DM: a silent failure is how the Sep 25 and Oct 2 drafts went missing.
  if (!process.argv.includes("--dry")) {
    new WebClient(process.env.SLACK_BOT_TOKEN).conversations.open({ users: DM_USER })
      .then((im) => new WebClient(process.env.SLACK_BOT_TOKEN).chat.postMessage({ channel: im.channel.id, text: `⚠️ I couldn't draft your weekly update this time (${e.message.slice(0, 200)}). The form is due 3:00 PM: <https://docs.google.com/forms/d/e/${DEFAULT_FORM}/viewform|open it here>.` }))
      .catch(() => {}).finally(() => process.exit(1));
  } else process.exit(1);
});

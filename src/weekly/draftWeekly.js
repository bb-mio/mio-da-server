#!/usr/bin/env node
// Weekly drafter — launchd @ Fri 17:00 America/Toronto.
// Reads the week's saved rollup, has claude draft the four Lattice check-in
// answers in Brandon's voice, and DMs him the draft with Approve / Resuggest
// buttons. Approve is handled by the live server (see weekly/slackActions.js).
//
// Usage:
//   node draftWeekly.js                       generate + DM this week's draft
//   node draftWeekly.js --week 202629         a specific ISO week
//   node draftWeekly.js --dry                 print the draft, do not DM
//   node draftWeekly.js --resuggest --week W --feedback "..."   regenerate w/ notes
require("../env");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { WebClient } = require("@slack/web-api");
const { createWeeklyStore } = require("./weeklyStore");
const { ymdInTz, weekMonFri, weekId: weekIdOf } = require("./dates");

const DM_USER = process.env.WEEKLY_DM_USER || "U07EHN238HZ"; // Brandon
const DATA_DIR = path.join(__dirname, "..", "..", "data", "weekly");

// The four Lattice weekly questions (stable entity ids, shared with the main-Mac
// TicketSummary cache). key → { entityId, text }.
const QUESTIONS = {
  happy:      { entityId: "00283be4-31a4-4138-bd42-38138d997d4c", text: "What was something that made you happy this week?" },
  progress:   { entityId: "bdbdef3e-50fa-4633-94bd-39a86d32256f", text: "What progress did you make on your projects/tasks this week?" },
  challenges: { entityId: "33524e01-5266-4c88-9446-5ab7fc2c2c02", text: "Were there any challenges or obstacles you encountered during the week?" },
  resources:  { entityId: "13bbee62-4723-4cd1-abeb-55339cd81410", text: "Are there any materials or resources you require to complete your tasks more efficiently?" },
};
const KEYS = ["happy", "progress", "challenges", "resources"];

function log(...a) { console.log(new Date().toISOString(), "[weekly-draft]", ...a); }
function arg(name) { const i = process.argv.indexOf(name); return i >= 0 ? (process.argv[i + 1] || true) : null; }

function buildContext(week) {
  const lines = [];
  lines.push(`TICKETS BRANDON HANDLED (${week.tickets.length}):`);
  if (!week.tickets.length) lines.push("  (none recorded)");
  for (const t of week.tickets.slice(0, 120)) {
    lines.push(`  [${t.day}] ${t.subject}`);
  }
  lines.push("");
  // Group Slack by channel for a readable digest.
  const byCh = {};
  for (const s of week.slack) (byCh[s.channel] = byCh[s.channel] || []).push(s);
  lines.push(`SLACK ACTIVITY (${week.slack.length} messages across ${Object.keys(byCh).length} channels):`);
  for (const ch of Object.keys(byCh).sort((a, b) => byCh[b].length - byCh[a].length)) {
    lines.push(`  #${ch} (${byCh[ch].length}):`);
    for (const s of byCh[ch].slice(0, 8)) {
      const txt = s.text.replace(/\s+/g, " ").slice(0, 180);
      if (txt) lines.push(`    - ${txt}`);
    }
  }
  return lines.join("\n");
}

function buildPrompt(monFri, context, feedback) {
  const [mon, , , , fri] = monFri;
  return `You are drafting Brandon's weekly Lattice check-in for the work week ${mon} to ${fri}.
Brandon is Head of Support at membership.io. Write the four answers below in HIS voice.

STYLE RULES (follow exactly):
- Short, warm, precise. Plain sentences over inflated or promotional phrasing.
- NO em-dashes. Use periods, commas, or parentheses instead.
- Straight quotes only. No curly quotes. No emojis. No forced rule-of-three.
- Customer-experience language, not database or code terms.
- Only use what the source data below supports. Do not fabricate tickets, names, or outcomes.
- Refer to the platform as "membership.io".

Answer these four questions, 2 to 4 sentences each:
1. happy: something genuine that made him happy this week.
2. progress: concrete progress (specific tickets, threads, or project work).
3. challenges: real blockers or obstacles from the data.
4. resources: honest asks, or "nothing right now".
${feedback ? `\nBRANDON'S REVISION NOTES (apply these): ${feedback}\n` : ""}
SOURCE DATA FOR THE WEEK:
${context}

Return ONLY a JSON object, no preamble, no code fence, exactly:
{"happy":"...","progress":"...","challenges":"...","resources":"..."}`;
}

function extractJson(text) {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e <= s) throw new Error("no JSON object in model output");
  return JSON.parse(text.slice(s, e + 1));
}

function runWorker(promptFile, outFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, "weeklyDraftWorker.js"), promptFile, outFile],
      { cwd: path.join(__dirname, "..", ".."), env: process.env, stdio: "inherit" });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
    child.on("error", reject);
  });
}

function draftBlocks(monFri, answers, counts, wid) {
  const [mon, , , , fri] = monFri;
  const blocks = [
    { type: "header", text: { type: "plain_text", text: `Weekly check-in draft` } },
    { type: "context", elements: [{ type: "mrkdwn", text: `*${mon} to ${fri}* · ${counts.tickets} tickets · ${counts.slack} Slack messages` }] },
  ];
  for (const k of KEYS) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*${QUESTIONS[k].text}*\n${answers[k]}` } });
  }
  blocks.push({ type: "divider" });
  blocks.push({
    type: "section", block_id: "weekly_feeling_block",
    text: { type: "mrkdwn", text: "*How are you feeling? (1–5)*" },
    accessory: {
      type: "static_select", action_id: "weekly_feeling",
      placeholder: { type: "plain_text", text: "Pick 1–5" },
      options: [1, 2, 3, 4, 5].map((n) => ({ text: { type: "plain_text", text: String(n) }, value: String(n) })),
    },
  });
  blocks.push({
    type: "actions", block_id: "weekly_controls",
    elements: [
      { type: "button", style: "primary", text: { type: "plain_text", text: "Approve & submit" }, action_id: "weekly_approve", value: wid },
      { type: "button", text: { type: "plain_text", text: "Resuggest" }, action_id: "weekly_resuggest", value: wid },
    ],
  });
  return blocks;
}

(async () => {
  const dry = process.argv.includes("--dry");
  const resuggest = process.argv.includes("--resuggest");
  const feedback = resuggest ? String(arg("--feedback") || "") : "";
  // Week reference: launchd runs Friday so "today" is in-week. `--day YYYY-MM-DD`
  // targets the week containing that day (used for testing/backfill).
  const ref = String(arg("--day") || ymdInTz());
  const wid = String(arg("--week") || weekIdOf(ref));
  const monFri = weekMonFri(ref);
  const [mon, , , , fri] = monFri;

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const store = createWeeklyStore();
  let week;
  try { week = store.getWeek(mon, fri); }
  finally { /* keep store open; used again below */ }

  const context = buildContext(week);
  const prompt = buildPrompt(monFri, context, feedback);
  const promptFile = path.join(DATA_DIR, `prompt-${wid}.txt`);
  const outFile = path.join(DATA_DIR, `out-${wid}.txt`);
  fs.writeFileSync(promptFile, prompt);
  log(`week ${wid} (${mon}..${fri}): ${week.tickets.length} tickets, ${week.slack.length} slack — drafting${feedback ? " (resuggest)" : ""}…`);

  await runWorker(promptFile, outFile);
  const raw = fs.readFileSync(outFile, "utf8");
  let answers;
  try { answers = extractJson(raw); }
  catch (e) { log("could not parse model output:", e.message, "\n---\n", raw.slice(0, 500)); store.close(); process.exit(1); }

  for (const k of KEYS) if (!answers[k]) { log(`missing answer: ${k}`); }

  // Persist answers keyed by Lattice entity id for the approve handler.
  const byEntity = {};
  for (const k of KEYS) byEntity[QUESTIONS[k].entityId] = String(answers[k] || "").trim();
  const record = { weekId: wid, monFri, keyed: answers, answers: byEntity, generatedAt: new Date().toISOString() };

  if (dry) {
    console.log("\n=== DRAFT (dry run, not DM'd) ===");
    for (const k of KEYS) console.log(`\n[${k}] ${QUESTIONS[k].text}\n${answers[k]}`);
    store.setMeta(`weekly:${wid}`, JSON.stringify(record));
    store.close();
    return;
  }

  const web = new WebClient(process.env.SLACK_BOT_TOKEN);
  const im = await web.conversations.open({ users: DM_USER });
  const channel = im.channel.id;
  const blocks = draftBlocks(monFri, answers, { tickets: week.tickets.length, slack: week.slack.length }, wid);

  // If resuggesting and we have a prior DM ts, update it in place; else post new.
  const prior = store.getMeta(`weekly:${wid}`);
  let priorTs = null;
  try { priorTs = prior && JSON.parse(prior).dm && JSON.parse(prior).dm.ts; } catch {}

  let ts;
  if (resuggest && priorTs) {
    await web.chat.update({ channel, ts: priorTs, text: "Weekly check-in draft (revised)", blocks });
    ts = priorTs;
  } else {
    const r = await web.chat.postMessage({ channel, text: "Weekly check-in draft ready for review", blocks });
    ts = r.ts;
  }
  record.dm = { channel, ts };
  store.setMeta(`weekly:${wid}`, JSON.stringify(record));
  store.close();
  log(`DM'd draft for week ${wid} to ${DM_USER} (ts ${ts})`);
})().catch((e) => { console.error("[weekly-draft] fatal:", e); process.exit(1); });

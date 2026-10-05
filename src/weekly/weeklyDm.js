// weeklyDm — the weekly update DM, shared by the Friday drafter (draftWeekly.js) and
// the live server's button handlers (slackActions.js), so a feeling change or a
// redraft re-renders the same message with a rebuilt Approve link.
//
// record = { weekId, monFri, formId, questions: [{entryId, text, type, choices, required}],
//            answers: {entryId: text}, trimmed: {entryId: fullText}, approvedAt, formNote }
const { prefillUrl, MAX_URL } = require("./weeklyForm");
const { ymdInTz } = require("./dates");

// "due today 3:00 PM" on the Friday; the date otherwise (a redraft, a backfill, a test).
function dueNote(fri, today = ymdInTz()) {
  if (fri === today) return "due today 3:00 PM";
  const d = new Date(`${fri}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  return fri < today ? `was due ${d}, 3:00 PM` : `due ${d}, 3:00 PM`;
}

const FEELING_TYPE = 2; // multiple choice

// Pure: the prefilled link, shortened to fit if it must. The longest paragraph answer
// loses whole sentences (then words) until the link fits; the full text is kept in
// `trimmed` so the DM can show what to paste back.
function fitUrl(formId, answers, maxLen = MAX_URL) {
  const a = { ...answers };
  const trimmed = {};
  let url = prefillUrl(formId, a);
  while (url.length > maxLen) {
    const [id, text] = Object.entries(a).filter(([, v]) => v && String(v).length > 40).sort((x, y) => String(y[1]).length - String(x[1]).length)[0] || [];
    if (!id) break;
    if (!(id in trimmed)) trimmed[id] = text;
    const sentences = String(text).split(/(?<=[.!?])\s+/);
    a[id] = sentences.length > 1 ? sentences.slice(0, -1).join(" ") : String(text).split(" ").slice(0, -5).join(" ") + "…";
    url = prefillUrl(formId, a);
  }
  return { url, answers: a, trimmed };
}

const clip = (s, n) => (String(s || "").length > n ? String(s).slice(0, n - 1) + "…" : String(s || ""));

function renderBlocks(record, today) {
  const [mon, , , , fri] = record.monFri;
  const fit = fitUrl(record.formId, record.answers);
  const blocks = [
    { type: "header", text: { type: "plain_text", text: "Weekly update draft" } },
    { type: "context", elements: [{ type: "mrkdwn", text: `*${mon} to ${fri}* · ${dueNote(fri, today)}${record.sources ? ` · ${record.sources}` : ""}${record.formNote ? ` · ${record.formNote}` : ""}` }] },
  ];
  for (const q of record.questions) {
    const ans = record.answers[q.entryId];
    if (q.type === FEELING_TYPE && q.choices) {
      const opts = q.choices.map((c) => ({ text: { type: "plain_text", text: clip(c, 75) }, value: c.slice(0, 150) }));
      const initial = opts.find((o) => o.value === ans);
      blocks.push({
        type: "section", block_id: "weekly_feeling_block",
        text: { type: "mrkdwn", text: `*${q.text}*${q.required ? "" : " _(optional)_"}\n${ans ? "My guess, yours to change:" : "Pick one:"}` },
        accessory: { type: "static_select", action_id: "weekly_feeling", placeholder: { type: "plain_text", text: "Pick one" }, options: opts, ...(initial ? { initial_option: initial } : {}) },
      });
      continue;
    }
    const body = ans ? clip(ans, 2800) : "_(left blank)_";
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*${q.text}*${q.required ? "" : " _(optional)_"}\n${body}` } });
  }
  const cut = Object.keys(fit.trimmed);
  if (cut.length) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `✂️ The link only fits a shortened "${clip((record.questions.find((q) => q.entryId === cut[0]) || {}).text, 60)}". The full text is above; paste it over the short one before you submit.` }] });
  }
  if (record.approvedAt) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "✅ Approved. The form opened with these answers: check them and tap *Submit* there. (Submitting has to be you: the form records your Google sign-in.)" }] });
    blocks.push({ type: "actions", block_id: "weekly_controls", elements: [{ type: "button", text: { type: "plain_text", text: "Open the form again" }, url: fit.url, action_id: "weekly_reopen", value: record.weekId }] });
  } else {
    blocks.push({
      type: "actions", block_id: "weekly_controls",
      elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "Approve" }, url: fit.url, action_id: "weekly_approve", value: record.weekId },
        { type: "button", text: { type: "plain_text", text: "Give feedback" }, action_id: "weekly_resuggest", value: record.weekId },
      ],
    });
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "Approve opens the Google Form with every answer filled in; you tap Submit. Give feedback redrafts it." }] });
  }
  return blocks;
}

module.exports = { renderBlocks, fitUrl, dueNote, FEELING_TYPE };

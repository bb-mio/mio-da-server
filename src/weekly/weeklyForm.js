// weeklyForm — the Google Form side of the weekly update (Lattice retired 2026-07-31).
//
// Every Friday 8:00 ET a Slack workflow posts the form link in #0-announcements. The
// form has been replaced twice since July, so the drafter reads the newest link each
// week and re-reads the form's questions (their entry ids change with the form).
//
// The form records who submitted from the Google sign-in ("Sign in with NR or Mio email
// ... that is how it is sent to your lead"), so nothing here submits. It builds a
// prefilled link that Brandon opens in his own signed-in browser and submits himself
// (Brandon, 2026-10-05).

const ANNOUNCEMENTS = process.env.WEEKLY_FORM_CHANNEL || "C033SDX327M"; // #0-announcements
// Slack caps a button URL at 3,000 characters, and a ~7KB prefill link failed in
// Brandon's signed-in Chrome while ~3KB worked (2026-09-25). One limit covers both.
const MAX_URL = 3000;
const FORM_LINK = /docs\.google\.com\/forms\/d\/e\/([\w-]{20,})\/viewform/;

// Pure: newest published-form id in a list of Slack messages (newest first, as
// conversations.history returns them). Editor links (/forms/d/<id>/edit) can't be
// prefilled, so only /d/e/<id>/viewform counts.
function findFormId(messages) {
  for (const m of messages || []) {
    const hay = JSON.stringify([m.text, m.blocks, m.attachments]);
    const hit = hay.match(FORM_LINK);
    if (hit) return { formId: hit[1], ts: m.ts };
  }
  return null;
}

// Pure: questions from a viewform page's FB_PUBLIC_LOAD_DATA_.
// item = [itemId, title, description, type, [[entryId, options, required]]];
// type 0 = short answer, 1 = paragraph, 2 = multiple choice.
function parseForm(html) {
  const m = String(html).match(/FB_PUBLIC_LOAD_DATA_ = (.*?);<\/script>/s);
  if (!m) throw new Error("no form data on the page (the form may now require sign-in to view)");
  const data = JSON.parse(m[1]);
  const questions = [];
  for (const item of data[1][1] || []) {
    const spec = item[4] && item[4][0];
    if (!spec) continue; // section header or image
    questions.push({
      entryId: String(spec[0]),
      text: String(item[1] || "").trim(),
      help: item[2] ? String(item[2]).trim() : "",
      type: item[3],
      choices: Array.isArray(spec[1]) && item[3] === 2 ? spec[1].map((o) => String(o[0])) : null,
      required: !!spec[2],
    });
  }
  return { description: String(data[1][0] || ""), questions };
}

// Pure: the prefilled link. URLSearchParams writes spaces as "+", which Google reads
// as spaces and keeps the link short.
function prefillUrl(formId, answers) {
  const q = new URLSearchParams({ usp: "pp_url" });
  for (const [entryId, value] of Object.entries(answers || {})) {
    if (value != null && String(value).trim()) q.append(`entry.${entryId}`, String(value).trim());
  }
  return `https://docs.google.com/forms/d/e/${formId}/viewform?${q.toString()}`;
}

// Pure: the first complete JSON object in model output. The Lattice-era drafter failed
// twice (Sep 25, Oct 2) because the model kept writing after its JSON.
function firstJsonObject(text) {
  const s = String(text || "");
  for (let start = s.indexOf("{"); start >= 0; start = s.indexOf("{", start + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try { return JSON.parse(s.slice(start, i + 1)); } catch { break; }
      }
    }
  }
  throw new Error("no JSON object in model output");
}

// IO: newest form id posted in #0-announcements in the last `days` (user token; the bot
// isn't in that private channel).
async function latestAnnouncedForm({ token = process.env.SLACK_USER_TOKEN, days = 8, http = require("axios") } = {}) {
  const r = await http.get("https://slack.com/api/conversations.history", {
    headers: { Authorization: `Bearer ${token}` }, timeout: 20000,
    params: { channel: ANNOUNCEMENTS, oldest: String(Date.now() / 1000 - days * 86400), limit: 200 },
  });
  if (!r.data.ok) throw new Error(`Slack history: ${r.data.error}`);
  return findFormId(r.data.messages);
}

// IO: the live form's questions.
async function fetchForm(formId, { http = require("axios") } = {}) {
  const r = await http.get(`https://docs.google.com/forms/d/e/${formId}/viewform`, { headers: { "User-Agent": "Mozilla/5.0" }, timeout: 30000, responseType: "text" });
  return parseForm(r.data);
}

module.exports = { findFormId, parseForm, prefillUrl, firstJsonObject, latestAnnouncedForm, fetchForm, MAX_URL, ANNOUNCEMENTS };

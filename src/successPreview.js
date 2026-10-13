// src/successPreview.js
// Parses the success surface's PREVIEW output. The preview run explains the
// situation to the colleague who asked, drafts the customer reply, and writes
// nothing: HubSpot is only touched later, when a human clicks the button, and
// then it files this exact draft rather than regenerating it.
//
// Expected shape:
//   <explanation>
//   ===DRAFT===
//   <customer-facing draft>
//   ===META===
//   {"contactEmail":"...","subject":"...","plan":"..."}

const DRAFT_MARK = '===DRAFT===';
const META_MARK = '===META===';

function parsePreview(out) {
  const text = String(out || '');
  const d = text.indexOf(DRAFT_MARK);
  const m = text.lastIndexOf(META_MARK);

  // No draft marker: treat the whole thing as explanation. The model refusing
  // for lack of customer content lands here, and that refusal IS the useful reply.
  if (d === -1) return { explanation: text.trim(), draft: '', meta: {}, ok: false };

  const explanation = text.slice(0, d).trim();
  const draftEnd = m > d ? m : text.length;
  const draft = text.slice(d + DRAFT_MARK.length, draftEnd).trim();

  let meta = {};
  if (m > -1) {
    const tail = text.slice(m + META_MARK.length);
    const json = tail.match(/\{[\s\S]*\}/);
    if (json) { try { meta = JSON.parse(json[0]); } catch { meta = {}; } }
  }
  return { explanation, draft, meta, ok: Boolean(draft) };
}

module.exports = { parsePreview, DRAFT_MARK, META_MARK };

// The draft is HubSpot note HTML (<div> per line, <div><br></div> for blanks).
// Slack must show readable text, but the HTML itself still has to reach HubSpot
// intact, so this is a DISPLAY conversion only — never stash its output as the
// thing to file.
// Deliberately NO 'amp' here: &amp; is decoded last, so "&amp;lt;" ends up as the
// literal text "&lt;" instead of being double-decoded into "<".
const NAMED_ENTITIES = {
  nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'",
  mdash: '—', ndash: '–', hellip: '…', bull: '•', middot: '·',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', times: '×', deg: '°',
};

function htmlToText(html) {
  let s = String(html || '');
  s = s.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  s = s.replace(/<\s*\/\s*(div|p|tr|h[1-6])\s*>/gi, '\n');
  s = s.replace(/<\s*\/\s*li\s*>/gi, '\n');
  s = s.replace(/<\s*li[^>]*>/gi, '• ');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    const c = code.toLowerCase();
    if (c[0] === '#') {
      const n = c[1] === 'x' ? parseInt(c.slice(2), 16) : parseInt(c.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return NAMED_ENTITIES[c] !== undefined ? NAMED_ENTITIES[c] : m;
  });
  // &amp; last, so "&amp;lt;" survives as literal "&lt;" rather than becoming "<".
  s = s.replace(/&amp;/gi, '&');
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

// Cut on a line boundary where possible so the preview never ends mid-sentence.
function truncateForSlack(text, limit = 1400) {
  const s = String(text || '');
  if (s.length <= limit) return { shown: s, truncated: false };
  const cut = s.slice(0, limit);
  const nl = cut.lastIndexOf('\n');
  return { shown: (nl > limit * 0.6 ? cut.slice(0, nl) : cut).trimEnd() + '\n\n…', truncated: true };
}

module.exports.htmlToText = htmlToText;
module.exports.truncateForSlack = truncateForSlack;

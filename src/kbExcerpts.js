// Knowledge-base excerpts for the Codex reviewer.
//
// The reviewer has no tools on purpose (see codexReviewer.js), so it can't grep the
// DA's docs itself. Instead we pick the sections relevant to this question and hand
// them over, which is what lets it catch "the answer says X doesn't exist but the
// confirmed-facts doc says it does". Plain keyword scoring over markdown sections;
// no embeddings needed at this size.
const fs = require("fs");
const path = require("path");

const DEFAULT_ROOT = path.join(__dirname, "..");
const FILES = ["mio-va/agent.md", "desk/CLAUDE.md", "capabilities.md", "engineer/CLAUDE.md"];

// Words that appear everywhere in this corpus and carry no signal.
const STOP = new Set(("about above after again against because been before being below between both could doing does "
  + "during each from further have having here into just more most once only other over same should some such than that "
  + "their them then there these they this those through under until very were what when where which while with would "
  + "your yours membership customer customers please thanks thank hello would there using ticket tickets question answer "
  + "hubs member members").split(" "));

const cache = new Map(); // root -> { key, sections }

function loadSections(root) {
  const key = FILES.map((f) => { try { return fs.statSync(path.join(root, f)).mtimeMs; } catch { return 0; } }).join(",");
  const hit = cache.get(root);
  if (hit && hit.key === key) return hit.sections;
  const sections = [];
  for (const f of FILES) {
    let text;
    try { text = fs.readFileSync(path.join(root, f), "utf8"); } catch { continue; }
    let cur = { file: f, heading: "(top)", body: [] };
    for (const line of text.split("\n")) {
      if (/^#{1,4} /.test(line)) {
        if (cur.body.join("").trim()) sections.push(cur);
        cur = { file: f, heading: line.replace(/^#+\s*/, "").trim(), body: [] };
      } else cur.body.push(line);
    }
    if (cur.body.join("").trim()) sections.push(cur);
  }
  for (const s of sections) {
    s.text = s.body.join("\n").trim();
    s.lowerHead = s.heading.toLowerCase();
    s.lowerBody = s.text.toLowerCase();
  }
  cache.set(root, { key, sections });
  return sections;
}

function keywords(text) {
  const words = String(text).toLowerCase().match(/[a-z][a-z0-9_-]{4,}/g) || [];
  return [...new Set(words.filter((w) => !STOP.has(w)))].slice(0, 80);
}

function selectKnowledge(question, answer, { maxBytes = 9000, maxSections = 6, maxSectionChars = 3000, root = DEFAULT_ROOT } = {}) {
  const kws = keywords(`${question}\n${answer}`);
  if (!kws.length) return "";
  const scored = loadSections(root).map((s) => {
    let body = 0, head = 0;
    for (const k of kws) { if (s.lowerBody.includes(k)) body++; if (s.lowerHead.includes(k)) head++; }
    // Headings are strong signals; very long sections match many words by chance.
    const score = (body + 3 * head) / Math.log10(10 + s.text.length / 400);
    return { s, score, body, head };
  }).filter((x) => x.head > 0 || x.body >= 3).sort((a, b) => b.score - a.score);

  const out = [];
  let bytes = 0;
  for (const { s } of scored) {
    if (out.length >= maxSections) break;
    const body = s.text.length > maxSectionChars ? s.text.slice(0, maxSectionChars) + " ..." : s.text;
    const block = `## ${s.heading}  (${s.file})\n${body}`;
    if (bytes + block.length > maxBytes) continue;
    out.push(block);
    bytes += block.length;
  }
  return out.join("\n\n");
}

module.exports = { selectKnowledge, keywords };

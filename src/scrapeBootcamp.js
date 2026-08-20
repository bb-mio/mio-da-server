'use strict';
/*
 * Mobile App Bootcamp scraper — refreshes mio-va/bootcamp.md from the live hub.
 * Internal hub content API only; no database.
 *
 *   node src/scrapeBootcamp.js            # scrape + install (with safety checks)
 *   node src/scrapeBootcamp.js --dry      # scrape, report, write nothing
 *   node src/scrapeBootcamp.js --force    # install even if the result shrank a lot
 *
 * Ported from ~/.claude/skills/mio-app/scripts/scrape.js on Brandon's Mac, with
 * three changes that matter on this box:
 *   1. Credentials come from mio-da-server/.env (COMMUNITY_EMAIL / COMMUNITY_PASSWORD),
 *      which are already set here — no KibanaToolUI dependency.
 *   2. file_id -> hash uses the `hashids` npm package instead of shelling out to
 *      python3 (the Air has python3 but not the hashids module, and the original
 *      had to build the salt char-by-char to survive shell escaping).
 *   3. Video transcripts are WRAPPED. The Mac version joins each caption file into
 *      a single line, which produced replay lines of 56,000-81,593 characters —
 *      one grep match dumped a whole 60-minute call into the agent's context.
 */
require('./env');

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const Hashids = require('hashids/cjs');

const BASE = 'https://community.membership.io';
const HUB_PATH = '/api/hub/gVJ4wv5Rxb';   // Membership.io Community hub
const PAGE_HASH = 'GMgOP';                // "Mobile App Bootcamp" page (slug: app-bootcamp)
const OUT = process.env.BOOTCAMP_OUT || path.join(__dirname, '..', 'mio-va', 'bootcamp.md');

const DRY = process.argv.includes('--dry');
const FORCE = process.argv.includes('--force');

// Verified by round-trip against the known Bootcamp file hashes rDe37ZjaqG /
// 4Ny4nRBzDa (Part 5 Steps 2-3) — see reference_hashids_decode.
const fileHasher = new Hashids('App\\File' + '1438499397364527448737137662314561870272', 10);
const encodeFile = (id) => fileHasher.encode(Number(id));

const log = (...a) => console.error(new Date().toISOString(), '[bootcamp]', ...a);

// --- session -----------------------------------------------------------------

const pc = (h, j = {}) => { (h || []).forEach((x) => { const [p] = x.split(';'); const i = p.indexOf('='); if (i > 0) j[p.slice(0, i).trim()] = p.slice(i + 1).trim(); }); return j; };
const cs = (j) => Object.entries(j).map(([k, v]) => `${k}=${v}`).join('; ');
const session = {};

async function authenticate() {
  const email = (process.env.COMMUNITY_EMAIL || '').trim();
  const password = (process.env.COMMUNITY_PASSWORD || '').trim();
  if (!email || !password) throw new Error('COMMUNITY_EMAIL / COMMUNITY_PASSWORD not set in mio-da-server/.env');
  const jar = {};
  try { await axios.get(`${BASE}/login`, { maxRedirects: 0, timeout: 15000 }); }
  catch (e) { if (!e.response) throw e; pc(e.response.headers['set-cookie'], jar); }
  const xsrf = decodeURIComponent(jar['XSRF-TOKEN'] || '');
  const a = await axios.post(`${BASE}${HUB_PATH}/auth`, { email, password },
    { headers: { 'Content-Type': 'application/json', 'X-XSRF-TOKEN': xsrf, Cookie: cs(jar) }, timeout: 15000 });
  pc(a.headers['set-cookie'], jar);
  session.xsrf = jar['XSRF-TOKEN'] ? decodeURIComponent(jar['XSRF-TOKEN']) : xsrf;
  session.cookieStr = cs(jar);
}

async function get(p) {
  const r = await axios.get(`${BASE}${HUB_PATH}${p}`,
    { headers: { Cookie: session.cookieStr, 'X-XSRF-TOKEN': session.xsrf, Accept: 'application/json' }, timeout: 25000, validateStatus: () => true });
  return { status: r.status, data: r.data };
}

// --- ProseMirror -> text -----------------------------------------------------

function pmText(raw, rich = false) {
  if (!raw) return '';
  try {
    const doc = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const out = [];
    (function walk(n) {
      if (!n) return;
      if (n.type === 'text' && n.text) {
        let t = n.text;
        if (rich && (n.marks || []).some((m) => m.type === 'bold')) t = `**${t}**`;
        out.push(t);
      }
      if (n.type === 'personalisation' && n.attrs && n.attrs.label) out.push(n.attrs.label);
      if (Array.isArray(n.content)) n.content.forEach(walk);
      if (n.type === 'paragraph' || n.type === 'heading') out.push('\n\n');
      if (n.type === 'hardBreak') out.push('\n');
    })(doc);
    return out.join('').replace(/\n{3,}/g, '\n\n').replace(/ +\n/g, '\n').trim();
  } catch { return typeof raw === 'string' ? raw : ''; }
}

function collect(section, types) {
  const found = [];
  (function walk(n) { if (!n) return; if (types.includes(n.type)) found.push(n); if (Array.isArray(n.blocks)) n.blocks.forEach(walk); })(section);
  return found;
}

// Wrap on word boundaries. A transcript is one long spoken paragraph; leaving it
// as a single line makes the file effectively un-greppable, because any match
// prints the entire call.
function wrap(text, width = 110) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (cur && cur.length + 1 + w.length > width) { lines.push(cur); cur = w; }
    else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  return lines.join('\n');
}

// --- build -------------------------------------------------------------------

async function build() {
  await authenticate();
  log('auth ok');

  const page = (await get(`/pages/${PAGE_HASH}`)).data;
  if (!page || !Array.isArray(page.sections)) throw new Error('page fetch returned no sections — auth or page hash changed');
  const today = new Date().toISOString().slice(0, 10);

  let md = `# Mobile App Bootcamp — membership.io\n\n`;
  md += `> Source: https://community.membership.io/app-bootcamp (members-only hub page)\n`;
  md += `> Extracted ${today} via internal hub API. Instructions for setting up and publishing a mobile app on membership.io.\n`;
  md += `> Transcripts are wrapped at ~110 chars so this file stays greppable.\n\n---\n\n`;

  for (const s of page.sections) {
    if (s.model_type) continue;
    const headlines = collect(s, ['headline']), texts = collect(s, ['text']), buttons = collect(s, ['button']);
    let chunk = '';
    for (const h of headlines) { const t = pmText(h.title); if (t) chunk += `## ${t}\n\n`; }
    for (const t of texts) { const v = pmText(t.settings && t.settings.value, true); if (v) chunk += v + '\n\n'; }
    for (const b of buttons) { const link = b.settings && b.settings.link; if (link) chunk += `🔗 **${link.label}:** ${pmText(link.url)}\n\n`; }
    if (chunk.trim() && s.label && !headlines.length) md += `### ${s.label}\n\n`;
    md += chunk;
  }

  md += `---\n\n# Course Modules\n\n`;
  const playlists = page.sections.filter((s) => s.model_type === 'App\\Playlist');
  let files = 0, failed = 0;
  for (const s of playlists) {
    md += `## ${s.model.title}\n\n`;
    for (const fileRow of s.model.files) {
      const hash = encodeFile(fileRow.file_id);
      const r = await get(`/file/${hash}`);
      if (r.status !== 200) { md += `### (file ${fileRow.file_id} — HTTP ${r.status})\n\n`; log(`  file ${fileRow.file_id} -> ${r.status}`); failed++; continue; }
      const d = r.data.data || r.data;
      md += `### ${d.title}\n\n`;
      if (d.collection_name === 'videos') md += `*(Video lesson${d.watch_url ? ` — ${d.watch_url}` : ''})*\n\n`;
      const desc = pmText(d.description, true); if (desc) md += desc + '\n\n';
      const summary = pmText(d.summary, true); if (summary) md += `**Summary:** ${summary}\n\n`;
      if (d.has_transcription && d.captions) {
        try {
          const cap = await axios.get(d.captions, { headers: { Cookie: session.cookieStr }, timeout: 25000, validateStatus: () => true });
          if (cap.status === 200 && typeof cap.data === 'string') {
            const tr = cap.data.split('\n')
              .filter((l) => l.trim() && !/^\d+$/.test(l.trim()) && !/-->/.test(l) && l.trim() !== 'WEBVTT')
              .join(' ').replace(/\s+/g, ' ').trim();
            if (tr) md += `<details>\n<summary>📄 Full transcript (${tr.length.toLocaleString()} chars)</summary>\n\n${wrap(tr)}\n\n</details>\n\n`;
          }
        } catch (e) { log(`  captions for ${fileRow.file_id} failed: ${e.message}`); }
      }
      files++;
      log(`  ✓ ${fileRow.file_id} [${d.collection_name}] "${d.title}"`);
    }
    md += `---\n\n`;
  }
  return { md, files, failed, playlists: playlists.length };
}

// --- install -----------------------------------------------------------------

function longestLine(s) { return s.split('\n').reduce((m, l) => Math.max(m, l.length), 0); }

(async () => {
  const { md, files, failed, playlists } = await build();
  const longest = longestLine(md);
  const prev = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';

  log(`built ${md.length.toLocaleString()} chars · ${playlists} playlist(s) · ${files} file(s) ok · ${failed} failed · longest line ${longest.toLocaleString()}`);
  if (prev) log(`current file is ${prev.length.toLocaleString()} chars (${md.length >= prev.length ? '+' : ''}${(md.length - prev.length).toLocaleString()})`);

  if (DRY) { log('--dry: nothing written'); return; }

  // This file is the DA's source of truth for every app-store answer. A partial
  // scrape (expired session, hub page moved, half the files 404ing) must never
  // silently replace a good copy with a stub.
  if (!files) throw new Error('refusing to install: zero files scraped');
  if (prev && md.length < prev.length * 0.5 && !FORCE) {
    throw new Error(`refusing to install: result is ${Math.round((md.length / prev.length) * 100)}% of the current file (${failed} fetch failure(s)). Re-run with --force if this shrink is real.`);
  }

  if (prev) {
    const bak = `${OUT}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.writeFileSync(bak, prev);
    log(`backed up -> ${path.basename(bak)}`);
  }
  // Write-then-rename: a crash mid-write can't leave a truncated source of truth.
  const tmp = `${OUT}.tmp`;
  fs.writeFileSync(tmp, md);
  fs.renameSync(tmp, OUT);
  log(`installed -> ${OUT}`);
})().catch((e) => {
  log('ERROR:', e.response ? `${e.response.status} ${JSON.stringify(e.response.data).slice(0, 200)}` : e.message);
  process.exit(1);
});

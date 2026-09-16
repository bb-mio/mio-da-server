'use strict';
/*
 * "Is this feature a thing in Mio V3 / member.dev?" — LIVE check against V3's own
 * source of truth, so the answer is never a stale guess.
 *
 *   node src/v3feature.js "<feature or keyword>"     e.g. "custom domain", "drip", "segments", "quiz"
 *
 * V3 is a SEPARATE, actively-changing alpha platform (member.dev) — do NOT assume
 * V2/production parity. This queries two PUBLIC sources (no credentials needed):
 *   - OpenAPI spec  https://docs.member.dev/openapi/mio-openapi.json  (authoritative
 *     list of every V3 API endpoint = what the platform can actually do)
 *   - Docs index    https://docs.member.dev/llms.txt                  (human guides)
 * and reports the matching endpoints, schemas and guide lines. Nothing found = the
 * feature is not exposed in the V3 API yet — treat as "not in V3 / unverified",
 * never as "yes it works the same as V2".
 *
 * (A member.dev API key — MIO_API_KEY=mio_sk_live_… — is only needed to probe live
 *  hub DATA via https://api.member.dev/api/v1; feature EXISTENCE needs no key.)
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');

const OPENAPI_URL = process.env.V3_OPENAPI_URL || 'https://docs.member.dev/openapi/mio-openapi.json';
const LLMS_URL = process.env.V3_LLMS_URL || 'https://docs.member.dev/llms.txt';
const CACHE_MS = Number(process.env.V3_CACHE_MS || 6 * 60 * 60 * 1000);
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();

function fetchCached(url, cacheName) {
  return new Promise((resolve, reject) => {
    const cache = path.join(os.tmpdir(), cacheName);
    try { const st = fs.statSync(cache); if (Date.now() - st.mtimeMs < CACHE_MS) return resolve(fs.readFileSync(cache, 'utf8')); } catch {}
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (mio-da v3feature)', Accept: '*/*' }, timeout: 25000 }, (r) => {
      if (r.statusCode !== 200) { r.resume(); return reject(new Error(`${url} -> HTTP ${r.statusCode}`)); }
      let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => { try { fs.writeFileSync(cache, d); } catch {} resolve(d); });
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('timeout ' + url)); });
  });
}

function matchAll(haystack, tokens) { const h = norm(haystack); return tokens.every((t) => h.includes(t)); }

async function main() {
  const query = process.argv.slice(2).join(' ').trim();
  if (!query) { console.error('usage: node src/v3feature.js "<feature or keyword>"'); process.exit(1); }
  const tokens = norm(query).split(' ').filter(Boolean);

  let spec, llms;
  try { spec = JSON.parse(await fetchCached(OPENAPI_URL, 'v3-openapi.json')); }
  catch (e) { console.error('Could not fetch the V3 OpenAPI spec:', e.message); process.exit(2); }
  try { llms = await fetchCached(LLMS_URL, 'v3-llms.txt'); } catch { llms = ''; }

  // 1) endpoints
  const eps = [];
  for (const [p, ops] of Object.entries(spec.paths || {})) {
    for (const [method, op] of Object.entries(ops || {})) {
      if (!op || typeof op !== 'object') continue;
      const tags = Array.isArray(op.tags) ? op.tags.join(' ') : '';
      const hay = [p, method, op.summary, op.description, op.operationId, tags].join(' ');
      if (matchAll(hay, tokens)) eps.push({ method: method.toUpperCase(), p, summary: (op.summary || op.operationId || '').trim() });
    }
  }
  // 2) schemas (data models)
  const schemas = Object.keys((spec.components && spec.components.schemas) || {}).filter((n) => matchAll(n, tokens));
  // 3) doc index lines
  const docLines = llms.split('\n').map((l) => l.trim()).filter((l) => l && matchAll(l, tokens));

  const CAP = 40;
  console.log(`# V3 (member.dev) feature check — query: "${query}"`);
  console.log(`# source: OpenAPI ${OPENAPI_URL} (${Object.keys(spec.paths || {}).length} paths) + ${LLMS_URL}\n`);

  if (eps.length) {
    console.log(`## API endpoints (${eps.length}${eps.length > CAP ? `, showing ${CAP}` : ''}):`);
    for (const e of eps.slice(0, CAP)) console.log(`  ${e.method.padEnd(6)} ${e.p}${e.summary ? '  — ' + e.summary : ''}`);
    console.log('');
  }
  if (schemas.length) console.log(`## Data models: ${schemas.slice(0, 30).join(', ')}\n`);
  if (docLines.length) {
    console.log(`## Docs index hits (${docLines.length}${docLines.length > 20 ? ', showing 20' : ''}) — read full guide at docs.member.dev:`);
    for (const l of docLines.slice(0, 20)) console.log('  ' + l.slice(0, 200));
    console.log('');
  }

  if (!eps.length && !schemas.length && !docLines.length) {
    console.log('## NOT FOUND in the V3 API spec or docs.');
    console.log('   → The feature is not exposed in V3 yet (V3 is an actively-changing alpha).');
    console.log('   → Do NOT tell anyone it works like V2. Say it is not currently in V3 / unverified, and flag for confirmation.');
  } else {
    console.log('Note: V3 is alpha and changing. Presence in the spec = the API supports it; confirm exact behavior before promising parity with V2.');
  }
}

main().catch((e) => { console.error('v3feature error:', e.message); process.exit(2); });

// v3Knowledge: mirrors docs.member.dev for the V3 assistant (run nightly by v3Refresh.js).
// The index is NESTED since ~2026-10-23: llms.txt -> /_llms/*.txt -> ... -> page .md links.
const fs = require("fs");
const path = require("path");

const BASE = "https://docs.member.dev";
const MD_LINK = /https:\/\/docs\.member\.dev\/[^)\s]+?\.md/g;
const INDEX_LINK = /https:\/\/docs\.member\.dev\/_llms\/[^)\s]+?\.txt/g;
const uniq = (a) => [...new Set(a)];
const mdLinks = (t) => uniq(String(t).match(MD_LINK) || []);
const indexLinks = (t) => uniq(String(t).match(INDEX_LINK) || []);

async function crawl({ fetchText, root = `${BASE}/llms.txt`, maxIndexes = 500 }) {
  const rootText = await fetchText(root);
  const pages = new Set(mdLinks(rootText));
  const seen = new Set();
  let queue = indexLinks(rootText);
  while (queue.length) {
    const next = [];
    for (const u of queue) {
      if (seen.has(u)) continue;
      if (seen.size >= maxIndexes) throw new Error("too many docs indexes");
      seen.add(u);
      const t = await fetchText(u);
      mdLinks(t).forEach((p) => pages.add(p));
      next.push(...indexLinks(t));
    }
    queue = uniq(next).filter((u) => !seen.has(u));
  }
  return { rootText, pages: [...pages].sort(), indexes: [...seen] };
}

function relPath(url) {
  const s = String(url);
  const r = s.startsWith(`${BASE}/`) ? s.slice(BASE.length + 1) : "";
  if (!r || /%2e/i.test(r) || r.includes("\\") || r.split("/").includes("..")) {
    throw new Error(`bad doc url ${url}`);
  }
  return r;
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k]); }
  }));
}

async function refreshDocs({ fetchText, outDir, minPages = 500, minPaths = 400, concurrency = 8 }) {
  const { rootText, pages } = await crawl({ fetchText });
  if (pages.length < minPages) throw new Error(`docs crawl found only ${pages.length} pages (want >= ${minPages})`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "llms.txt"), rootText);
  const failed = [];
  await pool(pages, concurrency, async (u) => {
    try {
      const dest = path.join(outDir, relPath(u));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, await fetchText(u));
    } catch { failed.push(u); }
  });
  if (failed.length > pages.length * 0.05) throw new Error(`${failed.length} doc pages failed to download`);
  const spec = await fetchText(`${BASE}/openapi/mio-openapi.json`);
  const paths = Object.keys(JSON.parse(spec).paths || {}).length;
  if (paths < minPaths) throw new Error(`OpenAPI spec has only ${paths} paths (want >= ${minPaths})`);
  fs.writeFileSync(path.join(outDir, "mio-openapi.json"), spec);
  return { pages: pages.length - failed.length, failed: failed.length, paths };
}

async function fetchText(url, { timeoutMs = 30000 } = {}) {
  const r = await fetch(url, { headers: { "User-Agent": "mioda-v3-knowledge/1.0" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.text();
}

module.exports = { crawl, refreshDocs, fetchText, mdLinks, indexLinks, relPath };

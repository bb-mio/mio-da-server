// v3Knowledge: mirrors docs.member.dev for the V3 assistant (run nightly by v3Refresh.js).
// The index is NESTED since ~2026-10-23: llms.txt -> /_llms/*.txt -> ... -> page .md links.
const fs = require("fs");
const path = require("path");

const BASE = "https://docs.member.dev";
const MD_LINK = /https:\/\/docs\.member\.dev\/[^)\s]+?\.md(?![\w-])/g;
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
  // Spec first: a bad spec should not waste a full crawl.
  const spec = await fetchText(`${BASE}/openapi/mio-openapi.json`);
  let parsed;
  try { parsed = JSON.parse(spec); } catch { parsed = null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("OpenAPI spec is not valid JSON");
  const paths = Object.keys(parsed.paths || {}).length;
  if (paths < minPaths) throw new Error(`OpenAPI spec has only ${paths} paths (want >= ${minPaths})`);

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
  failed.sort();
  if (failed.length > pages.length * 0.05) {
    throw new Error(`${failed.length} doc pages failed to download (first: ${failed.slice(0, 3).join(", ")})`);
  }
  fs.writeFileSync(path.join(outDir, "mio-openapi.json"), spec);
  return { pages: pages.length - failed.length, failed: failed.length, paths, failedUrls: failed.slice(0, 10) };
}

const retryable = (e) => {
  const st = e && e.status;
  return st === undefined || st === 429 || st >= 500;
};

async function withRetry(fn, { tries = 3, baseMs = 500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      if (attempt >= tries || !retryable(e)) throw e;
      await sleep(baseMs * 3 ** (attempt - 1) + Math.floor(Math.random() * 100));
    }
  }
}

function fetchText(url, { timeoutMs = 30000, retry = {} } = {}) {
  return withRetry(async () => {
    const r = await fetch(url, { headers: { "User-Agent": "mioda-v3-knowledge/1.0" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw Object.assign(new Error(`${r.status} ${url}`), { status: r.status });
    return r.text();
  }, retry);
}

module.exports = { crawl, refreshDocs, fetchText, withRetry, mdLinks, indexLinks, relPath };

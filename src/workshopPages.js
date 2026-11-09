#!/usr/bin/env node
// workshopPages — what each workshop's sales page said, kept as dated screenshots (Brandon, 2026-10-28:
// "gather screenshots from workshopforai.com/join and /lab; we'll also need to feed it screenshots for
// future workshop labs for reference").
//
// A dispute over a workshop is argued against that workshop's OWN terms (Kimberly Bajorek's $47 Content
// Multiplier: "Show up. Do the work. If you don't walk out with a working system that day, email us and
// we'll refund you"; the AI Creator Lab membership: "Renews yearly, cancel anytime. No refunds"). Those
// live on sales pages that change, so each capture is kept by workshop and date, and dispute.js uses the
// one closest to the purchase.
//
//   node src/workshopPages.js capture <url> [--name <slug>] [--note "…"]   # full page + close-ups of the terms
//   node src/workshopPages.js add <slug> <image…> --url <url> [--date YYYY-MM-DD] [--note "…"]   # screenshots someone supplies
//   node src/workshopPages.js list                                          # every page and capture
//   node src/workshopPages.js find <words>                                  # which page a product name means
//
// Stored under data/workshop-pages/<slug>/<YYYY-MM-DD>/ : page.png (full page), terms-N.png (close-ups of
// refund, guarantee, cancellation and price wording), text.txt, meta.json. Read-only on the web: it only
// loads public sales pages. Nothing here is customer data.
require("./env");
const fs = require("fs");
const path = require("path");

const ROOT = process.env.WORKSHOP_PAGES_DIR || path.join(__dirname, "..", "data", "workshop-pages");
const TERMS = /refund|guarantee|money[- ]back|no refunds|cancel anytime|cancel|renews|terms|walk out with/i;
const PRICE = /\$\s?\d[\d,]*(?:\.\d{2})?|\/yr|per (?:month|year)|one[- ]time/i;
const today = () => new Date().toISOString().slice(0, 10);
const slugOf = (s) => String(s || "").toLowerCase().replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

// ---------- pure parts (workshopPages.test.js) ----------

// The lines that matter in a dispute: terms first, then prices. De-duplicated, in page order.
function keyLines(text) {
  const out = [], seen = new Set();
  for (const raw of String(text || "").split("\n")) {
    const l = raw.replace(/\s+/g, " ").trim();
    if (l.length < 3 || l.length > 400 || seen.has(l)) continue;
    if (TERMS.test(l) || PRICE.test(l)) { seen.add(l); out.push({ kind: TERMS.test(l) ? "terms" : "price", text: l }); }
  }
  return out;
}

// The capture to use for a purchase on `day`: the latest one on or before it; else the earliest after
// it, flagged, because the page may have said something else at the time.
function pickCapture(dates, day) {
  const ds = [...dates].sort();
  if (!ds.length) return null;
  if (!day) return { date: ds[ds.length - 1], after: false };
  const before = ds.filter((d) => d <= day);
  return before.length ? { date: before[before.length - 1], after: false } : { date: ds[0], after: true };
}

// FAQ answers about money: a question that mentions refunds, renewal, cancelling or being charged, and
// the lines under it up to the next question. ("Why no refunds?" answers without using the word refund.)
function faqAnswers(text) {
  const lines = String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const out = [];
  lines.forEach((l, i) => {
    if (!/\?$/.test(l) || l.length > 160 || !(TERMS.test(l) || /charged|subscription|pay/i.test(l))) return;
    const a = [];
    // Stop at the next question, or at a quoted testimonial that follows the answer on the page.
    for (let j = i + 1; j < lines.length && a.length < 4 && !/\?$/.test(lines[j]) && !/^["“]/.test(lines[j]); j++) a.push(lines[j]);
    if (a.length) out.push({ q: l, a: a.join(" ") });
  });
  return out;
}

// Which product names a stored page covers is set on purpose (--product), never guessed: the AI Creator
// Lab membership says "No refunds" while the $47 Content Multiplier promised a refund, and attaching the
// wrong page's terms to a dispute would be worse than attaching none.
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const coversProduct = (page, product) => {
  const p = norm(product);
  return !!p && (page.products || []).some((x) => { const n = norm(x); return n && (p.includes(n) || n.includes(p)); });
};
const matchPage = (pages, product) => pages.find((p) => coversProduct(p, product)) || null;

// ---------- store ----------

function pages() {
  if (!fs.existsSync(ROOT)) return [];
  return fs.readdirSync(ROOT).filter((s) => fs.statSync(path.join(ROOT, s)).isDirectory()).map((slug) => {
    const dates = fs.readdirSync(path.join(ROOT, slug)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    const last = dates.length ? readMeta(slug, dates[dates.length - 1]) : {};
    return { slug, dates, products: readProducts(slug), url: last.url || null, title: last.title || null, keyLines: last.keyLines || [] };
  });
}
function readMeta(slug, date) { try { return JSON.parse(fs.readFileSync(path.join(ROOT, slug, date, "meta.json"), "utf8")); } catch { return {}; } }
function readProducts(slug) { try { return JSON.parse(fs.readFileSync(path.join(ROOT, slug, "products.json"), "utf8")); } catch { return []; } }
function addProducts(slug, names = []) {
  const all = [...new Set([...readProducts(slug), ...names.map((n) => String(n).trim()).filter(Boolean)])];
  fs.mkdirSync(path.join(ROOT, slug), { recursive: true });
  fs.writeFileSync(path.join(ROOT, slug, "products.json"), JSON.stringify(all, null, 2));
  return all;
}
function captureDir(slug, date) { return path.join(ROOT, slug, date); }

// Every stored page that covers a product (a sales page and its checkout, say), each with the capture
// to cite for a purchase on `day`: [{ slug, date, after, dir, meta, files }].
function forPurchase(product, day) {
  return pages().filter((p) => coversProduct(p, product)).map((p) => {
    const pick = pickCapture(p.dates, day);
    if (!pick) return null;
    const dir = captureDir(p.slug, pick.date);
    return { slug: p.slug, date: pick.date, after: pick.after, dir, meta: readMeta(p.slug, pick.date), files: fs.readdirSync(dir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort() };
  }).filter(Boolean);
}

// ---------- capture ----------

async function capture(url, { name, note, products = [] } = {}) {
  const u = new URL(url);
  const slug = name ? slugOf(name) : slugOf(`${u.hostname}${u.pathname}`);
  const date = today(), dir = captureDir(slug, date);
  fs.mkdirSync(dir, { recursive: true });
  const browser = await require("playwright-core").chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    // Some pages keep connections open (video, analytics) and never go network-idle: load, then settle.
    await page.goto(url, { waitUntil: "load", timeout: 60000 });
    await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(1500);
    // Scroll through once so lazy sections render before the full-page shot.
    await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 700) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); } window.scrollTo(0, 0); });
    // Open folded FAQ answers: "Why no refunds?" and "Will my card be charged again?" are the evidence.
    // Only question-style toggles (text ending in "?"), never links, so nothing navigates away.
    // <details> FAQs (workshopforai.com) are opened by setting open, never clicked: clicking their
    // <summary> after opening toggles them shut again (the first capture lost every answer that way).
    for (const el of await page.$$('button[aria-expanded="false"], [role="button"][aria-expanded="false"], [data-state="closed"] button')) {
      const t = ((await el.innerText().catch(() => "")) || "").trim();
      const inDetails = await el.evaluate((n) => !!n.closest("details")).catch(() => true);
      if (!inDetails && /\?\s*$/.test(t) && t.length < 200) await el.click({ timeout: 1500 }).catch(() => {});
    }
    await page.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
    await page.waitForTimeout(800);
    const title = await page.title();
    // Embedded checkouts (Stripe) live in frames: their wording ("By subscribing, you authorize
    // Membership.io to charge you…") is part of what the buyer saw, so read the frames too.
    const frameText = [];
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      const t = await f.evaluate(() => (document.body ? document.body.innerText : "")).catch(() => "");
      if (t && t.trim()) frameText.push(t.trim());
    }
    const text = [await page.evaluate(() => document.body.innerText), ...frameText].join("\n");
    // Only now (the text is read) hide floating and sticky bars that would sit on top of a close-up
    // ("WATCH ON DEMAND · WATCH NOW", cookie banners), but never one that carries terms: the sticky
    // pricing card on /join is the "…cancel anytime. No refunds" evidence.
    await page.evaluate((src) => {
      const re = new RegExp(src, "i");
      for (const el of document.querySelectorAll("body *")) {
        const p = getComputedStyle(el).position;
        if ((p === "fixed" || p === "sticky") && !re.test(el.innerText || "")) el.style.setProperty("visibility", "hidden", "important");
      }
    }, TERMS.source);
    await page.screenshot({ path: path.join(dir, "page.png"), fullPage: true });
    // Close-ups: the smallest visible blocks that carry refund / guarantee / cancellation wording.
    const boxes = await page.evaluate((src) => {
      const re = new RegExp(src, "i");
      const hits = [];
      for (const el of document.querySelectorAll("p, li, span, div, small, section")) {
        const t = (el.innerText || "").trim();
        if (!t || t.length > 600 || !re.test(t)) continue;
        if ([...el.children].some((ch) => re.test(ch.innerText || ""))) continue; // a child holds it: use that
        let box = el;
        for (let i = 0; i < 3 && box.parentElement && (box.parentElement.innerText || "").length < 900; i++) box = box.parentElement;
        const r = box.getBoundingClientRect();
        if (r.width > 40 && r.height > 10) hits.push({ x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height });
      }
      return hits;
    }, TERMS.source);
    // One close-up per block: drop a box that mostly overlaps one already kept (the same FAQ shot twice,
    // once with its heading).
    const overlap = (a, b) => {
      const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x), h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      return w > 0 && h > 0 ? (w * h) / Math.min(a.width * a.height, b.width * b.height) : 0;
    };
    const kept = [];
    for (const b of boxes) if (!kept.some((k) => overlap(k, b) > 0.5)) kept.push(b);
    let n = 0;
    for (const b of kept.slice(0, 8)) {
      const pad = 24, x = Math.max(0, b.x - pad), y = Math.max(0, b.y - pad);
      try {
        await page.screenshot({ path: path.join(dir, `terms-${n + 1}.png`), fullPage: true, clip: { x, y, width: Math.min(1280 - x, b.width + 2 * pad), height: Math.min(1400, b.height + 2 * pad) } });
        n++;
      } catch {} // a block Playwright can't clip (off-page or empty): the full-page shot still has it
    }
    fs.writeFileSync(path.join(dir, "text.txt"), text);
    const meta = { url, title, slug, date, source: "captured", captured_at: new Date().toISOString(), note: note || null, keyLines: keyLines(text), faq: faqAnswers(text), closeups: n };
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
    return { dir, ...meta, products: addProducts(slug, products) };
  } finally { await browser.close(); }
}

// Screenshots someone supplies (a future workshop's page, or an older version of one).
function add(slug, files, { url, date, note, products = [] } = {}) {
  if (!files.length) throw new Error("give at least one image");
  const s = slugOf(slug), d = date || today(), dir = captureDir(s, d);
  fs.mkdirSync(dir, { recursive: true });
  const saved = [];
  files.forEach((f, i) => {
    if (!/\.(png|jpe?g|webp)$/i.test(f)) throw new Error(`${f}: only PNG, JPG or WebP`);
    const to = path.join(dir, `${i === 0 && !fs.existsSync(path.join(dir, "page.png")) ? "page" : `supplied-${i + 1}`}${path.extname(f).toLowerCase()}`);
    fs.copyFileSync(f, to); saved.push(to);
  });
  const prev = readMeta(s, d);
  const meta = { ...prev, url: url || prev.url || null, slug: s, date: d, source: prev.source === "captured" ? "captured+supplied" : "supplied", supplied_at: new Date().toISOString(), note: note || prev.note || null, keyLines: prev.keyLines || [] };
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2));
  return { dir, saved, meta, products: addProducts(s, products) };
}

module.exports = { keyLines, faqAnswers, pickCapture, coversProduct, matchPage, pages, forPurchase, capture, add, addProducts, ROOT };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const opt = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
  const many = (k) => argv.reduce((a, x, i) => (x === `--${k}` && argv[i + 1] != null ? [...a, argv[i + 1]] : a), []);
  const pos = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
  const [cmd, ...rest] = pos;
  const products = many("product");
  (async () => {
    if (cmd === "capture" && rest[0]) {
      if (!products.length) console.log("note: no --product given, so dispute.js won't use this page until it's tagged (workshopPages.js products <slug> \"<product name>\")");
      const r = await capture(rest[0], { name: opt("name"), note: opt("note"), products });
      console.log(`Captured ${r.url} → ${r.dir}\n  title: ${r.title}\n  products: ${r.products.join("; ") || "(none)"}\n  close-ups of the terms: ${r.closeups}`);
      for (const k of r.keyLines) console.log(`  ${k.kind === "terms" ? "TERMS" : "price"}: ${k.text}`);
      for (const f of r.faq) console.log(`  FAQ: ${f.q} ${f.a.slice(0, 200)}`);
    } else if (cmd === "add" && rest.length >= 2) {
      const r = add(rest[0], rest.slice(1), { url: opt("url"), date: opt("date"), note: opt("note"), products });
      console.log(`Saved ${r.saved.length} image(s) for ${r.meta.slug} (${r.meta.date}) → ${r.dir}\n  products: ${r.products.join("; ") || "(none: tag it with --product)"}`);
    } else if (cmd === "products" && rest.length >= 2) {
      console.log(`${slugOf(rest[0])} covers: ${addProducts(slugOf(rest[0]), rest.slice(1)).join("; ")}`);
    } else if (cmd === "list") {
      const all = pages();
      if (!all.length) console.log("No workshop pages stored yet.");
      for (const p of all) console.log(`${p.slug}  ${p.url || ""}\n  products: ${p.products.join("; ") || "(none: dispute.js won't use it)"}\n  captures: ${p.dates.join(", ")}\n  ${p.keyLines.filter((k) => k.kind === "terms").map((k) => `TERMS: ${k.text}`).join("\n  ") || "(no terms wording found)"}`);
    } else if (cmd === "find" && rest.length) {
      const hits = pages().filter((p) => coversProduct(p, rest.join(" ")));
      console.log(hits.length ? hits.map((p) => `${p.slug}  ${p.url || ""}  (captures: ${p.dates.join(", ")})`).join("\n") : "No stored page covers that product. Capture it with --product, or add screenshots someone has.");
    } else {
      console.log("usage: workshopPages.js capture <url> --product \"<name>\" [--product …] [--name <slug>] [--note …] | add <slug> <image…> --url <url> --product \"<name>\" [--date YYYY-MM-DD] | products <slug> \"<name>\"… | list | find <product>");
      process.exit(2);
    }
  })().catch((e) => { console.log(`ERROR: ${e.message}`); process.exit(1); });
}

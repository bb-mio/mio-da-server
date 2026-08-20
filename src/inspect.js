// Live DOM / CSS inspector for the DA agent. The screenshot pipeline only runs
// AFTER a build finishes; this lets the agent query a live hub page's REAL
// computed CSS + markup DURING an investigation — e.g. "is font-size on :root
// (rem, so it cascades) or hard-coded px in components?". The browser is already
// installed (playwright-core + chromium). Strictly READ-ONLY: it navigates and
// reads the DOM, never submits a form except an optional member login.
//
//   node src/inspect.js <url> [selector] [--login email:password] [--probe-fontsize]
//
// Prints JSON: page title, root/body computed font-size, and for the selector
// (default = common text elements) each match's tag, a truncated outerHTML, and
// key computed styles. --probe-fontsize also bumps the root font-size in-page and
// reports which sampled elements moved (rem/em → a root override cascades) vs
// stayed fixed (hard-coded px → it will NOT cascade).

const DEFAULT_SELECTOR = "h1, h2, h3, p, button, a, li";
const STYLE_KEYS = ["fontSize", "fontFamily", "fontWeight", "lineHeight", "color"];

async function inspectUrl(url, { selector = DEFAULT_SELECTOR, login = null, probeFontSize = false, timeoutMs = 30000, max = 12 } = {}) {
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    await page.waitForTimeout(2000);
    // Behind a member login? Sign in the same way the screenshot pipeline does.
    if (login && login.email && login.password) {
      const pw = await page.$('input[type="password"]');
      if (pw) {
        const em = (await page.$('input[type="email"]')) || (await page.$('input[type="text"]')) || (await page.$('input:not([type="password"])'));
        if (em) await em.fill(login.email);
        await pw.fill(login.password);
        const btn = (await page.$('button:has-text("Sign In")')) || (await page.$('button:has-text("Sign in")')) || (await page.$('button[type="submit"]'));
        if (btn) await btn.click();
        await page.waitForTimeout(4500);
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs }).catch(() => {});
        await page.waitForTimeout(2000);
      }
    }

    const result = await page.evaluate(({ selector, max, STYLE_KEYS }) => {
      const styleOf = (el) => { const s = getComputedStyle(el); const o = {}; STYLE_KEYS.forEach((k) => (o[k] = s[k])); return o; };
      const els = Array.from(document.querySelectorAll(selector)).slice(0, max);
      return {
        title: document.title,
        url: location.href,
        rootFontSize: getComputedStyle(document.documentElement).fontSize,
        bodyFontSize: getComputedStyle(document.body).fontSize,
        matchCount: document.querySelectorAll(selector).length,
        matches: els.map((el, i) => ({
          i, tag: el.tagName.toLowerCase(),
          text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60),
          html: el.outerHTML.slice(0, 200),
          style: styleOf(el),
        })),
      };
    }, { selector, max, STYLE_KEYS });

    if (probeFontSize) {
      const sample = (sel) => page.evaluate((s) => Array.from(document.querySelectorAll(s)).slice(0, 12).map((el) => getComputedStyle(el).fontSize), sel);
      const before = await sample(selector);
      await page.evaluate(() => { document.documentElement.style.fontSize = "32px"; });
      await page.waitForTimeout(250);
      const after = await sample(selector);
      const anyMoved = before.some((b, i) => b !== after[i]);
      result.fontSizeProbe = {
        rootSetTo: "32px",
        elements: before.map((b, i) => ({ i, before: b, after: after[i], cascades: b !== after[i] })),
        verdict: anyMoved
          ? "at least some text scales with the root font-size (rem/em) → a root/body font-size override WOULD cascade to it"
          : "sampled text did NOT change when the root font-size changed → hard-coded px in components → a root override will NOT cascade; components must be targeted directly",
      };
    }
    return result;
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const url = args[0];
  if (!url) { console.error("usage: node inspect.js <url> [selector] [--login email:password] [--probe-fontsize]"); process.exit(1); }
  let selector, login = null, probeFontSize = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--probe-fontsize") probeFontSize = true;
    else if (a === "--login") { const v = args[++i] || ""; const idx = v.indexOf(":"); login = idx > 0 ? { email: v.slice(0, idx), password: v.slice(idx + 1) } : null; }
    else if (!selector) selector = a;
  }
  inspectUrl(url, { selector, login, probeFontSize })
    .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exit(0); })
    .catch((e) => { console.error("inspect failed: " + e.message); process.exit(1); });
}

module.exports = { inspectUrl, DEFAULT_SELECTOR };

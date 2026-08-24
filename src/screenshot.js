// Screenshot membership.io hub front-end pages mio-da produces / investigates.
// Playwright/Chromium is lazy-loaded so unit tests (URL/directive extraction) run
// without it. Three capture modes:
//   1. plain preview URL  → extractPreviewUrls
//   2. click-through      → SHOT_CLICK directive: load, click an element, report where it lands
//   3. impersonated view  → IMPERSONATE directive: mint a magic link, view AS a member
const MIO_HOST = "https://app.membership.io";

// The paid Stripe sandbox hub's member /page views sit behind the checkout
// paywall — screenshotting one only yields the login/payment page. Drop those.
const PAID_HUB_HOST = process.env.MIOVA_PAID_HUB_HOST || "hub-q6xzkr1jxm.membership.io";

function extractPreviewUrls(text, max = 3) {
  const re = /https?:\/\/hub-[a-z0-9]+\.membership\.io[^\s)\]>"'`]*/gi;
  const found = (String(text).match(re) || []).map((u) => u.replace(/[.,;]+$/, ""));
  // exclude URLs that are consumed by a click/impersonate directive (shot separately)
  const directiveUrls = new Set([
    ...extractClickShots(text, 9).map((d) => d.url),
  ]);
  const usable = found.filter((u) => !(u.includes(PAID_HUB_HOST) && /\/page\//.test(u)) && !directiveUrls.has(u));
  return [...new Set(usable)].slice(0, max);
}

// mio-da emits LOGIN_EMAIL / LOGIN_PASSWORD lines so the screenshot can sign in
// as the test member (hubs need a login) and show real content, not the login page.
function extractLogin(text) {
  const s = String(text || "");
  let email = (s.match(/LOGIN_EMAIL:\s*(\S+)/i) || [])[1];
  let password = (s.match(/LOGIN_PASSWORD:\s*(.+)/i) || [])[1];
  if (email) email = email.replace(/^<?mailto:/i, "").replace(/[|>].*$/, "").replace(/[`*<>]/g, "").trim();
  if (password) password = password.trim().replace(/[`*]+/g, "").trim();
  return email && password ? { email, password } : null;
}

// CLICK-THROUGH directive (guest pages — answers "does this button go to the right place?"):
//   SHOT_CLICK: https://hub-xxxx.membership.io/register >> Join Now
function extractClickShots(text, max = 3) {
  const re = /SHOT_CLICK:\s*(https?:\/\/hub-[a-z0-9]+\.membership\.io\S*)\s*>>\s*([^\n]+)/gi;
  const out = []; let m;
  while ((m = re.exec(String(text || ""))) && out.length < max) {
    out.push({ url: m[1].trim().replace(/[.,;]+$/, ""), click: m[2].trim().replace(/[`*"]/g, "") });
  }
  return out;
}

// IMPERSONATE directive (view AS a member, no password):
//   IMPERSONATE: audience=<hash> hub=<hash> [team=<hash>] [url=/some/path] [click=Label]
function extractImpersonations(text, max = 2) {
  const re = /IMPERSONATE:\s*([^\n]+)/gi;
  const out = []; let m;
  const field = (s, k) => (s.match(new RegExp(k + "\\s*=\\s*([^\\s]+)", "i")) || [])[1];
  while ((m = re.exec(String(text || ""))) && out.length < max) {
    const s = m[1];
    const audience = field(s, "audience"), hub = field(s, "hub");
    const clickM = s.match(/click\s*=\s*"?(.+?)"?\s*(?:\b\w+=|$)/i);
    if (audience && hub) out.push({
      audience, hub, team: field(s, "team"), path: field(s, "url"),
      click: clickM ? clickM[1].trim().replace(/[`*"]/g, "") : null,
    });
  }
  return out;
}

// Mint a single-use impersonation magic link (expires ~1min → mint at capture time).
async function mintMagicLink({ audience, hub, team }) {
  const token = process.env.MIO_BEARER_TOKEN;
  if (!token) throw new Error("MIO_BEARER_TOKEN not set");
  const H = { Authorization: "Bearer " + token, Accept: "application/json" };
  // Switching team is SERVER-SIDE state on a SHARED token. Leaving it on the
  // customer's team is how builds ended up inside a live customer account, so
  // always hand it back — including when impersonation throws.
  const { HOME_TEAM_HASH } = require("./teamGuard");
  const restore = async () => { await fetch(`${MIO_HOST}/api/internal/v2/teams/${HOME_TEAM_HASH}/switch`, { method: "PUT", headers: H }).catch(() => {}); };
  if (team) await fetch(`${MIO_HOST}/api/internal/v2/teams/${team}/switch`, { method: "PUT", headers: H }).catch(() => {});
  try {
    const r = await fetch(`${MIO_HOST}/api/audience/${audience}/impersonate/${hub}`, { method: "POST", headers: H });
    const body = (await r.text()).trim().replace(/^"|"$/g, "");
    if (!/^https?:\/\//.test(body)) throw new Error(`impersonate failed (HTTP ${r.status}) — likely cross-team (token can't switch to team ${team || "?"})`);
    return body;
  } finally {
    if (team) await restore();
  }
}

// Click an element by visible text, following either a same-page navigation OR a
// new-tab popup (membership.io CTA buttons open via window.open). Returns the URL.
async function clickAndTrace(page, label, timeoutMs) {
  const before = page.url();
  const loc = page.getByRole("button", { name: label }).or(page.getByRole("link", { name: label })).or(page.getByText(label)).first();
  const popupP = page.waitForEvent("popup", { timeout: 6000 }).catch(() => null);
  await loc.click({ timeout: 6000 }).catch(() => {});
  const popup = await popupP;
  if (popup) {
    await popup.waitForLoadState("domcontentloaded").catch(() => {});
    await popup.waitForTimeout(1500);
    const u = popup.url();
    await popup.close().catch(() => {});
    return u;
  }
  await page.waitForTimeout(2500);
  const now = page.url();
  return now === before ? `${now} (no navigation)` : now;
}

async function captureUrl(url, outPath, { timeoutMs = 30000, login, click, sessionUrl } = {}) {
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    // Establish a member session first (impersonation magic link), if given.
    if (sessionUrl) { await page.goto(sessionUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs }).catch(() => {}); await page.waitForTimeout(3000); }
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    await page.waitForTimeout(2000);
    if (login) {
      const pw = await page.$('input[type="password"]');
      if (pw) {
        const em = (await page.$('input[type="email"]')) || (await page.$('input[type="text"]')) || (await page.$('input:not([type="password"])'));
        if (em) await em.fill(login.email);
        await pw.fill(login.password);
        const btn = (await page.$('button:has-text("Sign In")')) || (await page.$('button:has-text("Sign in")')) || (await page.$('button[type="submit"]'));
        if (btn) await btn.click();
        await page.waitForTimeout(4500);
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs }).catch(() => {});
        await page.waitForTimeout(2500);
      }
    }
    let landedUrl = null;
    if (click) landedUrl = await clickAndTrace(page, click, timeoutMs);
    await page.screenshot({ path: outPath, fullPage: true });
    return { path: outPath, landedUrl };
  } finally {
    await browser.close();
  }
}

module.exports = { extractPreviewUrls, extractLogin, extractClickShots, extractImpersonations, mintMagicLink, captureUrl };

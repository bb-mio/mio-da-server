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

// A hub's page on membership.io: any <name>.membership.io that isn't one of our own sites. Hubs use
// hub-xxxx.membership.io AND custom subdomains (composerscircle.membership.io); only the first
// was recognized until 2026-10-26, so a shot of a custom-subdomain hub was silently dropped.
const OUR_SITES = /^(?:app|help|www|api|status|blog|docs|cdn|assets)\.membership\.io$/i;
function isHubUrl(u) {
  try { const h = new URL(u).host; return /^[a-z0-9-]+\.membership\.io$/i.test(h) && !OUR_SITES.test(h); } catch { return false; }
}
const trimUrl = (u) => String(u).replace(/[.,;]+$/, "");

function extractPreviewUrls(text, max = 3) {
  const s = String(text || "");
  const found = [];
  // An explicit "PLAIN SHOT: <url>" line can be any host: a hub on its own custom domain.
  for (const m of s.matchAll(/PLAIN SHOT:\s*<?(https?:\/\/[^\s>|`"')\]]+)/gi)) found.push(trimUrl(m[1]));
  for (const m of s.matchAll(/https?:\/\/[a-z0-9-]+\.membership\.io[^\s)\]>"'`|]*/gi)) if (isHubUrl(m[0])) found.push(trimUrl(m[0]));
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
// Any host is accepted here (it's an explicit request): a hub on a custom domain included.
function extractClickShots(text, max = 3) {
  const re = /SHOT_CLICK:\s*<?(https?:\/\/[^\s>|]+)(?:\|[^>]*)?>?\s*>>\s*([^\n]+)/gi;
  const out = []; let m;
  while ((m = re.exec(String(text || ""))) && out.length < max) {
    out.push({ url: trimUrl(m[1].trim()), click: m[2].trim().replace(/[`*"]/g, "") });
  }
  return out;
}

// BY HUB ID — the address is resolved from the hub record (src/hubUrl.js), so the DA never needs
// the customer to paste a link:
//   HUB_SHOT: hub=<id|hash> [path=/register]
//   SHOT_CLICK: hub=<id|hash> [path=/register] >> Join Now
function extractHubShots(text, max = 3) {
  const out = [];
  const s = String(text || "");
  for (const m of s.matchAll(/HUB_SHOT:\s*hub=([A-Za-z0-9]+)(?:\s+path=(\S+))?/gi)) out.push({ hub: m[1], path: (m[2] || "").replace(/[`*]/g, ""), click: null });
  for (const m of s.matchAll(/SHOT_CLICK:\s*hub=([A-Za-z0-9]+)(?:\s+path=(\S+))?\s*>>\s*([^\n]+)/gi)) out.push({ hub: m[1], path: (m[2] || "").replace(/[`*]/g, ""), click: m[3].trim().replace(/[`*"]/g, "") });
  return out.slice(0, max);
}

// Every capture the answer asks for, with hub ids resolved to their live address, plus a note for
// each request that can't run, so the thread (and the agent) know it didn't happen instead of the
// request vanishing. → { previews: [url], clicks: [{ url, click }], notes: [text] }
async function planShots(text, { resolveHub = (h) => require("./hubUrl").resolve(h) } = {}) {
  const s = String(text || "");
  const previews = extractPreviewUrls(s);
  const clicks = extractClickShots(s);
  const notes = [];
  for (const h of extractHubShots(s)) {
    try {
      const r = await resolveHub(h.hub);
      const url = require("./hubUrl").pageUrl(r.url, h.path);
      if (h.click) clicks.push({ url, click: h.click }); else if (!previews.includes(url)) previews.push(url);
    } catch (e) {
      notes.push(`📸 Couldn't find the address of hub ${h.hub}${h.path ? ` (${h.path})` : ""}: ${String(e.message).slice(0, 140)}`);
    }
  }
  // A capture request in a shape none of the above reads (no URL, a typo): say so.
  const taken = [...previews, ...clicks.map((c) => c.url)];
  for (const m of s.matchAll(/^[ \t>*•-]*(PLAIN SHOT|SHOT_CLICK|HUB_SHOT):?[^\n]*$/gim)) {
    const line = m[0].trim();
    const url = (line.match(/https?:\/\/[^\s>|`"')\]]+/) || [])[0];
    const byHub = /hub=[A-Za-z0-9]+/i.test(line);
    if (byHub || (url && taken.includes(trimUrl(url)))) continue;
    notes.push(`📸 Couldn't run this capture (no address it could use): ${line.slice(0, 160)}`);
  }
  return { previews, clicks, notes };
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

// engine: chromium (default) | webkit (Safari) | firefox; device: a Playwright device such as
// "iPhone 15" (or iphone / ipad / android), which runs on that device's engine (src/browsers.js).
async function captureUrl(url, outPath, { timeoutMs = 30000, login, click, sessionUrl, engine, device } = {}) {
  const pw = require("playwright-core");
  const b = require("./browsers").resolve({ engine, device }, pw.devices);
  const browser = await pw[b.engine].launch({ headless: true, timeout: timeoutMs });
  try {
    const page = await require("./browsers").openPage(browser, b); // a clear error, not a hang (WebKit on the Air)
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
    return { path: outPath, landedUrl, engine: b.engine, device: b.device };
  } finally {
    await browser.close();
  }
}

module.exports = { extractPreviewUrls, extractLogin, extractClickShots, extractHubShots, planShots, isHubUrl, extractImpersonations, mintMagicLink, captureUrl };

// CLI for the DA: one page on a chosen engine, e.g. a Safari-only or iPhone-only problem.
//   node src/screenshot.js <url> <out.png> [--engine webkit|firefox|chromium] [--device "iPhone 15"|iphone|ipad|android]
//        [--login <email> <password>] [--click "Button label"]
//   node src/screenshot.js --hub <id|hash> [--path /register] <out.png> [...same options]
// --hub resolves the hub's live address from its record (src/hubUrl.js): custom domain, custom
// subdomain or hub-xxxx, whichever members use. A logged-out page is what a VISITOR sees; for
// what a member sees use impersonate-view.mjs.
// --login is for test accounts we made (never a customer's password): it fills the page's
// sign-in form, submits, and comes back to the url.
if (require.main === module) {
  const a = process.argv.slice(2);
  const opt = (k) => { const i = a.indexOf(`--${k}`); return i >= 0 ? a[i + 1] : undefined; };
  const li = a.indexOf("--login");
  const pos = a.filter((x, i) => !x.startsWith("--") && !(i > 0 && a[i - 1].startsWith("--")) && !(li >= 0 && i === li + 2));
  const hub = opt("hub");
  const usage = 'usage: node src/screenshot.js <url> <out.png> | --hub <id|hash> [--path /register] <out.png>  [--engine webkit|firefox|chromium] [--device "iPhone 15"] [--login <email> <password>] [--click "Label"]';
  const out = hub ? pos[0] : pos[1];
  if (!out || (!hub && !pos[0])) { console.error(usage); process.exit(2); }
  const login = li >= 0 ? { email: a[li + 1], password: a[li + 2] } : undefined;
  (hub ? require("./hubUrl").resolve(hub).then((r) => require("./hubUrl").pageUrl(r.url, opt("path"))) : Promise.resolve(pos[0]))
    .then((url) => captureUrl(url, out, { engine: opt("engine"), device: opt("device"), login, click: opt("click") }).then((r) => ({ r, url })))
    .then(({ r, url }) => { console.log(`${require("./browsers").label(r)}: ${url} → ${out}${r.landedUrl ? ` | clicked → ${r.landedUrl}` : ""}`); process.exit(0); })
    .catch((e) => { console.error(`screenshot failed: ${e.message.split("\n")[0]}`); process.exit(1); });
}

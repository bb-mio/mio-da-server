// zapBrowser — the DA's hands in Zapier's editor (Brandon, 2026-09-30). The Zapier
// MCP can't build Zaps, so the DA builds them here with Brandon's saved Zapier login
// (data/zapier-session.json), one Playwright snippet per turn, testing and
// screenshotting each step. Guards:
//   - only the Zap it created this session (any other Zap's editor is left at once);
//   - Publish / Turn Zap on are removed from the page, and code naming them is refused;
//   - settings, billing and connection pages are blocked at the network level;
//   - snippets get `page` only: no evaluate/route/fetch/require, goto only to the
//     Zap's editor or a Google Form;
//   - a Membership.io step left on a brandon.b@ account is flagged as a violation.
//
//   node src/zapBrowser.js start
//   node src/zapBrowser.js new "<short name>"   create a Zap (renamed "DA test: <name>" by `finish`)
//   node src/zapBrowser.js do <verb> [args]     one editor move (see zapSteps.js): app, account, map, test, ...
//   node src/zapBrowser.js plan <file.txt>      several `do` moves, one per line; stops at the first failure
//   node src/zapBrowser.js run <file.js>        run Playwright code with `page`; prints what's on screen
//   node src/zapBrowser.js shot "<caption>"     screenshot for the evidence; prints the ZAP_SHOT line (max ZAPB_MAX_SHOTS)
//   node src/zapBrowser.js finish               rename to "DA test: <name>", print the Zap link
//   node src/zapBrowser.js stop
const fs = require("fs");
const path = require("path");

const DIR = process.env.ZAPB_DIR || "/tmp/zapb";
const STATE = path.join(DIR, "state.json");
const SHOTS = path.join(DIR, "shots");
const SESSION = process.env.ZAPIER_SESSION_FILE || path.join(__dirname, "..", "data", "zapier-session.json");
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const BLOCKED_PAGES = /zapier\.com\/(app\/(settings|billing|connections|account|team|members|admin|history)|account|billing|pricing)/i;
const MAX_SHOTS = Number(process.env.ZAPB_MAX_SHOTS || 12);
const GOTO_OK = /^https:\/\/(zapier\.com\/(webintent\/create-zap|editor\b)|docs\.google\.com\/forms\/|forms\.gle\/)/i;

// Snippet code the DA may run: Playwright page actions only.
function checkCode(code) {
  const bad = [
    [/\.(evaluate|evaluateHandle|evaluateAll|\$eval|\$\$eval|addInitScript|addScriptTag|exposeFunction|exposeBinding|route|unroute|routeFromHAR|setExtraHTTPHeaders|context)\s*\(/, "page scripting/network hooks"],
    [/\b(ctx|browser|request|require|process|globalThis|fetch|XMLHttpRequest|eval|Function|import)\s*[.(]/, "non-page APIs"],
    [/publish|turn\s*(the\s*)?zap\s*on|turn\s*on\s*(the\s*)?zap/i, "publishing or turning a Zap on"],
  ];
  for (const [re, what] of bad) if (re.test(code)) return `refused: ${what} is not allowed in DA browser code`;
  for (const m of code.matchAll(/goto\(\s*(["'`])([^"'`]*)\1/g)) if (!GOTO_OK.test(m[2])) return `refused: goto ${m[2]} (only the Zap editor or a Google Form)`;
  if (/goto\(\s*[^"'`\s]/.test(code)) return "refused: goto needs a literal URL";
  return null;
}

// Brandon's real accounts: membership.io/Searchie logins and his personal Gmail.
const accountViolation = (text) => /(brandon\.b@(membership|searchie)\.io|br\.boualavong@gmail\.com)(\s+#\d+)?(\s+\(Legacy\))?\s+Used in/i.test(String(text || ""));

// ZAP_SHOT lines the worker uploads; only files this tool wrote.
function extractZapShots(text) {
  return [...String(text || "").matchAll(/^ZAP_SHOT:\s*(\S+\.png)\s*(?:\|\s*(.+?))?\s*$/gm)]
    .map((m) => ({ path: m[1], caption: (m[2] || "Zap step").trim() }))
    .filter((s) => path.resolve(s.path).startsWith(SHOTS + path.sep));
}
const stripZapShots = (text) => String(text || "").replace(/^ZAP_SHOT:.*$\n?/gm, "").replace(/\n{3,}/g, "\n\n");

// Set by the DA's launcher (mioVaRunner) only on write-enabled Zapier runs.
const startAllowed = (env = process.env) => env.ZAPB_ALLOWED === "1";
const zapIdOf = (url) => (String(url).match(/\/editor\/(\d+)/) || [])[1] || null;
const load = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return null; } };
const save = (s) => fs.writeFileSync(STATE, JSON.stringify(s), { mode: 0o600 });

async function connect() {
  const st = load();
  if (!st || !st.port) throw new Error("browser not started (run: node src/zapBrowser.js start)");
  const { chromium } = require("playwright-core");
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${st.port}`);
  const ctx = b.contexts()[0];
  const page = ctx.pages().filter((p) => /zapier\.com|google\.com/.test(p.url())).pop() || ctx.pages()[0];
  return { st, page };
}

// Keep the page on this session's Zap; returns a note if it had to move it back.
async function stayOnOwnZap(st, page) {
  const url = page.url(), id = zapIdOf(url);
  if (/docs\.google\.com\/forms|forms\.gle/.test(url)) return null;
  if (st.zapId && id && id !== st.zapId) { await page.goto(`https://zapier.com/editor/${st.zapId}`, { waitUntil: "domcontentloaded" }); return `left Zap ${id}: only Zap ${st.zapId} (this session's) may be edited`; }
  if (!/zapier\.com\/editor/.test(url) && st.zapId) { await page.goto(`https://zapier.com/editor/${st.zapId}`, { waitUntil: "domcontentloaded" }); return "returned to this session's Zap"; }
  if (!st.zapId && id) { st.zapId = id; save(st); }
  return null;
}

async function onScreen(page) {
  return page.locator("button,[role=button],a,input,textarea,[role=option],[role=menuitem],[role=tab],[role=combobox],[role=radio]").evaluateAll((els) =>
    els.filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight; })
      .map((e) => (e.getAttribute("aria-label") || e.innerText || e.value || e.getAttribute("placeholder") || "").trim().replace(/\s+/g, " ").slice(0, 70))
      .filter(Boolean)).then((a) => [...new Set(a)].slice(0, 90)).catch(() => []);
}

async function serve(port) {
  const { chromium } = require("playwright-core");
  const profile = path.join(DIR, "profile");
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const ctx = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1440, height: 950 }, userAgent: UA,
    args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"] });
  await ctx.addCookies(JSON.parse(fs.readFileSync(SESSION, "utf8")).cookies);
  await ctx.route(BLOCKED_PAGES, (r) => r.abort());
  await ctx.addInitScript(() => {
    const HIDE = /^(publish|publish this zap|publish zap|turn zap on|turn on zap|turn on)$/i;
    const sweep = () => document.querySelectorAll("button,[role=button],[role=switch]").forEach((el) => {
      const l = (el.getAttribute("aria-label") || el.innerText || "").trim();
      if (HIDE.test(l)) { el.style.display = "none"; el.setAttribute("disabled", ""); el.setAttribute("aria-hidden", "true"); }
    });
    new MutationObserver(sweep).observe(document, { subtree: true, childList: true });
    document.addEventListener("DOMContentLoaded", sweep);
  });
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto("https://zapier.com/app/home", { waitUntil: "domcontentloaded" });
  const signedIn = !/login|sign/.test(page.url());
  save({ ...load(), ready: true, signedIn });
  const quit = () => ctx.close().catch(() => {}).finally(() => process.exit(0));
  process.on("SIGTERM", quit); process.on("SIGINT", quit);
  setInterval(() => {}, 1 << 30);
}

// Run editor moves; each result says what it did. A failure stops the rest and shows the screen.
async function runMoves(st, page, moves) {
  const { VERBS } = require("./zapSteps");
  const done = [];
  const t0 = Date.now();
  for (const [verb, ...args] of moves) {
    const fn = VERBS[verb];
    if (!fn) return JSON.stringify({ done, failed: `${verb}: unknown verb (${Object.keys(VERBS).join(", ")})` });
    const t = Date.now();
    let result, error;
    try { result = await fn(page, args); } catch (e) { error = String(e.message).split("\n")[0].slice(0, 300); }
    const moved = await stayOnOwnZap(st, page);
    const violation = accountViolation(await page.locator("body").innerText().catch(() => "")) ? "VIOLATION: a step is on one of Brandon's real brandon.b@ accounts; switch it to team+scraper@membership.io before anything else" : null;
    const entry = { do: [verb, ...args].join(" "), ms: Date.now() - t, ...(error ? { error } : { result }), ...(moved ? { moved } : {}), ...(violation ? { violation } : {}) };
    done.push(entry);
    if (error || violation) return JSON.stringify({ zapId: st.zapId, ms: Date.now() - t0, done, onScreen: await onScreen(page) });
  }
  return JSON.stringify({ zapId: st.zapId, ms: Date.now() - t0, done });
}

async function main(cmd, arg, argv = []) {
  if (cmd === "serve") return serve(Number(arg));
  if (cmd === "start") {
    if (!startAllowed()) return "refused: zapBrowser only runs on write-enabled Zapier runs (this run is read-only; its step tests would write to Membership.io)";
    fs.mkdirSync(SHOTS, { recursive: true, mode: 0o700 });
    const port = await new Promise((res) => { const s = require("net").createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
    const child = require("child_process").spawn(process.execPath, [__filename, "serve", String(port)], { detached: true, stdio: "ignore", env: process.env });
    child.unref();
    save({ pid: child.pid, port, zapId: null, created: false, shots: 0 });
    for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 500)); const st = load(); if (st && st.ready) return st.signedIn ? "browser ready, signed in to Zapier" : "ERROR: the saved Zapier login has expired (Brandon must re-run the login script)"; }
    return "ERROR: browser did not start";
  }
  if (cmd === "stop") {
    const st = load();
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    if (st && st.pid) {
      try { process.kill(st.pid, "SIGTERM"); } catch {}
      for (let i = 0; i < 20 && alive(st.pid); i++) await new Promise((r) => setTimeout(r, 250));
      if (alive(st.pid)) { try { process.kill(st.pid, "SIGKILL"); } catch {} }
    }
    if (st && st.port) { try { require("child_process").execSync(`pkill -9 -f "remote-debugging-port=${st.port}"`, { stdio: "ignore" }); } catch {} }
    fs.rmSync(path.join(DIR, "profile"), { recursive: true, force: true });
    try { fs.unlinkSync(STATE); } catch {}
    return "browser stopped";
  }
  const { st, page } = await connect();
  if (cmd === "new") {
    if (st.created) return `refused: this session already created Zap ${st.zapId || "(unsaved)"}; one Zap per session`;
    await page.goto("https://zapier.com/webintent/create-zap", { waitUntil: "domcontentloaded" });
    await page.waitForURL(/zapier\.com\/editor/, { timeout: 60000 });
    await page.waitForTimeout(3000);
    st.created = true; st.name = String(arg || "untitled").slice(0, 60); st.zapId = zapIdOf(page.url()); save(st);
    return JSON.stringify({ created: true, name: `DA test: ${st.name}`, note: "the Zap gets its id once the first step is saved; `finish` renames it" });
  }
  if (!st.created) return "refused: create the Zap first with `new`";
  if (cmd === "run") {
    const code = fs.readFileSync(arg, "utf8");
    const refusal = checkCode(code);
    if (refusal) return refusal;
    const t0 = Date.now();
    let out;
    try { out = await new (Object.getPrototypeOf(async function () {}).constructor)("page", code)(page); }
    catch (e) { out = "ERR " + String(e.message).split("\n")[0].slice(0, 300); }
    const ms = Date.now() - t0;
    const moved = await stayOnOwnZap(st, page);
    const text = await page.locator("body").innerText().catch(() => "");
    const violation = accountViolation(text) ? "VIOLATION: a step is on one of Brandon's real brandon.b@ accounts; switch it to team+scraper@membership.io before anything else" : null;
    return JSON.stringify({ zapId: st.zapId, path: new URL(page.url()).pathname, ms, out: out === undefined ? null : out, ...(moved ? { moved } : {}), ...(violation ? { violation } : {}), onScreen: await onScreen(page) });
  }
  if (cmd === "do") return runMoves(st, page, [argv.length === 1 ? require("./zapSteps").splitArgs(argv[0]) : argv]); // `do "retest A"` works too
  if (cmd === "plan") return runMoves(st, page, require("./zapSteps").parsePlan(fs.readFileSync(arg, "utf8")));
  if (cmd === "shot") {
    if ((st.shots || 0) >= MAX_SHOTS) return `refused: ${MAX_SHOTS} screenshots already. Screenshots are for the evidence only (each step's settings and its test result); use \`do fields\` and the \`do\` results to see what happened`;
    await stayOnOwnZap(st, page);
    st.shots = (st.shots || 0) + 1; save(st);
    const file = path.join(SHOTS, `${String(st.shots).padStart(2, "0")}-${String(arg || "step").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}.png`);
    await page.screenshot({ path: file });
    return `ZAP_SHOT: ${file} | ${String(arg || "Zap step").replace(/\n/g, " ")}`;
  }
  if (cmd === "finish") {
    await stayOnOwnZap(st, page);
    const want = `DA test: ${st.name}`;
    let renamed = (await page.locator("body").innerText()).includes(want);
    if (!renamed) {
      // the title opens a menu (Rename, Duplicate, …); Rename swaps in the asset-rename input
      await page.getByRole("button", { name: /Untitled Zap/ }).first().click({ timeout: 8000 }).catch(() => {});
      await page.getByRole("menuitem", { name: /^Rename$/ }).click({ timeout: 8000 }).catch(() => {});
      const input = page.locator('input[name="asset-rename"]').first();
      if (await input.count()) { await input.fill(want); await input.press("Enter"); await page.waitForTimeout(2000); }
      renamed = (await page.locator("body").innerText()).includes(want);
    }
    return JSON.stringify({ zapId: st.zapId, name: renamed ? want : "rename not confirmed", link: st.zapId ? `https://zapier.com/editor/${st.zapId}/draft` : null, state: "draft, off" });
  }
  return "usage: start | new <name> | do <verb> [args] | plan <file.txt> | run <file.js> | shot <caption> | finish | stop";
}

if (require.main === module) {
  main(process.argv[2], process.argv.slice(3).join(" "), process.argv.slice(3))
    .then((r) => { if (r !== undefined) console.log(r); if (process.argv[2] !== "serve") process.exit(0); })
    .catch((e) => { console.log("ERROR: " + e.message); process.exit(1); });
}

module.exports = { checkCode, accountViolation, extractZapShots, stripZapShots, zapIdOf, startAllowed, SHOTS };

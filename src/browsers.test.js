const test = require("node:test");
const assert = require("node:assert");
const { resolve, label } = require("./browsers");

const devices = {
  "iPhone 15": { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) … Safari/604.1", viewport: { width: 393, height: 659 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, defaultBrowserType: "webkit" },
  "Pixel 7": { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7) … Chrome", viewport: { width: 412, height: 839 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true, defaultBrowserType: "chromium" },
};

test("engines by the names people use: safari = WebKit, chrome/edge = Chromium, firefox = Gecko; Chrome by default", () => {
  assert.equal(resolve({ engine: "safari" }, devices).engine, "webkit");
  assert.equal(resolve({ engine: "Chrome" }, devices).engine, "chromium");
  assert.equal(resolve({ engine: "gecko" }, devices).engine, "firefox");
  const d = resolve({}, devices);
  assert.deepEqual([d.engine, d.device, d.contextOptions], ["chromium", null, { viewport: { width: 1280, height: 900 } }]);
});

test("an iPhone runs on WebKit (every iPhone browser does), with its screen, user agent and touch", () => {
  const r = resolve({ device: "iphone" }, devices);
  assert.equal(r.engine, "webkit");
  assert.equal(r.device, "iPhone 15");
  assert.equal(r.contextOptions.isMobile, true);
  assert.equal(r.contextOptions.defaultBrowserType, undefined, "not a page option");
  assert.equal(label(r), "WebKit (as in Safari), iPhone 15");
  assert.equal(resolve({ device: "pixel 7" }, devices).engine, "chromium");
});

test("Firefox has no mobile mode in Playwright, so a device on Firefox keeps its size but not isMobile", () => {
  const r = resolve({ engine: "firefox", device: "iPhone 15" }, devices);
  assert.equal(r.engine, "firefox");
  assert.equal(r.contextOptions.isMobile, undefined);
  assert.equal(r.contextOptions.viewport.width, 393);
});

test("unknown names say what to use", () => {
  assert.throws(() => resolve({ engine: "opera" }, devices), /unknown engine "opera" \(chromium\/chrome, webkit\/safari, firefox\)/);
  assert.throws(() => resolve({ device: "Nokia 3310" }, devices), /unknown device "Nokia 3310"/);
});

test("a browser that never opens a page gives a clear error instead of a hang (WebKit on the Air)", async () => {
  const { openPage, WEBKIT_DOWN } = require("./browsers");
  const stuck = { newPage: () => new Promise(() => {}) };
  await assert.rejects(openPage(stuck, { engine: "webkit", contextOptions: {} }, 30), (e) => e.message === WEBKIT_DOWN);
  await assert.rejects(openPage(stuck, { engine: "firefox", contextOptions: {} }, 30), /firefox didn't open a page within 0\.03 s/);
  assert.equal(await openPage({ newPage: async (o) => ({ ok: o.viewport.width }) }, { engine: "chromium", contextOptions: { viewport: { width: 1280 } } }, 30).then((p) => p.ok), 1280);
});

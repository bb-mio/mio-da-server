// browsers — which engine a DA screenshot or member view runs on (Brandon, 2026-10-22: "include
// other browser types for testing ... having multiple browser types will help a lot").
//
// On a Mac, Chrome and Edge are Chromium (Blink), Safari is WebKit, Firefox is Gecko. On an
// iPhone or iPad EVERY browser (Safari, Chrome, Firefox) is WebKit, so an iPhone or iPad device
// profile runs on WebKit. Playwright's webkit and firefox builds live in
// ~/Library/Caches/ms-playwright (installed 2026-10-22 for playwright-core 1.61.1).
const ENGINES = ["chromium", "webkit", "firefox"];
const ALIASES = { chromium: "chromium", chrome: "chromium", edge: "chromium", blink: "chromium",
  webkit: "webkit", safari: "webkit", firefox: "firefox", gecko: "firefox" };
// Shorthands for the devices a support ticket names most.
const DEVICE_ALIASES = { iphone: "iPhone 15", ipad: "iPad Pro 11", android: "Pixel 7" };

// Pure: { engine, device, contextOptions } for browser.newPage(); throws on an unknown name.
function resolve({ engine, device } = {}, devices = require("playwright-core").devices) {
  let dev = null, deviceName = null;
  if (device) {
    deviceName = DEVICE_ALIASES[String(device).toLowerCase()] || device;
    const key = Object.keys(devices).find((k) => k.toLowerCase() === String(deviceName).toLowerCase());
    if (!key) throw new Error(`unknown device "${device}" (try "iPhone 15", "iPad Pro 11", "Pixel 7", or iphone / ipad / android)`);
    dev = devices[key]; deviceName = key;
  }
  let e = null;
  if (engine) {
    e = ALIASES[String(engine).toLowerCase()];
    if (!e) throw new Error(`unknown engine "${engine}" (chromium/chrome, webkit/safari, firefox)`);
  } else e = dev ? dev.defaultBrowserType : "chromium";
  const contextOptions = dev ? { ...dev } : { viewport: { width: 1280, height: 900 } };
  delete contextOptions.defaultBrowserType;
  if (e === "firefox") delete contextOptions.isMobile; // Playwright's Firefox has no mobile mode
  return { engine: e, device: deviceName, contextOptions };
}

// A new page, or a clear error instead of a hang. Playwright's WebKit build starts on the Air (a
// 2020 Intel MacBook Air, macOS 15) but its page process never answers, headless or not, from
// ssh or the GUI session (checked 2026-10-22), so a WebKit run would otherwise wait forever.
const WEBKIT_DOWN = "WebKit (Safari's engine) doesn't run on this Air: Playwright's WebKit never opens a page on this Intel Mac. A Safari- or iPhone-only problem can't be reproduced here; use --engine firefox to rule out Chrome, and say a real Safari/iPhone test is needed.";
async function openPage(browser, r, ms = Number(process.env.BROWSER_PAGE_TIMEOUT_MS || 20000)) {
  let t;
  const late = new Promise((_, reject) => { t = setTimeout(() => reject(new Error(r.engine === "webkit" ? WEBKIT_DOWN : `${r.engine} didn't open a page within ${ms / 1000} s`)), ms); });
  try { return await Promise.race([browser.newPage(r.contextOptions), late]); } finally { clearTimeout(t); }
}

const label = (r) => `${{ chromium: "Chromium (Blink, as in Chrome)", webkit: "WebKit (as in Safari)", firefox: "Firefox (Gecko)" }[r.engine]}${r.device ? `, ${r.device}` : ""}`;

module.exports = { resolve, openPage, label, ENGINES, WEBKIT_DOWN };

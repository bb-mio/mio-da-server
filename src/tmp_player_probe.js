const { chromium } = require("playwright-core");

const MAGIC = process.argv[2];
const HUB_HOST = "https://hub-4yw4l182x7.membership.io";
const PLAYLIST_HASH = "m6bPzqBjOX";

(async () => {
  const browser = await chromium.launch({
    headless: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    await page.goto(MAGIC, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(3000);
    console.log("after magic link url=", page.url());

    // fetch files in the playlist using the now-authenticated session
    const files = await page.evaluate(async ({ hubHost, playlistHash }) => {
      const res = await fetch(`${hubHost}/api/hub/KrplbarR18/${playlistHash}/files`, {
        headers: { accept: "application/json" },
        credentials: "include",
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    }, { hubHost: HUB_HOST, playlistHash: PLAYLIST_HASH });
    console.log("files status", files.status);
    const list = (files.body && (files.body.data || files.body)) || [];
    console.log("file count", Array.isArray(list) ? list.length : "n/a");
    const first = Array.isArray(list) ? list[0] : null;
    console.log("first file", JSON.stringify(first).slice(0, 500));

    const fileHash = first && (first.hash || first.file_hash);
    if (!fileHash) {
      console.log("NO FILE HASH FOUND - dumping raw body");
      console.log(JSON.stringify(files.body).slice(0, 2000));
      return;
    }

    const watchUrl = `${HUB_HOST}/watch/${fileHash}`;
    console.log("navigating to", watchUrl);
    await page.goto(watchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(5000);

    // walk shadow DOM to find mio-player and its control buttons
    const info = await page.evaluate(() => {
      const out = { hasMioPlayer: false, buttons: [], menus: [] };
      const walk = (root, depth) => {
        for (const el of root.querySelectorAll("*")) {
          if (el.tagName.toLowerCase() === "mio-player") out.hasMioPlayer = true;
          if (el.tagName === "BUTTON" || el.getAttribute?.("role") === "button" || el.getAttribute?.("role") === "menuitem" || el.getAttribute?.("role") === "menuitemradio") {
            const label = el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 40) || "";
            if (label) out.buttons.push(label);
          }
          if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
        }
      };
      walk(document, 0);
      return out;
    });
    console.log("PLAYER INFO", JSON.stringify(info, null, 2));

    // try to find and click the settings/gear button
    const settingsClicked = await page.evaluate(() => {
      const findDeep = (root, pred) => {
        for (const el of root.querySelectorAll("*")) {
          if (pred(el)) return el;
          if (el.shadowRoot) {
            const r = findDeep(el.shadowRoot, pred);
            if (r) return r;
          }
        }
        return null;
      };
      const btn = findDeep(document, (el) => {
        const label = (el.getAttribute?.("aria-label") || "").toLowerCase();
        return label.includes("setting") || label.includes("quality") || label.includes("speed");
      });
      if (btn) {
        btn.click();
        return btn.getAttribute("aria-label");
      }
      return null;
    });
    console.log("settings button clicked:", settingsClicked);
    await page.waitForTimeout(1500);

    const menuAfterClick = await page.evaluate(() => {
      const out = [];
      const walk = (root) => {
        for (const el of root.querySelectorAll("*")) {
          const role = el.getAttribute?.("role");
          if (role === "menuitem" || role === "menuitemradio" || role === "option") {
            out.push({ role, text: el.textContent?.trim().slice(0, 60), aria: el.getAttribute("aria-label") });
          }
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document);
      return out;
    });
    console.log("MENU ITEMS AFTER SETTINGS CLICK", JSON.stringify(menuAfterClick, null, 2));

    await page.screenshot({ path: "/tmp/player_probe.png" });
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error("FAILED", e);
  process.exit(1);
});

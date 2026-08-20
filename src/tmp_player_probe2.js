const { chromium } = require("playwright-core");

const MAGIC = process.argv[2];
const HUB_HOST = "https://hub-4yw4l182x7.membership.io";

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    await page.goto(MAGIC, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2000);

    await page.goto(`${HUB_HOST}/page/E3JeV`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(3000);
    console.log("on page", page.url());

    await page.screenshot({ path: "/tmp/before_click.png" });

    const img = await page.$('img');
    if (img) {
      await img.click({ force: true }).catch((e) => console.log("img click failed", e.message));
    }
    await page.waitForTimeout(4000);
    console.log("after click url", page.url());

    const info = await page.evaluate(() => {
      const out = { hasMioPlayer: false, hasVideoTag: false, buttons: [] };
      const walk = (root) => {
        for (const el of root.querySelectorAll("*")) {
          if (el.tagName.toLowerCase() === "mio-player") out.hasMioPlayer = true;
          if (el.tagName === "VIDEO") out.hasVideoTag = true;
          const role = el.getAttribute?.("role");
          if (el.tagName === "BUTTON" || role === "button" || role === "switch") {
            const label = el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 40) || "";
            if (label) out.buttons.push(label);
          }
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document);
      return out;
    });
    console.log("INFO", JSON.stringify(info, null, 2));
    await page.screenshot({ path: "/tmp/player_probe2.png" });
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error("FAILED", e); process.exit(1); });

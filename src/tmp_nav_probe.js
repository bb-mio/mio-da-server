const { chromium } = require("playwright-core");
const MAGIC = process.argv[2];

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    await page.goto(MAGIC, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(3000);

    const links = await page.evaluate(() => {
      return Array.from(document.querySelectorAll("a")).map(a => ({ text: a.textContent.trim().slice(0,40), href: a.getAttribute("href") }));
    });
    console.log(JSON.stringify(links.filter(l => l.text), null, 2));
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exit(1); });

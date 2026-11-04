// activeUsersCard — the weekly Platform Active Users report as a PNG and a CSV.
// Styled to membership.io (Brandon, 2026-11-04): the site's dark green, its Circular XX font, its
// highlighter accents, white outline brand icons, and a vertical bar per plan in a fixed order and
// color. Plain HTML + inline SVG rendered by headless Chromium; only the font comes over the network.
// Plan colors checked with the dataviz validator on #06211E: adjacent CVD and normal-vision pass,
// contrast >= 3:1; they sit above its default lightness band on purpose (the brand's highlighter
// look), and every bar carries its name and icon, so color is never the only identity.

const fs = require("fs");
const path = require("path");

const C = { bg: "#06211E", white: "#FFFFFF", soft: "rgba(255,255,255,0.68)", faint: "rgba(255,255,255,0.18)", lime: "#8ADC6D", down: "#FF8A80" };
// The site serves Circular XX itself; if a deploy renames the files, Chromium falls back to the
// system sans and renderPng reports brandFont: false so the log says so.
const FONT = "https://membership.io/_nuxt";
const FONT_FACES = `
@font-face { font-family: "CircularXXWeb"; font-weight: 400; src: url("${FONT}/CircularXXWeb-Book.DYKhYpt3.woff2") format("woff2"); }
@font-face { font-family: "CircularXXWeb"; font-weight: 700; src: url("${FONT}/CircularXXWeb-Bold.C_RErhjr.woff2") format("woff2"); }`;

const ASSETS = path.join(__dirname, "assets");
const dataUri = (file, type) => `data:${type};base64,${fs.readFileSync(path.join(ASSETS, file)).toString("base64")}`;
// [href, width ÷ height, css filter]: white line marks, drawn at the plan label's height.
function icons() {
  return {
    mio: [dataUri("mio-m.svg", "image/svg+xml"), 60 / 41, ""],
    searchie: [dataUri("searchie-mark.svg", "image/svg+xml"), 49.6 / 53.6, ""],
    tme: [dataUri("tme-mark.png", "image/png"), 1, "brightness(0) invert(1)"], // dark line art → white
  };
}
const LABEL_PX = 15; // plan label font size = icon height

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmt = (n) => Number(n).toLocaleString("en-US");
const pct = (n, total) => (!total ? "0%" : n && (100 * n) / total < 1 ? "<1%" : `${Math.round((100 * n) / total)}%`);

// Clean ticks: a 1/2/5 step giving about 5 gridlines above the tallest bar.
function ticks(max) {
  const raw = Math.max(max, 1) / 5;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw)); // counts are whole
  const top = Math.ceil(Math.max(max, 1) / step) * step;
  const out = [];
  for (let v = 0; v <= top + 1e-9; v += step) out.push(Math.round(v));
  return out;
}

// Column with a rounded data end and a square baseline end.
function columnPath(x, y, w, h, r) {
  r = Math.min(r, h, w / 2);
  if (h <= 0) return "";
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

const CHART = { W: 1072, left: 56 }; // the plan-label row lines up with the bars' slots

// bars = [{label, users, color, icon}] in display order; total = all active users (for %).
function barsSvg(bars, total) {
  const { W, left } = CHART;
  const H = 394, top = 40, bottom = 10, bw = 56; // bottom leaves room for the "0" tick label
  const plotW = W - left, plotH = H - top - bottom;
  const tk = ticks(Math.max(...bars.map((b) => b.users)));
  const yMax = tk[tk.length - 1];
  const y = (v) => top + plotH - (v / yMax) * plotH;
  const slot = plotW / bars.length;
  const grid = tk.map((v) => `<line x1="${left}" x2="${W}" y1="${y(v) - 0.5}" y2="${y(v) - 0.5}" stroke="${v === 0 ? C.white : C.faint}" stroke-width="${v === 0 ? 1.5 : 1}"/>
<text x="${left - 14}" y="${y(v) + 5}" text-anchor="end" font-size="14" fill="${C.soft}">${fmt(v)}</text>`);
  const cols = bars.map((b, i) => {
    const cx = left + slot * i + slot / 2;
    const h = (b.users / yMax) * plotH;
    const base = top + plotH;
    return `<path d="${columnPath(cx - bw / 2, base - h, bw, h, 8)}" fill="${b.color}"/>
<text x="${cx}" y="${base - h - 30}" text-anchor="middle" font-size="20" font-weight="700" fill="${C.white}">${fmt(b.users)}</text>
<text x="${cx}" y="${base - h - 11}" text-anchor="middle" font-size="14" fill="${C.soft}">${esc(pct(b.users, total))}</text>`;
  });
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Active users by plan">${grid.join("\n")}\n${cols.join("\n")}</svg>`;
}

// Plan names under the bars, each with its icon to the LEFT at the label's height, centered as a
// pair in the bar's slot (HTML, so the pair can be measured and centered; SVG text can't be).
function planLabels(bars) {
  const ic = icons();
  const cells = bars.map((b) => {
    const icon = b.icon && ic[b.icon];
    const img = icon ? `<img class="ic" src="${icon[0]}" alt="" style="height:${LABEL_PX}px;width:${(LABEL_PX * icon[1]).toFixed(1)}px${icon[2] ? `;filter:${icon[2]}` : ""}">` : "";
    const note = b.note ? `<div class="note">${esc(b.note)}</div>` : "";
    return `<div class="cell"><div class="pl">${img}<span>${esc(b.label)}</span></div>${note}</div>`;
  });
  return `<div class="plans" style="margin-left:${CHART.left}px;width:${CHART.W - CHART.left}px;grid-template-columns:repeat(${bars.length},1fr)">${cells.join("")}</div>`;
}

// data = { weeks: [{to, users}] newest first, bars, other: [{label, users}], total, periodLabel,
//          hubs: number of hubs across the active users' teams (omitted when Nova couldn't be read) }
function cardHtml({ weeks, bars, other = [], total, periodLabel, hubs }) {
  const [cur, prev] = weeks;
  const diff = prev ? cur.users - prev.users : null;
  const chip = diff === null ? ""
    : `<div class="chip" style="background:${diff < 0 ? C.down : C.lime}">${diff > 0 ? "▲ " : diff < 0 ? "▼ " : ""}${diff === 0 ? "No change" : fmt(Math.abs(diff))} vs last week</div>`;
  const otherLine = other.length ? `<div class="other">Other: ${other.map((o) => `${esc(o.label)} - ${fmt(o.users)} member${o.users === 1 ? "" : "s"}`).join(", ")}</div>` : "";
  const m = icons().mio;
  return `<!doctype html><html><head><meta charset="utf-8"><style>${FONT_FACES}
  * { box-sizing: border-box; margin: 0; }
  body { background: ${C.bg}; }
  .card { width: 1200px; background: ${C.bg}; color: ${C.white}; padding: 52px 64px 44px; font-family: "CircularXXWeb", system-ui, -apple-system, "Segoe UI", sans-serif; }
  .head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 4px; }
  .brand { display: flex; align-items: center; gap: 10px; font-size: 22px; font-weight: 700; letter-spacing: -0.3px; }
  .brand small { font-size: 15px; }
  h1 { font-size: 36px; font-weight: 700; letter-spacing: -0.6px; margin-top: 26px; }
  .sub { font-size: 17px; color: ${C.soft}; margin-top: 6px; }
  .hero { display: flex; flex-direction: column; align-items: flex-end; }
  .hero-row { display: flex; align-items: center; gap: 16px; }
  .num { font-size: 64px; font-weight: 700; line-height: 1; letter-spacing: 3px; margin-right: -3px; } /* margin cancels the trailing space so it stays right-aligned */
  .hubs { margin-top: 12px; font-size: 17px; color: ${C.soft}; }
  .hubs b { font-size: 26px; font-weight: 700; color: ${C.white}; letter-spacing: 1px; margin-right: 6px; }
  .plans { display: grid; margin-top: 8px; }
  .pl { display: flex; justify-content: center; align-items: center; gap: 7px; font-size: ${LABEL_PX}px; font-weight: 700; line-height: 1; white-space: nowrap; }
  .ic { display: block; flex: none; }
  .cell { display: flex; flex-direction: column; align-items: center; gap: 6px; }
  .note { font-size: 12px; color: ${C.soft}; white-space: nowrap; }
  .chip { display: inline-block; padding: 7px 14px; border-radius: 999px; color: ${C.bg}; font-size: 15px; font-weight: 700; white-space: nowrap; }
  .other { margin-top: 30px; font-size: 14px; color: ${C.soft}; }
</style></head><body><div class="card">
  <div class="head">
    <div>
      <div class="brand"><img src="${m[0]}" width="${(24 * m[1]).toFixed(1)}" height="24" alt=""><span>membership<small>.io</small></span></div>
      <h1>Platform Active Users</h1>
      <div class="sub">${esc(periodLabel)}</div>
    </div>
    <div class="hero">
      <div class="hero-row">${chip}<div class="num">${fmt(cur.users)}</div></div>
      ${Number.isFinite(hubs) ? `<div class="hubs"><b>${fmt(hubs)}</b>hubs from active members</div>` : ""}
    </div>
  </div>
  ${barsSvg(bars, total)}
  ${planLabels(bars)}
  ${otherLine}
</div></body></html>`;
}

// Renders the card; resolves to { brandFont } (false = Circular didn't load, system sans was used).
async function renderPng(html, outPath) {
  const pw = require("playwright-core");
  const browser = await pw.chromium.launch({ headless: true, timeout: 30000 });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    await page.setContent(html, { waitUntil: "networkidle", timeout: 30000 });
    const brandFont = await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check('700 20px "CircularXXWeb"'); });
    await page.locator(".card").screenshot({ path: outPath });
    return { brandFont };
  } finally {
    await browser.close();
  }
}

function csvCell(v) {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(header, rows) {
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
}

module.exports = { cardHtml, renderPng, toCsv, barsSvg, planLabels, ticks };

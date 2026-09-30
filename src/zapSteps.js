// zapSteps — one-line editor moves for zapBrowser (Brandon, 2026-09-30). The DA's
// first browser build took 25+ minutes, almost all of it spent finding Zapier's
// controls one snippet (and one screenshot) at a time. Each verb here is a whole
// move with the controls already worked out, and it checks its own result, so a
// build is ~12 calls instead of ~100. Verbs (quote multi-word args):
//   open <n>                      open step n (1 = trigger)
//   app "<App>" "<Event>"         choose the app and event on an empty step
//   account "<email>"             pick the connection whose name is exactly <email>
//   continue                      the step's Continue button
//   choose "<Field>" "<value>"    pick a value in a dropdown field
//   map "<Field>" "<data label>"  insert a previous step's data (dropdowns are switched to Custom first)
//   fields                        what the step's fields are set to now
//   test                          Test trigger / Test step (Retest step), returns the result
//   find-new                      trigger: pull records added since the last test
//   record <letter>               trigger: select a sample record, returns its data
//   use-record                    trigger: Continue with selected record
//   retest <letter>               select trigger record <letter>, then retest the last step with it
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const firstLine = (t) => String(t || "").split("\n")[0].trim();
const clean = (t) => String(t || "").split("\n").map((l) => l.replace(/﻿/g, "").trim())
  .filter((l) => l && !/^(Loading|Enter text or insert data…|\/for field mapping)$/.test(l)).join(" | ");
const wait = (page, ms) => page.waitForTimeout(ms);

// Split a command line into args, honouring "double" and 'single' quotes.
function splitArgs(line) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(line)))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

// A plan file: one verb per line; blank lines and # comments skipped.
const parsePlan = (text) => String(text || "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map(splitArgs);

const body = (page) => page.locator("body").innerText().catch(() => "");
async function panel(page) {
  const b = await body(page);
  const i = b.search(/Setup\nConfigure\nTest\n/);
  return i < 0 ? "" : b.slice(i + 20);
}
const tab = (page) => ((page.url().match(/\/draft\/\d+\/(\w+)/) || [])[1] || "");

// Click the button (among `loc`) whose first text line is exactly `label`.
async function clickExact(loc, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const n = await loc.count();
    for (let i = 0; i < n; i++) {
      const el = loc.nth(i);
      if (firstLine(await el.innerText().catch(() => "")) === label && await el.isVisible().catch(() => false)) { await el.click({ timeout: 5000 }); return true; }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function toTestTab(page) {
  for (let k = 0; k < 4 && tab(page) !== "sample"; k++) {
    await page.getByRole("button", { name: /^Continue$/ }).last().click({ timeout: 10000 });
    await wait(page, 2500);
  }
  if (tab(page) !== "sample") throw new Error("could not reach the Test tab (finish the required fields first)");
}

const stepButtons = (page) => page.getByRole("button", { name: /^Open (?!step details|chat options|Copilot)(Untitled Step|.+ in .+)$/ });
const stepId = (page) => (page.url().match(/\/draft\/(\d+)\//) || [])[1] || "";

async function open(page, n) {
  const k = Number(n);
  const btns = stepButtons(page);
  if (!(k >= 1) || k > await btns.count()) throw new Error(`no step ${n} (the Zap has ${await btns.count()})`);
  await btns.nth(k - 1).click({ timeout: 10000 });
  await wait(page, 2500);
  return `step ${k} open (${(await btns.nth(k - 1).getAttribute("aria-label")).replace(/^Open /, "")})`;
}

async function app(page, name, event) {
  if (!name || !event) throw new Error('usage: app "<App>" "<Event>"');
  let box = page.locator('input[aria-label="Search apps"]:visible').first();
  if (!await box.count()) { await page.getByRole("button", { name: "Open Untitled Step" }).first().click({ timeout: 10000 }); await wait(page, 2000); box = page.locator('input[aria-label="Search apps"]:visible').first(); }
  await box.fill("");
  await box.focus();
  await page.keyboard.type(name, { delay: 25 });
  await wait(page, 2500);
  if (!await clickExact(page.getByRole("button").filter({ hasText: name }), name)) throw new Error(`app "${name}" not found in the app search`);
  const chooser = page.getByText(/^Choose an event$/).first();
  await chooser.waitFor({ timeout: 20000 });
  await chooser.click();
  await wait(page, 1500);
  if (!await clickExact(page.getByRole("option"), event)) {
    const all = (await page.getByRole("option").allInnerTexts()).map(firstLine);
    throw new Error(`event "${event}" not found; ${name} has: ${all.join(", ")}`);
  }
  await wait(page, 2500);
  return `${name} > ${event}`;
}

const REAL_ACCOUNTS = /brandon\.b@|br\.boualavong@/i;
async function account(page, email) {
  if (!email) throw new Error('usage: account "<email>"');
  if (REAL_ACCOUNTS.test(email)) throw new Error(`refused: ${email} is one of Brandon's real accounts; use the test account`);
  await page.getByRole("button", { name: /Select .+ auth for zap|Change account for / }).first().click({ timeout: 15000 });
  await page.getByRole("option").first().waitFor({ timeout: 15000 });
  if (!await clickExact(page.getByRole("option"), email, 8000)) {
    const all = (await page.getByRole("option").allInnerTexts()).map(firstLine);
    await page.keyboard.press("Escape");
    throw new Error(`no connection named exactly "${email}"; options: ${all.join(", ")}`);
  }
  let now = "";
  for (let k = 0; k < 20 && now !== email; k++) { // the chip shows the name a moment after the click
    await wait(page, 500);
    now = (((await body(page)).match(/Account\*?\n+([^\n]+)/) || [])[1] || "").trim();
  }
  if (now !== email) throw new Error(`account shows "${now}" after choosing ${email}`);
  return `account ${email}`;
}

async function cont(page) {
  await page.getByRole("button", { name: /^Continue$/ }).last().click({ timeout: 10000 });
  await wait(page, 3000);
  return `now on ${tab(page) || "?"}`;
}

const fieldButton = (page, field) => page.getByRole("button", { name: new RegExp(`^${esc(field)}(, required)?, `) }).first();

async function choose(page, field, value) {
  if (!field || !value) throw new Error('usage: choose "<Field>" "<value>"');
  const btn = fieldButton(page, field);
  await btn.waitFor({ timeout: 20000 });
  const shown = () => btn.getAttribute("aria-label").then((l) => String(l || "").replace(new RegExp(`^${esc(field)}(, required)?, `), "")).catch(() => "");
  if (await shown() === value) return `${field} = ${value} (already set)`; // Zapier fills a field that has one choice
  await btn.click();
  await wait(page, 1200);
  const search = page.locator('input[aria-label^="Search available"]:visible').first();
  if (await search.count()) await search.fill(value.slice(0, 40));
  else await page.keyboard.type(value.slice(0, 40), { delay: 25 });
  await wait(page, 1500);
  let picked = await clickExact(page.getByRole("option"), value, 15000);
  if (!picked && await search.count()) { await search.fill(""); picked = await clickExact(page.getByRole("option"), value, 10000); } // some lists don't search by name
  if (!picked) {
    const all = (await page.getByRole("option").allInnerTexts()).map(firstLine).slice(0, 15);
    await page.keyboard.press("Escape");
    throw new Error(`"${value}" is not an option for ${field}; options: ${all.join(", ") || "(none)"}`);
  }
  await wait(page, 2000);
  if (await page.getByRole("button", { name: /Select value for / }).count()) await page.keyboard.press("Escape"); // list fields stay open
  const label = (await fieldButton(page, field).getAttribute("aria-label").catch(() => "")) || "";
  return `${field} = ${label.replace(new RegExp(`^${esc(field)}(, required)?, `), "") || value}`;
}

// Dropdowns only list existing values; mapping data into one needs its Custom mode.
async function customMode(page, field) {
  const btn = fieldButton(page, field);
  await btn.waitFor({ timeout: 15000 });
  await btn.hover();
  await wait(page, 600);
  const at = await btn.boundingBox();
  const maps = page.getByRole("button", { name: "Select field map type" });
  let best = null, dist = Infinity;
  for (let i = 0; i < await maps.count(); i++) {
    const bb = await maps.nth(i).boundingBox().catch(() => null);
    if (bb && at && Math.abs(bb.y - at.y) < dist) { dist = Math.abs(bb.y - at.y); best = maps.nth(i); }
  }
  if (!best || dist > 80) throw new Error(`${field} has no Custom mode, so it can't take mapped data`);
  await best.click({ timeout: 5000 });
  await page.getByLabel("Select Custom field map type").first().click({ timeout: 5000 });
  await wait(page, 1200);
}

async function map(page, field, label) {
  if (!field || !label) throw new Error('usage: map "<Field>" "<data label>"');
  const box = () => page.getByRole("textbox", { name: new RegExp(`^${esc(field)}(, required)?$`) }).first();
  if (!await box().count()) {
    if (await fieldButton(page, field).count()) await customMode(page, field);
    if (!await box().count()) throw new Error(`no field named ${field}`);
  }
  await box().click({ timeout: 10000 });
  await page.keyboard.press("End");
  await page.keyboard.type("/");
  const search = page.locator('input[aria-label="Search"]:visible').first();
  await search.waitFor({ timeout: 10000 });
  await search.fill(label);
  await wait(page, 1500);
  const ok = await clickExact(page.getByRole("button").filter({ hasText: label }), label, 8000);
  if (!ok) { await page.keyboard.press("Escape"); throw new Error(`no data field "${label}" in the picker (test the earlier step first, and use its exact label)`); }
  await wait(page, 1200);
  await page.keyboard.press("Escape");
  const v = (await box().innerText()).replace(/\s+/g, " ").replace(/﻿/g, "").trim();
  if (!v.includes(`${label}:`)) throw new Error(`${field} shows "${v}" after mapping ${label}`);
  return `${field} = ${v}`;
}

async function fields(page) {
  const p = await panel(page);
  return clean(p.split(/\nContinue\n|\nTo continue|\nver\. /)[0]).slice(0, 1500);
}

const recordNames = (text) => [...String(text).matchAll(/([^\n]+ [A-Z])\n[^\n]*record pulled[^\n]*/g)].map((m) => m[1].trim());
// The selected sample's data, and a step test's Data out, sit at the end of the page text.
const recordData = (text) => clean((String(text).match(/\nver\. [^\n]+\n+[^\n]*Zapier\n+([\s\S]*?)(\nEdit\b|$)/) || [])[1] || "").slice(0, 2500);
const dataOut = (text) => clean((String(text).match(/\nData out\n([\s\S]*?)(\nEdit\n|\nRetest step|$)/) || [])[1] || "").slice(0, 2500);

async function test(page) {
  await toTestTab(page);
  const trig = page.getByRole("button", { name: /^Test trigger$/ });
  const step = page.getByRole("button", { name: /^(Test step|Retest step)$/ });
  if (await trig.count()) {
    await trig.first().click({ timeout: 10000 });
    await page.getByText(/We found|No records|couldn.t find|record pulled/i).first().waitFor({ timeout: 90000 });
    await wait(page, 2500);
  } else if (await step.count()) {
    const before = dataOut(await body(page));
    await step.first().click({ timeout: 10000 });
    await wait(page, 4000);
    for (let k = 0; k < 90; k++) {
      const b = await body(page);
      if (/(test|step) failed|error|couldn.t|unable to/i.test(await panel(page)) && !/Data out/.test(b)) break;
      if (/Data out/.test(b) && (dataOut(b) !== before || k > 15)) break;
      await wait(page, 1000);
    }
  }
  const b = await body(page), p = await panel(page);
  const names = recordNames(b);
  if (names.length) {
    let data = recordData(b);
    if (!data) { await page.getByText(names[0], { exact: true }).first().click({ timeout: 10000 }).catch(() => {}); await wait(page, 1500); data = recordData(await body(page)); }
    return { records: names, selected: names[0], data }; // the data labels are what `map` takes
  }
  if (/Data out/.test(b)) return { sent: ((p.match(/An? [^\n]+ was sent to [^\n]+/) || [])[0] || "").trim(), dataOut: dataOut(b) };
  return { panel: clean(p).slice(0, 800) };
}

async function findNew(page) {
  await toTestTab(page);
  await page.getByRole("button", { name: /Find new records/ }).click({ timeout: 10000 });
  await wait(page, 2500);
  for (let k = 0; k < 40 && /Finding records/.test(await panel(page)); k++) await wait(page, 1000);
  return { records: recordNames(await body(page)) };
}

async function record(page, letter) {
  if (!/^[A-Z]$/.test(String(letter))) throw new Error("usage: record <letter>, e.g. record B");
  await toTestTab(page);
  const name = recordNames(await body(page)).find((n) => n.endsWith(` ${letter}`));
  if (!name) throw new Error(`no sample record ${letter} (records: ${recordNames(await body(page)).join(", ") || "none; run test"})`);
  await page.getByText(name, { exact: true }).first().click({ timeout: 10000 });
  await wait(page, 2000);
  return { record: letter, data: recordData(await body(page)) };
}

async function useRecord(page) {
  await page.getByRole("button", { name: /^Continue with selected record$/ }).click({ timeout: 10000 });
  await wait(page, 3000);
  return "continued with the selected record";
}

async function retest(page, letter) {
  const last = await stepButtons(page).count();
  await open(page, 1);
  const trigger = stepId(page);
  const rec = await record(page, letter);
  await useRecord(page);
  if (last > 2 || stepId(page) === trigger) await open(page, last);
  const res = await test(page);
  return { record: rec.data, ...res };
}

const VERBS = {
  open: (p, a) => open(p, a[0]), app: (p, a) => app(p, a[0], a[1]), account: (p, a) => account(p, a[0]), continue: (p) => cont(p),
  choose: (p, a) => choose(p, a[0], a[1]), map: (p, a) => map(p, a[0], a[1]), fields: (p) => fields(p), test: (p) => test(p),
  "find-new": (p) => findNew(p), record: (p, a) => record(p, a[0]), "use-record": (p) => useRecord(p), retest: (p, a) => retest(p, a[0]),
};

module.exports = { VERBS, splitArgs, parsePlan, recordNames, recordData, dataOut, clean };

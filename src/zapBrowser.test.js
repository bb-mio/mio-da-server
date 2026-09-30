const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { checkCode, accountViolation, extractZapShots, stripZapShots, zapIdOf, startAllowed, SHOTS } = require("./zapBrowser");

test("browser code: plain page actions pass", () => {
  assert.equal(checkCode(`await page.getByRole("button", { name: "Continue" }).click();\nawait page.keyboard.type("hi");`), null);
  assert.equal(checkCode(`await page.goto("https://zapier.com/editor/381948361");`), null);
  assert.equal(checkCode(`await page.goto("https://docs.google.com/forms/d/abc/viewform");`), null);
  assert.equal(checkCode(`await page.getByText("request access").click();`), null);
});

test("browser code: publishing, scripting, network and other navigation are refused", () => {
  for (const code of [
    `await page.getByRole("button", { name: "Publish" }).click();`,
    `await page.getByText("Turn Zap on").click();`,
    `await page.evaluate(() => document.querySelector("button").click());`,
    `await page.$eval("button", (b) => b.click());`,
    `await page.route("**", (r) => r.continue());`,
    `await page.context().clearCookies();`,
    `const r = await fetch("https://zapier.com/api/v4/zaps");`,
    `require("fs").readFileSync("/etc/passwd");`,
    `await page.goto("https://zapier.com/app/settings/billing");`,
    `await page.goto("https://zapier.com/app/zaps");`,
    `const u = "https://x"; await page.goto(u);`,
  ]) assert.match(checkCode(code) || "", /^refused/, code);
});

test("a Membership.io step selected on a brandon.b@ account is a violation; the account list itself isn't", () => {
  assert.equal(accountViolation("Account\nbrandon.b@membership.io Used in 24 Zaps Change"), true);
  assert.equal(accountViolation("Searchie brandon.b@searchie.io Used in 5 Zaps Change"), true);
  assert.equal(accountViolation("team+scraper@membership.io Used in 1 Zap Change"), false);
  assert.equal(accountViolation("br.boualavong@gmail.com Used in 1 Zap Change"), true); // his personal Gmail (Google Forms)
  assert.equal(accountViolation("team@membership.io Used in 1 Zap Change"), false);
  assert.equal(accountViolation("brandon.b@searchie.io (Legacy) Used in 1 Zap Change"), true); // old Searchie Sheets login
  assert.equal(accountViolation("brandon.b@membership.io Personal - 24 Zaps - v1.6.7"), false); // an option in the picker, not selected
});

test("ZAP_SHOT lines: only files this tool wrote are uploaded; lines are stripped from the answer", () => {
  const ok = path.join(SHOTS, "01-trigger-test.png");
  const text = `Built it.\nZAP_SHOT: ${ok} | Trigger test result\nZAP_SHOT: /etc/secret.png | nope\nZAP_SHOT: ${SHOTS}/../state.png | nope\nDone.`;
  assert.deepEqual(extractZapShots(text), [{ path: ok, caption: "Trigger test result" }]);
  assert.equal(stripZapShots(text), "Built it.\nDone.");
});

test("zap id from an editor URL", () => {
  assert.equal(zapIdOf("https://zapier.com/editor/381948361/draft/381948362/setup"), "381948361");
  assert.equal(zapIdOf("https://zapier.com/editor/sandbox/draft/1/setup"), null);
});

test("the browser only starts on write-enabled Zapier runs (its step tests write to Membership.io)", () => {
  assert.equal(startAllowed({ ZAPB_ALLOWED: "1" }), true);
  assert.equal(startAllowed({ ZAPB_ALLOWED: "" }), false);
  assert.equal(startAllowed({}), false);
});

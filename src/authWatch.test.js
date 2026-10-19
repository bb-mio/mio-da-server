const test = require("node:test");
const assert = require("node:assert");
const { classifyFileCred, classifyToken, parseMinted, messageFor } = require("./authWatch");

const DAY = 86400000;
const minted = Date.UTC(2026, 9, 19); // 2026-10-19

test("setup-token mode: a failed test call is CRITICAL, whatever the mint date says", () => {
  const r = classifyToken({ probe: { ok: false, detail: "401 OAuth access token has been revoked" }, mintedMs: minted, now: minted + DAY });
  assert.equal(r.level, "CRITICAL");
  assert.match(r.why, /failed a test call \(401 OAuth/);
});

test("setup-token mode: a working token with no mint date is OK (no countdown)", () => {
  assert.equal(classifyToken({ probe: { ok: true }, mintedMs: null, now: minted }).level, "OK");
});

test("setup-token mode: counts down to a 1-year life from the mint date", () => {
  const fresh = classifyToken({ probe: { ok: true }, mintedMs: minted, now: minted + 30 * DAY, warnDays: 3, lifeDays: 365 });
  assert.equal(fresh.level, "OK");
  assert.match(fresh.why, /good for 335 more days/);
  assert.equal(fresh.expMs, minted + 365 * DAY);

  const soon = classifyToken({ probe: { ok: true }, mintedMs: minted, now: minted + 363 * DAY, warnDays: 3, lifeDays: 365 });
  assert.equal(soon.level, "WARN");
  assert.match(soon.why, /expires in 2 days/);

  const past = classifyToken({ probe: { ok: true }, mintedMs: minted, now: minted + 370 * DAY, warnDays: 3, lifeDays: 365 });
  assert.equal(past.level, "WARN");
  assert.match(past.why, /past its expected 365-day life but still answering/);
});

test("the 2026-10-19 false alarm: an expiring file login is not looked at in setup-token mode", () => {
  // The file credential expiring tomorrow only matters in fallback mode...
  const file = classifyFileCred({ hasAccess: true, hasRefresh: true, refreshExp: Date.now() + 1.5 * DAY });
  assert.equal(file.level, "WARN");
  // ...while a working setup-token is healthy regardless.
  assert.equal(classifyToken({ probe: { ok: true }, mintedMs: Date.now() - DAY }).level, "OK");
});

test("fallback mode keeps the old file-credential checks", () => {
  assert.equal(classifyFileCred({ missing: true }).level, "CRITICAL");
  assert.equal(classifyFileCred({ hasAccess: false, hasRefresh: true }).level, "CRITICAL");
  assert.equal(classifyFileCred({ hasAccess: true, hasRefresh: true, refreshExp: Date.now() - 1 }).level, "CRITICAL");
  assert.equal(classifyFileCred({ hasAccess: true, hasRefresh: true, refreshExp: Date.now() + 20 * DAY }).level, "OK");
});

test("parseMinted takes YYYY-MM-DD only", () => {
  assert.equal(parseMinted("2026-10-19"), minted);
  assert.equal(parseMinted(" 2026-10-19 "), minted);
  assert.equal(parseMinted(""), null);
  assert.equal(parseMinted(undefined), null);
  assert.equal(parseMinted("Oct 19"), null);
});

test("the DM gives the Mac-side setup-token renewal, never /login over SSH", () => {
  const m = messageFor("WARN", "the DA's Claude token expires in 2 days", { expMs: minted });
  assert.match(m, /claude setup-token/);
  assert.match(m, /scripts\/renew-claude-login\.sh/);
  assert.match(m, /brandon\.b\* \(not team@\)/);
  assert.doesNotMatch(m, /\/login/);
  assert.doesNotMatch(m, /CLAUDE_CONFIG_DIR=/);
  assert.match(messageFor("CRITICAL", "x", { fallback: true }), /fallback file login/);
  assert.doesNotMatch(messageFor("OK", "the DA's Claude token passed a test call"), /setup-token/);
});

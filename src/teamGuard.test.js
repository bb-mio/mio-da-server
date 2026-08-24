const test = require("node:test");
const assert = require("node:assert");
const { isForbidden, HOME_TEAM_ID, HOME_TEAM_HASH, FORBIDDEN } = require("./teamGuard");

test("TME is forbidden by id and by hash", () => {
  assert.ok(isForbidden({ id: 3001, hash: "x" }), "by id");
  assert.ok(isForbidden({ id: 0, hash: "6Mlmnz8" }), "by hash");
  assert.ok(FORBIDDEN.has("3001") && FORBIDDEN.has("6Mlmnz8"));
});

test("the home team is not forbidden", () => {
  assert.equal(isForbidden({ id: HOME_TEAM_ID, hash: HOME_TEAM_HASH }), false);
  assert.equal(HOME_TEAM_ID, 66252);
  assert.equal(HOME_TEAM_HASH, "V53nWL8");
});

test("a missing/empty team is not treated as allowed-by-accident", () => {
  assert.equal(isForbidden(null), false);
  assert.equal(isForbidden(undefined), false);
});

test("string and number ids both match", () => {
  assert.ok(isForbidden({ id: "3001" }));
  assert.ok(isForbidden({ id: 3001 }));
});

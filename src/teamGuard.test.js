const test = require("node:test");
const assert = require("node:assert");
const { isForbidden, HOME_TEAM_ID, HOME_TEAM_HASH, FORBIDDEN } = require("./teamGuard");

test("dev guard: passes only when the fkw token answers /me; fails closed otherwise", async () => {
  const { devReady } = require("./teamGuard");
  const seen = [];
  const ok = async (url, init) => (seen.push([url, init.headers.Authorization]), { ok: true, status: 200, json: async () => ({ id: 4007, current_team_id: 4059 }) });
  const logs = [];
  assert.equal(await devReady("dev-token", (m) => logs.push(m), ok), true);
  assert.match(seen[0][0], /^https:\/\/fkw1d1yjj47n6gp\.membership\.io\/api\/v2\/me$/);
  assert.equal(seen[0][1], "Bearer dev-token");
  assert.match(logs[0], /fkw token OK \(user 4007, team 4059\)/);
  assert.equal(await devReady("dev-token", () => {}, async () => ({ ok: false, status: 401 })), false);
  assert.equal(await devReady("dev-token", () => {}, async () => { throw new Error("ECONNRESET"); }), false);
  assert.equal(await devReady("", () => {}, ok), false);
});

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

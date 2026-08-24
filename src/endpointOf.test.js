const test = require("node:test");
const assert = require("node:assert");
require("./env.js");
const { endpointOf } = require("./mioVaRunner.js");

test("reads the api() helper form", () => {
  assert.equal(endpointOf("api GET /api/internal/v2/hubs/KrplbarR18/pages"), "GET /hubs/KrplbarR18/pages");
});

test("reads an explicit curl method and strips the version prefix", () => {
  assert.equal(endpointOf('curl -s -X PUT "https://app.membership.io/api/v2/hubs/KrplbarR18" -d \'{}\''), "PUT /hubs/KrplbarR18");
});

test("infers POST from a body flag when -X is absent", () => {
  assert.match(endpointOf('curl -sg "https://app.membership.io/api/v2/files" -d @body.json'), /^POST /);
});

test("names the environment for dev and hub-session calls", () => {
  assert.match(endpointOf('curl "https://fkw1d1yjj47n6gp.membership.io/api/v2/hubs"'), /^GET dev /);
  assert.match(endpointOf('curl "https://hub-4yw4l182x7.membership.io/api/hub/X/me"'), /^GET hub /);
});

test("app.membership.io gets no environment tag", () => {
  assert.equal(endpointOf('curl "https://app.membership.io/api/v2/hubs"'), "GET /hubs");
});

test("masks credential-shaped query values but keeps the email filter", () => {
  assert.match(endpointOf('curl "https://app.membership.io/x?token=SECRET"'), /token=\*\*\*/);
  assert.ok(!endpointOf('curl "https://app.membership.io/x?token=SECRET"').includes("SECRET"));
  assert.match(endpointOf('curl "https://app.membership.io/api/audience?filter[email]=a@x.com"'), /filter\[email\]=a@x\.com/);
});

test("never leaks an Authorization header or request body", () => {
  const out = endpointOf('curl "https://app.membership.io/api/v2/hubs" -H "Authorization: Bearer eyJhbGciOi" -d \'{"password":"hunter2"}\'');
  assert.ok(!out.includes("eyJhbGciOi"), "no bearer");
  assert.ok(!out.includes("hunter2"), "no body");
});

test("returns empty for a command with no call in it", () => {
  assert.equal(endpointOf("echo hello"), "");
  assert.equal(endpointOf(""), "");
});

test("caps very long paths", () => {
  const out = endpointOf('curl "https://app.membership.io/api/v2/' + "x".repeat(300) + '"');
  assert.ok(out.length <= 90, "got " + out.length);
});

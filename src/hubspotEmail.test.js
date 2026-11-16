const test = require("node:test");
const assert = require("node:assert");
const { createHubspotEmail } = require("./hubspotEmail");

// A fake HubSpot with two brands: 0 (North Results) and 614947 (membership.io).
function fakeHubspot({ out = {}, v4WriteStatus = 200, v3WriteStatus = 200 } = {}) {
  const calls = [];
  const defs = [
    { id: 1, businessUnitId: 0, name: "Stu McLaren updates", isActive: true },
    { id: 2, businessUnitId: 614947, name: "Membership.io General", isActive: true },
    { id: 3, businessUnitId: 614947, name: "Newsletter", isActive: true },
    { id: 4, businessUnitId: 614947, name: "WisdomAi Waitlist", isActive: false },
  ];
  const fail = (status) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: {} } });
  const http = {
    async get(url) {
      calls.push(["GET", url]);
      if (url.endsWith("/communication-preferences/v3/definitions")) return { data: { subscriptionDefinitions: defs } };
      let m = url.match(/\/v4\/statuses\/[^/]+\/unsubscribe-all\?channel=EMAIL&businessUnitId=(\d+)/);
      if (m) return { data: { results: out[m[1]] ? [{ businessUnitId: +m[1], wideStatusType: "BUSINESS_UNIT_WIDE", status: "UNSUBSCRIBED" }] : [] } };
      if (url.includes("/email/public/v1/subscriptions/")) return { data: { email: "k@x.com", markedAsSpam: false, bounced: false } };
      throw new Error(`unexpected GET ${url}`);
    },
    async post(url, body) {
      calls.push(["POST", url, body]);
      let m = url.match(/\/v4\/statuses\/[^/]+\/unsubscribe-all\?channel=EMAIL&businessUnitId=(\d+)/);
      if (m) { if (v4WriteStatus !== 200) throw fail(v4WriteStatus); out[m[1]] = true; return { data: {} }; }
      if (url.endsWith("/communication-preferences/v3/unsubscribe")) { if (v3WriteStatus !== 200) throw fail(v3WriteStatus); calls.v3 = (calls.v3 || []).concat(body.subscriptionId); return { data: {} }; }
      throw new Error(`unexpected POST ${url}`);
    },
    async put(url, body) { calls.push(["PUT", url, body]); out["0"] = true; return { data: {} }; },
  };
  return { http, calls, out };
}

test("unsubscribes from every brand, not just the default one (Kate, 2026-11-13)", async () => {
  const f = fakeHubspot({ out: { 0: true } }); // the old button only ever set brand 0
  const he = createHubspotEmail({ token: "t", http: f.http });
  const r = await he.unsubscribeAll("k@x.com");
  assert.equal(r.changed, true);
  assert.deepStrictEqual(f.calls.filter((c) => c[0] === "POST").map((c) => c[1].match(/businessUnitId=(\d+)/)[1]), ["614947"]);
  assert.deepStrictEqual(r.status.brands.map((b) => [b.name, b.out]), [["North Results", true], ["membership.io", true]]);
  assert.equal(r.status.optedOutOfAll, true);
  assert.deepStrictEqual(r.newlyOut, ["membership.io"]);
});

test("already out of every brand: no writes", async () => {
  const f = fakeHubspot({ out: { 0: true, 614947: true } });
  const r = await createHubspotEmail({ token: "t", http: f.http }).unsubscribeAll("k@x.com");
  assert.equal(r.alreadyOut, true);
  assert.equal(f.calls.filter((c) => c[0] !== "GET").length, 0);
});

test("without the newer API's write access it falls back: the legacy opt-out for brand 0, each active type elsewhere", async () => {
  const f = fakeHubspot({ v4WriteStatus: 403 });
  const r = await createHubspotEmail({ token: "t", http: f.http }).unsubscribeAll("k@x.com");
  assert.ok(f.calls.some((c) => c[0] === "PUT" && /\/email\/public\/v1\/subscriptions\//.test(c[1])));
  assert.deepStrictEqual(f.calls.v3, ["2", "3"]); // membership.io's active types; the inactive one is skipped
  assert.equal(r.changed, true);
  assert.deepStrictEqual(r.fallback, ["North Results", "membership.io"]);
});

test("no write access to email preferences at all (2026-11-16): North Results the old way, membership.io reported, nothing thrown", async () => {
  const f = fakeHubspot({ v4WriteStatus: 403, v3WriteStatus: 403 });
  const r = await createHubspotEmail({ token: "t", http: f.http }).unsubscribeAll("k@x.com");
  assert.ok(f.calls.some((c) => c[0] === "PUT"));
  assert.deepStrictEqual(r.blocked, ["membership.io"]);
  assert.deepStrictEqual(r.status.brands.map((b) => [b.name, b.out]), [["North Results", true], ["membership.io", false]]);
});

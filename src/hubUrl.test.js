const test = require("node:test");
const assert = require("node:assert");
const { resolve, addressesOf, pageUrl } = require("./hubUrl");

// Diana Mascari's hub record, as owner-read hubs/{hub} returns it (2026-10-26).
const diana = { id: 62576, hash: "ZbRAOJapBM", title: "Composers Circle", domain: null, custom_subdomain: "composerscircle", custom_subdomain_url: "https://composerscircle.membership.io", subdomain_url: "https://hub-o9w2mkr3xy.membership.io" };

test("the address members use comes first: custom domain, then custom subdomain, then hub-xxxx", () => {
  assert.deepEqual(addressesOf(diana), ["https://composerscircle.membership.io", "https://hub-o9w2mkr3xy.membership.io"]);
  assert.deepEqual(addressesOf({ ...diana, domain: "learn.dianamascari.com" })[0], "https://learn.dianamascari.com");
  assert.deepEqual(addressesOf({ subdomain_url: "https://hub-abc.membership.io/" }), ["https://hub-abc.membership.io"]);
  assert.deepEqual(addressesOf({}), []);
});

test("a page is the address plus its path", () => {
  assert.equal(pageUrl("https://composerscircle.membership.io", "/register"), "https://composerscircle.membership.io/register");
  assert.equal(pageUrl("https://x.membership.io", "register"), "https://x.membership.io/register");
  assert.equal(pageUrl("https://x.membership.io", ""), "https://x.membership.io");
});

test("resolve reads the record once, then answers by id or hash from cache", async () => {
  let reads = 0;
  const read = async () => { reads++; return diana; };
  const r = await resolve("62576", { read });
  assert.equal(r.url, "https://composerscircle.membership.io");
  assert.deepEqual(r.hosts, ["composerscircle.membership.io", "hub-o9w2mkr3xy.membership.io"]);
  await resolve("ZbRAOJapBM", { read });
  assert.equal(reads, 1);
});

test("a record with no address is an error, not a guess", async () => {
  await assert.rejects(resolve("99999", { read: async () => ({ id: 99999, hash: "Nope1234" }) }), /no address/);
  await assert.rejects(resolve("", { read: async () => diana }), /no hub id/);
});

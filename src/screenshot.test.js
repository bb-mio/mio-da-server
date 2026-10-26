const test = require("node:test");
const assert = require("node:assert");
const { extractPreviewUrls, extractClickShots, extractHubShots, planShots, isHubUrl } = require("./screenshot");

test("a hub on its custom subdomain is a hub, our own sites are not", () => {
  assert.ok(isHubUrl("https://composerscircle.membership.io/register"));
  assert.ok(isHubUrl("https://hub-o9w2mkr3xy.membership.io/"));
  for (const u of ["https://app.membership.io/nova/resources/hubs/62576", "https://help.membership.io/edit-your-hub-menu-items", "https://www.membership.io", "https://example.com"]) assert.ok(!isHubUrl(u), u);
});

test("the DA's own request on Diana's custom subdomain is no longer dropped (2026-10-26)", () => {
  const answer = "Root cause …\nPLAIN SHOT: <https://composerscircle.membership.io/register|composerscircle.membership.io/register>\nSee https://help.membership.io/edit-your-hub-menu-items";
  assert.deepEqual(extractPreviewUrls(answer), ["https://composerscircle.membership.io/register"]);
  const click = "SHOT_CLICK: <https://composerscircle.membership.io/register|composerscircle.membership.io/register> >> Composers Circle Membership";
  assert.deepEqual(extractClickShots(click), [{ url: "https://composerscircle.membership.io/register", click: "Composers Circle Membership" }]);
  assert.deepEqual(extractPreviewUrls(click), [], "a click target isn't also a plain shot");
});

test("a custom domain is shot only when asked for explicitly; old hub-xxxx links still work", () => {
  assert.deepEqual(extractPreviewUrls("her site https://learn.dianamascari.com/register"), []);
  assert.deepEqual(extractPreviewUrls("PLAIN SHOT: https://learn.dianamascari.com/register."), ["https://learn.dianamascari.com/register"]);
  assert.deepEqual(extractPreviewUrls("https://hub-abc123.membership.io/page/x, then"), ["https://hub-abc123.membership.io/page/x"]);
});

test("requests by hub id are read with their path and click", () => {
  const t = "HUB_SHOT: hub=62576 path=/register\nSHOT_CLICK: hub=ZbRAOJapBM path=/register >> Join Now\nHUB_SHOT: hub=ZbRAOJapBM";
  assert.deepEqual(extractHubShots(t), [
    { hub: "62576", path: "/register", click: null },
    { hub: "ZbRAOJapBM", path: "", click: null },
    { hub: "ZbRAOJapBM", path: "/register", click: "Join Now" },
  ]);
});

test("planShots resolves hub ids to the live address and reports what it can't run", async () => {
  const resolveHub = async (h) => { if (h === "62576" || h === "ZbRAOJapBM") return { url: "https://composerscircle.membership.io" }; throw new Error("hub not found"); };
  const t = [
    "HUB_SHOT: hub=62576 path=/register",
    "SHOT_CLICK: hub=ZbRAOJapBM path=/register >> Join Now",
    "HUB_SHOT: hub=Missing99 path=/",
    "PLAIN SHOT: (her register page)",
  ].join("\n");
  const p = await planShots(t, { resolveHub });
  assert.deepEqual(p.previews, ["https://composerscircle.membership.io/register"]);
  assert.deepEqual(p.clicks, [{ url: "https://composerscircle.membership.io/register", click: "Join Now" }]);
  assert.equal(p.notes.length, 2);
  assert.match(p.notes[0], /Couldn't find the address of hub Missing99 \(\/\): hub not found/);
  assert.match(p.notes[1], /Couldn't run this capture \(no address it could use\): PLAIN SHOT: \(her register page\)/);
});

test("an answer with no capture requests plans nothing and notes nothing", async () => {
  const p = await planShots("Verdict: Yes. See https://help.membership.io/x", { resolveHub: async () => { throw new Error("not called"); } });
  assert.deepEqual(p, { previews: [], clicks: [], notes: [] });
});

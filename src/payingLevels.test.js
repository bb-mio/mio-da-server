const test = require("node:test");
const assert = require("node:assert");
const { levels, render, planName } = require("./payingLevels");

const hub = (id, title, team) => ({ id, f: { title, ...(team ? { team } : {}) } });
const sub = (plan, amount, extra = {}) => ({ kind: "one", customer: { id: "cus_1" }, subscription: { id: "S1", status: "active", plan: { name: plan, amount }, addons: [], nextBillingAt: 1794700000, count: 1, ...extra } });

test("plan names from Chargebee ids (catalog 2026-10-16)", () => {
  assert.equal(planName("scale-USD-Monthly"), "Scale");
  assert.equal(planName("bf-grow-2025-USD-Yearly"), "Grow");
  assert.equal(planName("start-notrl-USD-Monthly"), "Start");
  assert.equal(planName("basic-USD-Monthly"), "Legacy Basic");
  assert.equal(planName("may-2023-pro-USD-Yearly"), "Legacy Pro");
  assert.equal(planName("creator-USD-Monthly"), "Free (Creator)");
  assert.equal(planName("creator-plus-USD-Monthly"), "Creator");
  assert.equal(planName("enterprise-USD-Yearly"), "Enterprise");
  assert.equal(planName("summit-full-USD-Monthly"), "Summit Bundle (TME)");
  assert.equal(planName("scale-tme-plus-bundle-USD-Yearly"), "Scale TME Plus Bundle");
  assert.equal(planName("tme-grow-USD-Monthly"), "Grow (TME offer)");
});

test("a client on Basic who owns a hub: the hub's member prices are never their plan", () => {
  const a = {
    billing: { ...sub("basic-USD-Monthly", 39), subscription: { ...sub("basic-USD-Monthly", 39).subscription, addons: [{ name: "50-additional-hours-USD-Monthly" }] } },
    teamHubs: [{ team: { id: 14279, f: { name: "Dana" } }, hubs: [hub(31460, "Sara Gallagher Bloom online")] }],
    hubDetails: { 31460: { prices: [{ f: { "product.name": "The Imprint - Annual access", ComputedField: "CA$888 every year" } }] } },
    memberships: [{ hubs: [hub(30051, "Membership.io Community", { label: "Membership.io Team", id: 65314 })] }],
  };
  const r = render(a);
  assert.match(r, /^• AS A CLIENT, what they pay membership\.io: Legacy Basic, monthly \(\$39\) \+ add-ons 50-additional-hours-USD-Monthly · active · next billing 2026-11-\d\d \(Chargebee basic-USD-Monthly\)$/m);
  assert.match(r, /Their own teams and hubs: team 14279 "Dana" \(hubs: "Sara Gallagher Bloom online"\)/);
  assert.match(r, /AS AN AUDIENCE MEMBER of our clients' hubs \(they pay that client, not membership\.io\): none$/m);
  assert.match(r, /IN OUR OWN HUBS \(TME \/ Membership\.io\): "Membership\.io Community" \(Membership\.io Team\)/);
  assert.doesNotMatch(r, /CA\$888|HIGH-TIER/);
});

test("an audience member only: pays a client, not us", () => {
  const r = render({ billing: { kind: "notfound" }, teamHubs: [], memberships: [{ hubs: [hub(29838, "Fabuleuses Formations", { label: "Gantenbein Nicolas", id: 50366 })] }] });
  assert.match(r, /AS A CLIENT, what they pay membership\.io: no Chargebee customer with this email: not a paying membership\.io client under it\./);
  assert.match(r, /none \(no owner account with this email\)/);
  assert.match(r, /AS AN AUDIENCE MEMBER .*: "Fabuleuses Formations" \(client team "Gantenbein Nicolas" 50366\)/);
});

test("high tier: Enterprise or TME plans, Connect Mastermind and TME hub members", () => {
  assert.match(render({ billing: sub("enterprise-USD-Yearly", 12000), teamHubs: [], memberships: [] }), /^⭐ HIGH-TIER CUSTOMER: Enterprise plan in Chargebee\./);
  const mm = levels({ billing: sub("summit-full-USD-Monthly", 297), teamHubs: [], memberships: [{ hubs: [hub(26466, "Connect Mastermind", { label: "TME Team", id: 3001 }), hub(32452, "The Membership Experience™", { label: "TME Team", id: 3001 })] }] });
  assert.deepEqual(mm.highTier, ["Summit Bundle (TME) plan in Chargebee", "Connect Mastermind hub member", "TME member (The Membership Experience hub)"]);
  assert.equal(mm.audience.length, 0, "TME hubs are ours, not a client's");
  assert.equal(levels({ billing: sub("scale-USD-Monthly", 219), teamHubs: [], memberships: [] }).highTier.length, 0);
});

test("several Chargebee customers, none, or Chargebee down are said plainly", () => {
  assert.match(render({ billing: { kind: "many", customers: [{ id: "a" }, { id: "b" }] }, teamHubs: [], memberships: [] }), /2 Chargebee customers share this email \(a, b\); check which is current/);
  assert.match(render({ billing: { kind: "one", customer: { id: "c9" }, subscription: null }, teamHubs: [], memberships: [] }), /Chargebee customer c9 with no subscription: not currently paying membership\.io/);
  assert.match(render({ billing: { kind: "error", error: "timeout" }, teamHubs: [], memberships: [] }), /what they pay membership\.io: unknown \(timeout\)/);
});

test("an owner who is also a member of their own hubs isn't an audience member of a client", () => {
  const v = levels({ billing: sub("scale-USD-Monthly", 219), teamHubs: [{ team: { id: 78049, f: {} }, hubs: [hub(61646, "Heart Language Journey")] }],
    memberships: [{ hubs: [hub(61646, "Heart Language Journey")] }, { hubs: [hub(44569, "Ideas For 2026 - Recordings", { label: "Sylvia", id: 2973 })] }] });
  assert.deepEqual(v.audience.map((x) => x.hub), ["Ideas For 2026 - Recordings"]);
});

test("TME's other hubs (summits, workshops) are ours but not high-tier; Mastermind also comes from the HubSpot tag", () => {
  const summit = levels({ billing: sub("scale-USD-Monthly", 219), teamHubs: [], memberships: [{ hubs: [hub(45987, "The Audience To Income Summit", { label: "TME Team", id: 3001 }), hub(35648, "The Membership Workshop", { label: "TME Team", id: 3001 })] }] });
  assert.deepEqual(summit.highTier, []);
  assert.equal(summit.ours.length, 2);
  const tagged = levels({ billing: { kind: "notfound" }, teamHubs: [], memberships: [], crm: { found: true, id: "9", mastermind: ["Purchase", "Annual"] } });
  assert.deepEqual(tagged.highTier, ["Mastermind purchase in HubSpot (TME Mastermind: Purchase, Annual)"]);
  const lapsed = render({ billing: { kind: "notfound" }, teamHubs: [], memberships: [], crm: { found: true, id: "9", mastermind: ["Purchase", "Cancelled"] } });
  assert.match(lapsed, /^⭐ HIGH-TIER CUSTOMER: Mastermind purchase in HubSpot \(TME Mastermind: Purchase, Cancelled\)/, "Cancelled stays visible");
  assert.deepEqual(levels({ billing: { kind: "notfound" }, teamHubs: [], memberships: [], crm: { found: true, id: "9", mastermind: ["Cancelled"] } }).highTier, []);
});

test("a team member on a client's team (Nova role Member): not their own team, and not an audience member", () => {
  const r = render({
    billing: { kind: "notfound" },
    teamHubs: [
      { team: { id: 66251, f: { name: "Matthias Barker", role: "Member", "owner->email": "m@matthiasjbarker.com" } }, hubs: [hub(44801, "Matthias Barker Programs")] },
      { team: { id: 29, f: { name: "Shana", role: "Owner" } }, hubs: [] },
    ],
    memberships: [{ hubs: [hub(44801, "Matthias Barker Programs", { label: "Matthias Barker", id: 66251 })] }],
  });
  assert.match(r, /Their own teams and hubs: team 29 "Shana" \(no hubs\)$/m);
  assert.match(r, /AS A TEAM MEMBER on a client's membership\.io team, not their own \(a platform user with a seat on that client's account, not a hub audience member; the client pays membership\.io\): team 66251 "Matthias Barker", team role Member, owner m@matthiasjbarker\.com \(hubs: "Matthias Barker Programs"\)/);
  assert.match(r, /AS AN AUDIENCE MEMBER of our clients' hubs \(they pay that client, not membership\.io\): none$/m);
});

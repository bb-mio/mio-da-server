const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const am = require("./v3AdminMap");

const AREAS = `
import { env } from '@/lib/env'
export const platformAreas: readonly PlatformArea[] = [
  { id: 'dashboard', label: 'Dashboard', icon: 'apps', path: '/', placement: 'top', enabled: true },
  // Transitional: moves under Account › Developer tools (https://x.y/z)
  {
    id: 'apiKeys',
    label: 'API keys',
    path: '/api-keys',
    enabled: true,
  },
  { id: 'account', label: 'Account', path: '/account', placement: 'bottom', enabled: true },
]
export const hubAreas: readonly HubArea[] = [
  { id: 'home', label: 'Home', icon: 'home', segment: '', navId: '', group: 'Hub', enabled: true },
  { id: 'payments', label: 'Payments', icon: 'credit-card-single', segment: 'payments', navId: 'payments', group: 'Business', enabled: true },
  { id: 'settings', label: 'Settings', icon: 'gear', segment: 'settings', navId: 'settings/general', group: 'Setup', enabled: true },
]
export const areaSubFlags: Readonly<Record<AreaSubFlagId, boolean>> = {
  // Held OFF in production (MIO-4940)
  settingsV2: false,
}
export const platformSubFlags = { accountV2: true, libraryV2: true } as const
const HOLD_SEQUENCE_DELIVERY_IN_PRODUCTION = true
`;
const ACCOUNT = `
const TEAM_SECTION: AccountSection = {
  id: 'team',
  label: 'Team',
  to: '/account/team',
  sub: 'People who run the account. Not hub members.',
}
export const ACCOUNT_SECTIONS: readonly AccountSection[] = [
  TEAM_SECTION,
  { id: 'payments', label: 'Payment accounts', icon: 'money', to: '/account/payments', title: 'Payment accounts', sub: 'The Stripe account every hub pays into' },
  { id: 'integrations', label: 'Integrations', icon: 'plug', to: '/account/integrations', title: 'Integrations', sub: 'Accounts this team connects to bring media in' },
]
`;
const HUBNAV = `
const SETTINGS_PAGES = [
  { id: 'settings/basics', label: 'Basics' },
  { id: 'settings/domain', label: 'Domain' },
] as const
`;

test("parseAreas reads areas, sub-flags and the sequence hold, ignoring comments", () => {
  const a = am.parseAreas(AREAS);
  assert.deepStrictEqual(a.platform.map((x) => [x.label, x.path, x.enabled]), [["Dashboard", "/", true], ["API keys", "/api-keys", true], ["Account", "/account", true]]);
  assert.deepStrictEqual(a.hub.map((x) => [x.label, x.segment, x.group]), [["Home", "", "Hub"], ["Payments", "payments", "Business"], ["Settings", "settings", "Setup"]]);
  assert.deepStrictEqual(a.subFlags, { settingsV2: false });
  assert.deepStrictEqual(a.platformSubFlags, { accountV2: true, libraryV2: true });
  assert.equal(a.sequenceDeliveryHeld, true);
});

test("parseAccount resolves the TEAM_SECTION reference", () => {
  assert.deepStrictEqual(am.parseAccount(ACCOUNT).map((s) => [s.label, s.to]), [["Team", "/account/team"], ["Payment accounts", "/account/payments"], ["Integrations", "/account/integrations"]]);
});

test("render marks Settings V2 sections as OFF in prod and lists the click paths", () => {
  const md = am.renderAdminMap({ areas: am.parseAreas(AREAS), account: am.parseAccount(ACCOUNT), settingsPages: am.parseSettingsPages(HUBNAV), sha: "f1fabe5ba", generatedAt: "2026-10-23T03:30:00Z" });
  assert.match(md, /@ f1fabe5ba/);
  assert.match(md, /\| Account → Integrations \| `\/account\/integrations` \|/);
  assert.match(md, /\| Business \| Payments \| `\/hubs\/\{hubId\}\/payments` \| ✅ live \|/);
  assert.match(md, /new Settings page \(settingsV2\) is OFF in prod[\s\S]*\*\*Domain\*\*/);
  assert.match(md, /Sequence delivery is held in prod/);
});

test("buildAdminMap reads the Production deployment's commit and writes the file", async () => {
  const calls = [];
  const gh = async (p, o = {}) => {
    calls.push(p);
    if (p.includes("/deployments")) return [{ sha: "f1fabe5baf17219e" }];
    if (p.includes("areas.ts")) return AREAS;
    if (p.includes("account-sections.ts")) return ACCOUNT;
    if (p.includes("hub-nav-config.ts")) return HUBNAV;
    throw new Error("unexpected " + p);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3am-"));
  try {
    const out = path.join(dir, "admin-map.md");
    const r = await am.buildAdminMap({ gh, outFile: out });
    assert.deepStrictEqual(r, { sha: "f1fabe5ba", platform: 3, hub: 3 });
    assert.ok(calls.every((c) => !c.includes("contents/") || c.endsWith("?ref=f1fabe5baf17219e")));
    assert.match(fs.readFileSync(out, "utf8"), /# V3 admin map \(PROD\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const CLONE = "/private/tmp/claude-502/-Users-brandon-Documents-Projects/9350b740-8439-4300-871b-93ca1c848440/scratchpad/v3/mio-platform";
test("parses the REAL mio-platform files when the clone exists", (t) => {
  if (!fs.existsSync(path.join(CLONE, "src/app/areas.ts"))) return t.skip("clone missing");
  const rd = (p) => fs.readFileSync(path.join(CLONE, p), "utf8");
  const a = am.parseAreas(rd("src/app/areas.ts"));
  const pl = a.platform.map((x) => x.label);
  for (const l of ["Dashboard", "Library", "Contacts", "API keys", "Notifications", "Account"]) assert.ok(pl.includes(l), l);
  assert.equal(a.hub.length, 12);
  const hl = a.hub.map((x) => x.label);
  assert.ok(hl.includes("Preview") && hl.includes("Settings"));
  assert.deepStrictEqual(am.parseAccount(rd("src/features/account/account-sections.ts")).map((s) => s.label), ["Team", "Profile & security", "Payment accounts", "Integrations", "Developer tools", "Billing"]);
  assert.equal(a.subFlags.settingsV2, false);
  const sp = am.parseSettingsPages(rd("src/features/hubs/hub-nav-config.ts"));
  assert.equal(sp.length, 7);
  assert.ok(sp.some((p) => p.label === "Domain"));
});

test("makeGh retries a 503 then succeeds", async () => {
  let n = 0;
  const fetchImpl = async () => (++n === 1 ? { ok: false, status: 503 } : { ok: true, status: 200, json: async () => ({ ok: 1 }) });
  const gh = am.makeGh({ token: "x", fetchImpl, sleep: async () => {} });
  assert.deepStrictEqual(await gh("/a"), { ok: 1 });
  assert.equal(n, 2);
});

test("makeGh fails fast on a 404 with .status", async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return { ok: false, status: 404 }; };
  const gh = am.makeGh({ token: "x", fetchImpl, sleep: async () => {} });
  await assert.rejects(gh("/a"), (e) => e.status === 404);
  assert.equal(n, 1);
});

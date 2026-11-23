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
  // accountV2 is on in this fixture: the rail hides API keys (areas.ts isOn), it lives in Developer tools
  assert.match(md, /\| API keys \| `\/api-keys` \| ↪ not in the rail: it's Account → Developer tools \|/);
  const off = am.parseAreas(AREAS); off.platformSubFlags.accountV2 = false;
  assert.match(am.renderAdminMap({ areas: off, account: [], settingsPages: am.parseSettingsPages(HUBNAV), sha: "x", generatedAt: "t" }), /\| API keys \| `\/api-keys` \| ✅ live \|/);
});

test("buildAdminMap reads the Production deployment's commit and writes the file", async () => {
  const calls = [];
  const gh = async (p, o = {}) => {
    calls.push(p);
    if (p.includes("/statuses")) return [{ state: "success" }];
    if (p.includes("/deployments")) return [{ id: 7, sha: "f1fabe5baf17219e" }];
    if (p.includes("areas.ts")) return AREAS;
    if (p.includes("account-sections.ts")) return ACCOUNT;
    if (p.includes("hub-nav-config.ts")) return HUBNAV;
    if (p.includes("messages/en.json")) throw Object.assign(new Error("GitHub 404"), { status: 404 }); // a commit before the i18n catalog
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
  assert.ok(a.platform.length >= 6);
  assert.ok(a.hub.length >= 12);
  const hl = a.hub.map((x) => x.label);
  assert.ok(hl.includes("Preview") && hl.includes("Settings"));
  const al = am.parseAccount(rd("src/features/account/account-sections.ts")).map((s) => s.label);
  for (const l of ["Team", "Profile & security", "Payment accounts", "Integrations", "Developer tools", "Billing"]) assert.ok(al.includes(l), l);
  assert.equal(a.subFlags.settingsV2, false);
  assert.ok(am.parseSettingsPages(rd("src/features/hubs/hub-nav-config.ts")).some((p) => p.label === "Domain"));
});

test("scanner keeps // and } inside strings, accepts all quote styles", () => {
  const src = AREAS.replace("label: 'Dashboard'", "label: 'A//B}x'").replace("label: 'API keys'", "label: \"Don't\"").replace("label: 'Account'", "label: `Acc`");
  const a = am.parseAreas(src);
  assert.deepStrictEqual(a.platform.map((x) => x.label), ["A//B}x", "Don't", "Acc"]);
  const acc = ACCOUNT.replace("sub: 'People who run the account. Not hub members.'", "sub: 'see https://x.y/z'");
  assert.equal(am.parseAccount(acc)[0].sub, "see https://x.y/z");
  assert.equal(am.parseAccount(ACCOUNT.replace("'Team'", "'T\\'s'"))[0].label, "T's");
});

// 2026-11-11: mio-platform added { id: 'ask', label: 'Ask', icon: 'chat-prompt', placement: 'bottom',
// enabled: false } with no path: it isn't a page. Every V3 knowledge refresh failed on it ("platform
// area is missing string field "path""), so the DA kept an old pack. A rail item without a page parses.
test("a rail item with no path parses and renders as having no page of its own", () => {
  const src = AREAS.replace("  { id: 'account',", "  { id: 'ask', label: 'Ask', icon: 'chat-prompt', placement: 'bottom', enabled: false },\n  { id: 'account',");
  const a = am.parseAreas(src);
  assert.deepStrictEqual(a.platform.find((x) => x.id === "ask"), { id: "ask", label: "Ask", path: null, enabled: false });
  const md = am.renderAdminMap({ areas: a, account: [], settingsPages: am.parseSettingsPages(HUBNAV), sha: "x", generatedAt: "t" });
  assert.match(md, /\| Ask \| no page of its own \| ⛔ off in prod \|/);
});

// 2026-11-11 (mio-platform MIO-6394): the literal list moved to ALL_ACCOUNT_SECTIONS and
// ACCOUNT_SECTIONS = accountSectionsFor(env.VITE_TEXT_AGENT_URL), which drops "Text the agent" when
// that value isn't set. The refresh failed on it ("ACCOUNT_SECTIONS" has no [).
const ACCOUNT_GATED = `
const TEAM_SECTION: AccountSection = { id: 'team', label: 'Team', icon: 'user-multiple', to: '/account/team', title: 'Team', sub: 'People who run the account. Not hub members.' }
const ALL_ACCOUNT_SECTIONS: readonly AccountSection[] = [
  TEAM_SECTION,
  { id: 'text-agent', label: 'Text the agent', icon: 'chat', to: '/account/text-agent', title: 'Text the agent', sub: 'Chat with the agent from your phone by text message' },
  { id: 'billing', label: 'Billing', icon: 'credit-card-single', to: '/account/billing', title: 'Billing', sub: 'Your Membership.io plan.' },
]
export function accountSectionsFor(textAgentUrl: string | undefined): readonly AccountSection[] {
  return textAgentUrl
    ? ALL_ACCOUNT_SECTIONS
    : ALL_ACCOUNT_SECTIONS.filter((section) => section.id !== 'text-agent')
}
export const ACCOUNT_SECTIONS: readonly AccountSection[] = accountSectionsFor(
  env.VITE_TEXT_AGENT_URL
)
`;
test("account sections behind an env value: every section is listed, the gated one says so", () => {
  const acc = am.parseAccount(ACCOUNT_GATED);
  assert.deepStrictEqual(acc.map((x) => [x.label, x.to, x.onlyIf || null]), [["Team", "/account/team", null], ["Text the agent", "/account/text-agent", "VITE_TEXT_AGENT_URL"], ["Billing", "/account/billing", null]]);
  const md = am.renderAdminMap({ areas: am.parseAreas(AREAS), account: acc, settingsPages: am.parseSettingsPages(HUBNAV), sha: "x", generatedAt: "t" });
  assert.match(md, /\| Account → Text the agent \| `\/account\/text-agent` \| Chat with the agent from your phone by text message \(shown only when the deployment sets VITE_TEXT_AGENT_URL\) \|/);
  assert.match(md, /\| Account → Billing \| `\/account\/billing` \| Your Membership\.io plan\. \|/);
  assert.throws(() => am.parseAccount(ACCOUNT_GATED.replace(".filter((section) => section.id !== 'text-agent')", "")), /accountSectionsFor.*filter/);
});

test("parsers throw loudly on missing or odd fields", () => {
  assert.throws(() => am.parseAreas(AREAS.replace("enabled: true }", "enabled: SOME_CONST }")), /areas\.ts.*enabled/);
  assert.throws(() => am.parseAreas(AREAS.replace("label: 'API keys',", "")), /areas\.ts.*"label"/);
  assert.throws(() => am.parseAreas(AREAS.replace("group: 'Hub', ", "")), /"group"/);
  assert.throws(() => am.parseAreas(AREAS.replace("settingsV2: false", "")), /settingsV2/);
  assert.throws(() => am.parseAreas(AREAS.replace("libraryV2: true", "")), /libraryV2/);
  assert.throws(() => am.parseAreas(AREAS.replace("const HOLD_SEQUENCE_DELIVERY_IN_PRODUCTION = true", "")), /HOLD_SEQUENCE/);
  assert.equal(am.parseAreas(AREAS.replace("= true\n", "= true as boolean\n")).sequenceDeliveryHeld, true);
  assert.throws(() => am.parseAccount(ACCOUNT.replace("to: '/account/team',", "")), /account-sections\.ts.*"to"/);
  assert.throws(() => am.parseAccount(ACCOUNT.replace("  TEAM_SECTION,", "  ...SPREAD,")), /cannot resolve/);
  assert.throws(() => am.parseAccount(ACCOUNT.replace("  TEAM_SECTION,", "  make(),")), /cannot resolve/);
  assert.throws(() => am.parseAccount("export const ACCOUNT_SECTIONS = []"), /no account sections/);
  assert.throws(() => am.parseSettingsPages(HUBNAV.replace("label: 'Basics'", "")), /hub-nav-config\.ts.*"label"/);
  assert.throws(() => am.parseSettingsPages("const SETTINGS_PAGES = []"), /no settings pages/);
});

test("constant references match on word boundaries", () => {
  const src = ACCOUNT.replace("const TEAM_SECTION:", "const TEAM_SECTION_2: AccountSection = { id: 'x', label: 'Wrong', to: '/x' }\nconst TEAM_SECTION:");
  assert.equal(am.parseAccount(src)[0].label, "Team");
});

test("prodSha skips a failed newest deployment and returns the next successful one", async () => {
  const gh = async (p) => {
    if (p.includes("/deployments/1/statuses")) return [{ state: "failure" }];
    if (p.includes("/deployments/2/statuses")) return [{ state: "success" }];
    if (p.includes("/deployments?")) return [{ id: 1, sha: "bad" }, { id: 2, sha: "good" }];
    throw new Error("unexpected " + p);
  };
  assert.equal(await am.prodSha(gh), "good");
  const none = async (p) => (p.includes("/statuses") ? [{ state: "failure" }] : [{ id: 1, sha: "a" }]);
  await assert.rejects(am.prodSha(none), /no successful/);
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

// mio-platform a554e36a6 (MIO-7873, 2026-11-20): the list is built inside accountSectionsFor() and every
// label is t('key') from src/lib/i18n/messages/en.json. The refresh failed on 2026-11-23 with
// "ALL_ACCOUNT_SECTIONS" not found.
const ACCOUNT_I18N = `import type { PlatformIconName } from '@/components/ui/icon'
import { env } from '@/lib/env'
import { defaultT, type TFunction } from '@/lib/i18n'

export type AccountSectionId =
  | 'team'
  | 'profile'
  | 'payments'
  | 'text-agent'
  | 'developer'
  | 'billing'

export type AccountSectionPath =
  | '/account/team'
  | '/account/profile'
  | '/account/payments'
  | '/account/text-agent'
  | '/account/developer'
  | '/account/billing'

export interface AccountSection {
  id: AccountSectionId
  label: string
  icon: PlatformIconName
  to: AccountSectionPath
  title: string
  sub: string
}

export function accountAreaSub(t: TFunction = defaultT): string {
  return t('account.sections.areaSub')
}

export function isTextAgentEnabled(): boolean {
  return !!env.VITE_TEXT_AGENT_URL
}

export function accountSectionsFor(
  textAgentUrl: string | undefined,
  t: TFunction = defaultT
): readonly AccountSection[] {
  const sections: readonly AccountSection[] = [
    {
      id: 'team',
      label: t('account.sections.team'),
      icon: 'user-multiple',
      to: '/account/team',
      title: t('account.sections.team'),
      sub: t('account.sections.teamSub'),
    },
    {
      id: 'profile',
      label: t('account.sections.profile'),
      icon: 'user-circle',
      to: '/account/profile',
      title: t('account.sections.profile'),
      sub: t('account.sections.profileSub'),
    },
    {
      id: 'payments',
      label: t('account.sections.payments'),
      icon: 'money',
      to: '/account/payments',
      title: t('account.sections.payments'),
      sub: t('account.sections.paymentsSub'),
    },
    {
      id: 'text-agent',
      label: t('account.textAgent.title'),
      icon: 'chat',
      to: '/account/text-agent',
      title: t('account.textAgent.title'),
      sub: t('account.sections.textAgentSub'),
    },
    {
      id: 'developer',
      label: t('account.sections.developer'),
      icon: 'code',
      to: '/account/developer',
      title: t('account.sections.developer'),
      sub: t('account.sections.developerSub'),
    },
    {
      id: 'billing',
      label: t('account.sections.billing'),
      icon: 'credit-card-single',
      to: '/account/billing',
      title: t('account.sections.billing'),
      sub: t('account.sections.billingSub'),
    },
  ]
  return textAgentUrl ? sections : sections.filter((section) => section.id !== 'text-agent')
}

export const ACCOUNT_SECTIONS: readonly AccountSection[] = accountSectionsFor(
  env.VITE_TEXT_AGENT_URL
)

export function accountSectionById(id: AccountSectionId, t: TFunction = defaultT): AccountSection {
  const sections = accountSectionsFor('enabled', t)
  const section = sections.find((candidate) => candidate.id === id)
  if (section) return section
  const fallback = sections[0]
  if (fallback) return fallback
  throw new Error('Account sections must include at least one section')
}
`;
const EN = {
  "account.sections.team": "Team", "account.sections.teamSub": "People who run the account. Not hub members.",
  "account.sections.profile": "Profile & security", "account.sections.profileSub": "Your own sign-in",
  "account.sections.payments": "Payment accounts", "account.sections.paymentsSub": "The Stripe account every hub pays into",
  "account.textAgent.title": "Text Mio", "account.sections.textAgentSub": "Chat with Mio from your phone by text message",
  "account.sections.developer": "Developer tools", "account.sections.developerSub": "API keys, webhook endpoints, external login, verified domains, OAuth clients",
  "account.sections.billing": "Billing", "account.sections.billingSub": "Your Membership.io plan. Hub revenue is under each hub’s Payments.",
};
test("account sections built inside accountSectionsFor() with t('key') labels (MIO-7873)", () => {
  const acc = am.parseAccount(ACCOUNT_I18N, EN);
  assert.deepStrictEqual(acc.map((x) => [x.label, x.to, x.onlyIf || null]), [
    ["Team", "/account/team", null], ["Profile & security", "/account/profile", null], ["Payment accounts", "/account/payments", null],
    ["Text Mio", "/account/text-agent", "VITE_TEXT_AGENT_URL"], ["Developer tools", "/account/developer", null], ["Billing", "/account/billing", null],
  ]);
  assert.equal(acc[0].sub, "People who run the account. Not hub members.");
  const md = am.renderAdminMap({ areas: am.parseAreas(AREAS), account: acc, settingsPages: am.parseSettingsPages(HUBNAV), sha: "x", generatedAt: "t" });
  assert.match(md, /\| Account → Text Mio \| `\/account\/text-agent` \| Chat with Mio from your phone by text message \(shown only when the deployment sets VITE_TEXT_AGENT_URL\) \|/);
  // the return type's [] and the t = defaultT parameter default aren't mistaken for the list
  assert.equal(acc.length, 6);
});

test("a t('key') label missing from en.json, or with no messages at all, fails loudly", () => {
  const { "account.sections.billing": _, ...noBilling } = EN;
  assert.throws(() => am.parseAccount(ACCOUNT_I18N, noBilling), /t\('account\.sections\.billing'\), which isn't in src\/lib\/i18n\/messages\/en\.json/);
  assert.throws(() => am.parseAccount(ACCOUNT_I18N), /t\('account\.sections\.team'\)/);
});

test("t('key') labels work in the rail and hub-nav files too", () => {
  const areas = am.parseAreas(AREAS.replace("label: 'API keys',", "label: t('nav.apiKeys'),"), { "nav.apiKeys": "API keys" });
  assert.ok(areas.platform.some((a) => a.label === "API keys"));
});

test("buildAdminMap reads en.json at the deployed commit and resolves t() labels", async () => {
  const gh = async (p) => {
    if (p.includes("/statuses")) return [{ state: "success" }];
    if (p.includes("/deployments")) return [{ id: 7, sha: "a554e36a611df451" }];
    if (p.includes("areas.ts")) return AREAS;
    if (p.includes("account-sections.ts")) return ACCOUNT_I18N;
    if (p.includes("hub-nav-config.ts")) return HUBNAV;
    if (p.includes("messages/en.json")) { assert.ok(p.endsWith("?ref=a554e36a611df451")); return JSON.stringify(EN); }
    throw new Error("unexpected " + p);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3am-"));
  try {
    const out = path.join(dir, "admin-map.md");
    await am.buildAdminMap({ gh, outFile: out });
    assert.match(fs.readFileSync(out, "utf8"), /\| Account → Payment accounts \| `\/account\/payments` \| The Stripe account every hub pays into \|/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// mio-platform bb4e77a2d (90f3a748b, #1091, 2026-11-22): settings pages carry a message key, not a label.
const HUBNAV_I18N = `import type { NavItem } from '@/app/shell/nav-item'
import { enabledHubAreas, hubAreaNavId, isAreaSubFlagEnabled } from '@/app/areas'
import { defaultT, type MessageKey, type TFunction } from '@/lib/i18n'

const SETTINGS_PAGES: readonly { id: string; labelKey: MessageKey }[] = [
  { id: 'settings/basics', labelKey: 'hubSettings.basics.title' },
  { id: 'settings/privacy', labelKey: 'hubSettings.nav.signUp' },
  { id: 'settings/domain', labelKey: 'hubSettings.domain.title' },
  { id: 'settings/email', labelKey: 'hubSettings.nav.email' },
  { id: 'settings/policies', labelKey: 'hubSettings.policies.title' },
  { id: 'settings/tracking', labelKey: 'hubSettings.nav.trackingFooter' },
  { id: 'settings/delete', labelKey: 'hubSettings.deleteHub.title' },
] as const
`;
const EN_NAV = {
  "hubSettings.basics.title": "Basics", "hubSettings.nav.signUp": "Sign-up", "hubSettings.domain.title": "Domain",
  "hubSettings.nav.email": "Email", "hubSettings.policies.title": "Policies", "hubSettings.nav.trackingFooter": "Tracking & footer",
  "hubSettings.deleteHub.title": "Delete hub",
};
test("settings pages with labelKey: 'key' read their English label from en.json (#1091)", () => {
  assert.deepStrictEqual(am.parseSettingsPages(HUBNAV_I18N, EN_NAV).map((p) => [p.id, p.label]), [
    ["settings/basics", "Basics"], ["settings/privacy", "Sign-up"], ["settings/domain", "Domain"], ["settings/email", "Email"],
    ["settings/policies", "Policies"], ["settings/tracking", "Tracking & footer"], ["settings/delete", "Delete hub"],
  ]);
});

test("a labelKey missing from en.json, or with no messages at all, fails loudly", () => {
  const { "hubSettings.nav.email": _, ...noEmail } = EN_NAV;
  assert.throws(() => am.parseSettingsPages(HUBNAV_I18N, noEmail), /labelKey 'hubSettings\.nav\.email', which isn't in src\/lib\/i18n\/messages\/en\.json/);
  assert.throws(() => am.parseSettingsPages(HUBNAV_I18N), /labelKey 'hubSettings\.basics\.title'/);
});

test("labelKey works in the rail and account files too", () => {
  const areas = am.parseAreas(AREAS.replace("label: 'API keys',", "labelKey: 'nav.apiKeys',"), { "nav.apiKeys": "API keys" });
  assert.ok(areas.platform.some((a) => a.label === "API keys"));
});

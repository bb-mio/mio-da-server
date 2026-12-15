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

// mio-platform f93520d58 (MIO-6952, 2026-11-23: "one Hub settings page, settings moved onto their
// pages") deleted SETTINGS_PAGES, and f939e7166 (#1117, 2026-11-24) left hub-nav-config.ts holding
// only the localized hub nav group labels. The refresh failed on 9697bf821 with
// 'src/features/hubs/hub-nav-config.ts: "SETTINGS_PAGES" not found'. This is the whole file at that
// commit; with settingsV2 now ON, Hub → Settings is one page.
const HUBNAV_ONE_PAGE = `import type { HubArea } from '@/app/areas'
import { enabledHubAreas, hubAreaNavId } from '@/app/areas'
import type { NavItem } from '@/app/shell/nav-item'
import type { MessageKey, TFunction } from '@/lib/i18n'

type HubNavGroup = NonNullable<HubArea['group']>

const HUB_GROUP_LABEL_KEYS: Record<HubNavGroup, MessageKey> = {
  Hub: 'shell.hubNav.group.hub',
  Business: 'shell.hubNav.group.business',
  Setup: 'shell.hubNav.group.setup',
}

export function getHubNavItems(t: TFunction): NavItem[] {
  let previousGroup: string | undefined
  return enabledHubAreas().map((area) => {
    const startsGroup = area.group !== undefined && area.group !== previousGroup
    previousGroup = area.group
    return {
      id: hubAreaNavId(area),
      icon: area.icon,
      label: t(area.labelKey),
      ...(startsGroup && area.group
        ? {
            group: t(HUB_GROUP_LABEL_KEYS[area.group]),
          }
        : {}),
    }
  })
}
`;
// src/lib/i18n/messages/en.json at 9697bf821
const EN_SHELL = { "shell.hubNav.group.hub": "Hub", "shell.hubNav.group.business": "Business", "shell.hubNav.group.setup": "Setup" };

test("hub nav groups carry a MessageKey and Hub → Settings is one page (MIO-6952)", () => {
  const nav = am.parseHubNav(HUBNAV_ONE_PAGE, EN_SHELL);
  assert.deepStrictEqual(nav.groups, { Hub: "Hub", Business: "Business", Setup: "Setup" });
  assert.equal(nav.settingsPages, null); // not [] : there is no list of sub-pages upstream any more
  const areas = am.parseAreas(AREAS);
  areas.subFlags.settingsV2 = true;
  const md = am.renderAdminMap({ areas, account: [], ...nav, sha: "9697bf821", generatedAt: "t" });
  assert.match(md, /## Hub Settings\n\nHub → Settings is one page \(`\/hubs\/\{hubId\}\/settings`\)\./);
  assert.ok(!/- Basics/.test(md) && !/settings\/basics/.test(md));
  // the group ids in areas.ts render as their English labels
  assert.match(md, /\| Hub \| Home \| `\/hubs\/\{hubId\}` \| ✅ live \|/);
  assert.match(md, /\| Business \| Payments \| `\/hubs\/\{hubId\}\/payments` \| ✅ live \|/);
  assert.match(md, /\| Setup \| Settings \| `\/hubs\/\{hubId\}\/settings` \| ✅ live \|/);
});

test("parseHubNav still reads SETTINGS_PAGES while it's there, and otherwise fails loudly", () => {
  const old = am.parseHubNav(HUBNAV_I18N, EN_NAV);
  assert.equal(old.groups, null);
  assert.deepStrictEqual(old.settingsPages.map((p) => p.label).slice(0, 3), ["Basics", "Sign-up", "Domain"]);
  assert.deepStrictEqual(am.parseHubNav(HUBNAV).settingsPages.map((p) => p.label), ["Basics", "Domain"]);
  // a file with neither list, a group key missing from en.json, and no messages at all
  assert.throws(() => am.parseHubNav("export function getHubNavItems(t: TFunction): NavItem[] { return [] }"), /hub-nav-config\.ts: neither "SETTINGS_PAGES" nor "HUB_GROUP_LABEL_KEYS" found/);
  const { "shell.hubNav.group.setup": _, ...noSetup } = EN_SHELL;
  assert.throws(() => am.parseHubNav(HUBNAV_ONE_PAGE, noSetup), /HUB_GROUP_LABEL_KEYS "Setup" is message key 'shell\.hubNav\.group\.setup', which isn't in src\/lib\/i18n\/messages\/en\.json/);
  assert.throws(() => am.parseHubNav(HUBNAV_ONE_PAGE), /message key 'shell\.hubNav\.group\.hub'/);
  // one page upstream + settingsV2 off is a story I can't tell: say so instead of rendering nothing
  assert.throws(() => am.renderAdminMap({ areas: am.parseAreas(AREAS), account: [], ...am.parseHubNav(HUBNAV_ONE_PAGE, EN_SHELL), sha: "x", generatedAt: "t" }), /settingsV2 is off in prod but there is no list of settings pages/);
  // a group an area uses but the labels don't cover
  const areas = am.parseAreas(AREAS.replace("group: 'Business'", "group: 'Money'"));
  areas.subFlags.settingsV2 = true;
  assert.throws(() => am.renderAdminMap({ areas, account: [], ...am.parseHubNav(HUBNAV_ONE_PAGE, EN_SHELL), sha: "x", generatedAt: "t" }), /no label for the hub nav group "Money"/);
});

test("an id → label map reads literals, t('key') and MessageKey values, in any file", () => {
  const msgs = { "a.b": "Alpha", "c.d": "Beta" };
  assert.deepStrictEqual(am.labelMap("const M: Record<string, MessageKey> = {\n  one: 'a.b',\n  'two-x': 'c.d',\n}", "M", "f.ts", msgs), { one: "Alpha", "two-x": "Beta" });
  assert.deepStrictEqual(am.labelMap("export const M = { one: 'One', two: t('a.b'), three: `Three` } as const", "M", "f.ts", msgs), { one: "One", two: "Alpha", three: "Three" });
  assert.deepStrictEqual(am.labelMap("const M: Record<string, MessageKey> = {\n  // the first group\n  one: 'a.b',\n}", "M", "f.ts", msgs), { one: "Alpha" });
  assert.throws(() => am.labelMap("const M: Record<string, MessageKey> = { one: 'z.z' }", "M", "f.ts", msgs), /message key 'z\.z', which isn't in/);
  assert.throws(() => am.labelMap("const M = { one: 'a.b' }", "M", "f.ts", msgs), /looks like a message key but isn't typed MessageKey/);
  assert.throws(() => am.labelMap("const M = { one: LABELS.one }", "M", "f.ts", msgs), /isn't a label I can read/);
  assert.throws(() => am.labelMap("const M = { ...OTHER }", "M", "f.ts", msgs), /entry I cannot read/);
  assert.throws(() => am.labelMap("const M = {}", "M", "f.ts", msgs), /f\.ts: M is empty/);
  assert.throws(() => am.labelMap("const OTHER = {}", "M", "f.ts", msgs), /"M" not found/);
});

// The real rail and hub areas at 9697bf821: every label is a labelKey now (#1117, 2026-11-24).
const AREAS_I18N = `import type { PlatformIconName } from '@/components/ui/icon'
import { areaOverridesFromEnv, env, type Env } from '@/lib/env'
import type { MessageKey } from '@/lib/i18n'

export const platformAreas: readonly PlatformArea[] = [
  {
    id: 'dashboard',
    labelKey: 'dashboard.title',
    icon: 'dashboard',
    path: '/',
    placement: 'top',
    enabled: true,
  },
  {
    id: 'ask',
    labelKey: 'ask.host.title',
    icon: 'chat-prompt',
    placement: 'bottom',
    enabled: false,
  },
  {
    id: 'account',
    labelKey: 'account.menu.account',
    icon: 'user-circle',
    path: '/account',
    placement: 'bottom',
    enabled: true,
  },
]

export const hubAreas: readonly HubArea[] = [
  {
    id: 'payments',
    labelKey: 'alerts.filter.payments',
    icon: 'credit-card-single',
    segment: 'payments',
    navId: 'payments',
    group: 'Business',
    enabled: true,
  },
  {
    id: 'settings',
    labelKey: 'hubSettings.fallback.title',
    icon: 'gear',
    segment: 'settings',
    navId: 'settings/general',
    group: 'Setup',
    enabled: true,
  },
]

export type AreaSubFlagId = 'settingsV2' | 'contentRuns'

export const areaSubFlags: Readonly<Record<AreaSubFlagId, boolean>> = {
  contentRuns: true,
  settingsV2: true,
}

export const platformSubFlags = {
  accountV2: true,
  libraryV2: true,
  memberBilling: false,
} as const

export const HOLD_SEQUENCE_DELIVERY_IN_PRODUCTION = false as boolean
`;
const EN_AREAS = {
  "dashboard.title": "Dashboard", "ask.host.title": "Ask", "account.menu.account": "Account",
  "alerts.filter.payments": "Payments", "hubSettings.fallback.title": "Settings",
};

test("the real areas.ts and hub-nav-config.ts at 9697bf821 build one map", () => {
  const msgs = { ...EN_AREAS, ...EN_SHELL, ...EN };
  const areas = am.parseAreas(AREAS_I18N, msgs);
  assert.deepStrictEqual(areas.platform.map((a) => [a.label, a.path]), [["Dashboard", "/"], ["Ask", null], ["Account", "/account"]]);
  assert.deepStrictEqual(areas.hub.map((a) => [a.label, a.group]), [["Payments", "Business"], ["Settings", "Setup"]]);
  assert.equal(areas.subFlags.settingsV2, true);
  assert.equal(areas.sequenceDeliveryHeld, false);
  const md = am.renderAdminMap({ areas, account: am.parseAccount(ACCOUNT_I18N, msgs), ...am.parseHubNav(HUBNAV_ONE_PAGE, msgs), sha: "9697bf821", generatedAt: "2026-11-24T03:30:00Z" });
  assert.match(md, /\| Dashboard \| `\/` \| ✅ live \|/);
  assert.match(md, /\| Business \| Payments \| `\/hubs\/\{hubId\}\/payments` \| ✅ live \|/);
  assert.match(md, /\| Account → Billing \| `\/account\/billing` \| Your Membership\.io plan\./);
  assert.match(md, /Hub → Settings is one page \(`\/hubs\/\{hubId\}\/settings`\)/);
  assert.ok(!/## Holds/.test(md)); // the sequence hold was lifted
});

test("buildAdminMap builds from the files at 9697bf821", async () => {
  const gh = async (p) => {
    if (p.includes("/statuses")) return [{ state: "success" }];
    if (p.includes("/deployments")) return [{ id: 7, sha: "9697bf8213cc41e9" }];
    if (p.includes("areas.ts")) return AREAS_I18N;
    if (p.includes("account-sections.ts")) return ACCOUNT_I18N;
    if (p.includes("hub-nav-config.ts")) return HUBNAV_ONE_PAGE;
    if (p.includes("messages/en.json")) return JSON.stringify({ ...EN, ...EN_AREAS, ...EN_SHELL });
    throw new Error("unexpected " + p);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3am-"));
  try {
    const out = path.join(dir, "admin-map.md");
    assert.deepStrictEqual(await am.buildAdminMap({ gh, outFile: out }), { sha: "9697bf821", platform: 3, hub: 2 });
    const md = fs.readFileSync(out, "utf8");
    assert.match(md, /Hub → Settings is one page/);
    assert.ok(!/hubSettings\.|shell\.hubNav|dashboard\.title/.test(md)); // no message key reached the map
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// mio-platform 654baa83f (MIO-9639, 2026-12-14, "Referrals tab and /register?code= sign-up"): the one
// `section.id !== 'text-agent'` filter became a chain of && clauses, one gate per section, and the new
// Referrals section waits on isReferralsEnabled() (platformSubFlags.referrals) instead of an env value.
// The refresh failed on 9b581caf2 with "but I can't read which sections its filter drops".
// This is src/features/account/account-sections.ts at that commit.
const ACCOUNT_REFERRALS = `import type { PlatformIconName } from '@/components/ui/icon'
import { isReferralsEnabled } from '@/app/areas'
import { env } from '@/lib/env'
import { defaultT, type TFunction } from '@/lib/i18n'

export type AccountSectionId =
  | 'team'
  | 'referrals'
  | 'profile'
  | 'payments'
  | 'text-agent'
  | 'developer'
  | 'billing'

export type AccountSectionPath =
  | '/account/team'
  | '/account/referrals'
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
      id: 'referrals',
      label: t('account.sections.referrals'),
      icon: 'link',
      to: '/account/referrals',
      title: t('account.sections.referrals'),
      sub: t('account.sections.referralsSub'),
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
  return sections.filter(
    (section) =>
      (Boolean(textAgentUrl) || section.id !== 'text-agent') &&
      (section.id !== 'referrals' || isReferralsEnabled())
  )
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
// src/lib/i18n/messages/en.json at 9b581caf2 (the two new keys; the rest are unchanged in EN)
const EN_REFERRALS = {
  ...EN,
  "account.sections.referrals": "Referrals",
  "account.sections.referralsSub": "Invite creators to open their own Membership.io account",
};
// src/app/areas.ts at 9b581caf2 gained platformSubFlags.referrals and isReferralsEnabled().
const AREAS_REFERRALS = AREAS_I18N.replace("  accountV2: true,", "  accountV2: true,\n  referrals: true,");
const PROD_FLAGS = { accountV2: true, referrals: true, libraryV2: true, memberBilling: false, settingsV2: true, contentRuns: true };

test("one filter with a gate per section: env-gated and flag-gated sections both read (MIO-9639)", () => {
  const acc = am.parseAccount(ACCOUNT_REFERRALS, EN_REFERRALS, PROD_FLAGS);
  assert.deepStrictEqual(acc.map((x) => [x.label, x.to, x.onlyIf || x.flag || null]), [
    ["Team", "/account/team", null],
    ["Referrals", "/account/referrals", "referrals"],
    ["Profile & security", "/account/profile", null],
    ["Payment accounts", "/account/payments", null],
    ["Text Mio", "/account/text-agent", "VITE_TEXT_AGENT_URL"],
    ["Developer tools", "/account/developer", null],
    ["Billing", "/account/billing", null],
  ]);
  assert.equal(acc[1].sub, "Invite creators to open their own Membership.io account");
  assert.equal(acc[1].flagOn, true);
  const md = am.renderAdminMap({ areas: am.parseAreas(AREAS_REFERRALS, EN_AREAS), account: acc, ...am.parseHubNav(HUBNAV_ONE_PAGE, EN_SHELL), sha: "9b581caf2", generatedAt: "2026-12-15T03:30:00Z" });
  assert.match(md, /\| Account → Referrals \| `\/account\/referrals` \| Invite creators to open their own Membership\.io account \(behind the referrals flag, which is ON in prod\) \|/);
  assert.match(md, /\| Account → Text Mio \| `\/account\/text-agent` \| Chat with Mio from your phone by text message \(shown only when the deployment sets VITE_TEXT_AGENT_URL\) \|/);
  assert.ok(!/account\.sections\./.test(md)); // no message key reached the map
});

test("a section behind a flag that is off in prod says so, and an unreadable gate throws", () => {
  const off = am.parseAccount(ACCOUNT_REFERRALS, EN_REFERRALS, { ...PROD_FLAGS, referrals: false });
  assert.deepStrictEqual(off.find((x) => x.id === "referrals"), {
    id: "referrals", label: "Referrals", to: "/account/referrals",
    sub: "Invite creators to open their own Membership.io account", flag: "referrals", flagOn: false,
  });
  const md = am.renderAdminMap({ areas: am.parseAreas(AREAS_REFERRALS, EN_AREAS), account: off, ...am.parseHubNav(HUBNAV_ONE_PAGE, EN_SHELL), sha: "x", generatedAt: "t" });
  assert.match(md, /\| Account → Referrals \| `\/account\/referrals` \| .*\(⛔ NOT in the prod admin: the referrals flag is off\) \|/);
  // a flag nobody can tell me the prod value of, a condition that isn't a flag or the env value, and
  // a gate for a section that isn't in the list: all loud
  assert.throws(() => am.parseAccount(ACCOUNT_REFERRALS, EN_REFERRALS), /"referrals" shows only when isReferralsEnabled\(\), but I have no prod flag "referrals"/);
  assert.throws(() => am.parseAccount(ACCOUNT_REFERRALS, EN_REFERRALS, { accountV2: true }), /no prod flag "referrals"/);
  assert.throws(() => am.parseAccount(ACCOUNT_REFERRALS.replace("isReferralsEnabled()", "FLAGS.referrals"), EN_REFERRALS, PROD_FLAGS), /"referrals" shows only when FLAGS\.referrals, which I can't read/);
  assert.throws(() => am.parseAccount(ACCOUNT_REFERRALS.replace("section.id !== 'referrals'", "section.id !== 'refer'"), EN_REFERRALS, PROD_FLAGS), /gates a section "refer" that isn't in ACCOUNT_SECTIONS/);
  assert.throws(() => am.parseAccount(ACCOUNT_REFERRALS.replace("section.id !== 'referrals' || isReferralsEnabled()", "isReferralsEnabled()"), EN_REFERRALS, PROD_FLAGS), /I can't read which ACCOUNT_SECTIONS entry this filter keeps/);
});

test("buildAdminMap builds from the files at 9b581caf2", async () => {
  const gh = async (p) => {
    if (p.includes("/statuses")) return [{ state: "success" }];
    if (p.includes("/deployments")) return [{ id: 7, sha: "9b581caf2ac0b1d3" }];
    if (p.includes("areas.ts")) return AREAS_REFERRALS;
    if (p.includes("account-sections.ts")) return ACCOUNT_REFERRALS;
    if (p.includes("hub-nav-config.ts")) return HUBNAV_ONE_PAGE;
    if (p.includes("messages/en.json")) return JSON.stringify({ ...EN_REFERRALS, ...EN_AREAS, ...EN_SHELL });
    throw new Error("unexpected " + p);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3am-"));
  try {
    const out = path.join(dir, "admin-map.md");
    assert.deepStrictEqual(await am.buildAdminMap({ gh, outFile: out }), { sha: "9b581caf2", platform: 3, hub: 2 });
    const md = fs.readFileSync(out, "utf8");
    // areas.ts carries the prod value of the flag the account filter reads
    assert.match(md, /\| Account → Referrals \| `\/account\/referrals` \| Invite creators to open their own Membership\.io account \(behind the referrals flag, which is ON in prod\) \|/);
    assert.match(md, /"referrals": true/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// v3AdminMap: the PROD admin's menus (app.member.dev), generated nightly from
// Searchie-Inc/mio-platform at the Production deployment's commit. Prod builds with
// VITE_ENV=production, which ignores dev overrides, so the flags in the source ARE what
// users see. The docs describe some screens that are OFF in prod (hub Settings V2); this
// map is how the assistant knows.
const fs = require("fs");
const { withRetry } = require("./v3Knowledge");

const REPO = "Searchie-Inc/mio-platform";
const FILES = {
  areas: "src/app/areas.ts",
  account: "src/features/account/account-sections.ts",
  hubNav: "src/features/hubs/hub-nav-config.ts",
};

const stripComments = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

// The text inside the first open/close pair after "<marker> … =".
function sliceAfter(src, marker, open, close) {
  const i = src.indexOf(marker);
  if (i < 0) throw new Error(`admin map: "${marker}" not found`);
  const start = src.indexOf(open, src.indexOf("=", i));
  let depth = 0;
  for (let j = start; j < src.length; j++) {
    if (src[j] === open) depth++;
    else if (src[j] === close && --depth === 0) return src.slice(start + 1, j);
  }
  throw new Error(`admin map: "${marker}" never closes`);
}
function objects(body) {
  const out = [];
  let depth = 0, s = -1;
  for (let j = 0; j < body.length; j++) {
    if (body[j] === "{") { if (!depth) s = j; depth++; }
    else if (body[j] === "}" && --depth === 0) out.push(body.slice(s, j + 1));
  }
  return out;
}
const str = (o, k) => { const m = o.match(new RegExp(`\\b${k}:\\s*'([^']*)'`)); return m ? m[1] : null; };
const bool = (o, k) => { const m = o.match(new RegExp(`\\b${k}:\\s*(true|false)\\b`)); return m ? m[1] === "true" : null; };
const flags = (body) => Object.fromEntries([...body.matchAll(/(\w+):\s*(true|false)\b/g)].map((m) => [m[1], m[2] === "true"]));

function parseAreas(src) {
  const s = stripComments(src);
  const hold = s.match(/HOLD_SEQUENCE_DELIVERY_IN_PRODUCTION\s*=\s*(true|false)/);
  return {
    platform: objects(sliceAfter(s, "export const platformAreas", "[", "]")).map((o) => ({ id: str(o, "id"), label: str(o, "label"), path: str(o, "path"), enabled: bool(o, "enabled") })),
    hub: objects(sliceAfter(s, "export const hubAreas", "[", "]")).map((o) => ({ id: str(o, "id"), label: str(o, "label"), segment: str(o, "segment"), group: str(o, "group"), enabled: bool(o, "enabled") })),
    subFlags: flags(sliceAfter(s, "export const areaSubFlags", "{", "}")),
    platformSubFlags: flags(sliceAfter(s, "export const platformSubFlags", "{", "}")),
    sequenceDeliveryHeld: hold ? hold[1] === "true" : null,
  };
}

function parseAccount(src) {
  const s = stripComments(src);
  const body = sliceAfter(s, "export const ACCOUNT_SECTIONS", "[", "]");
  const refs = [...body.matchAll(/^\s*([A-Z][A-Z0-9_]+)\s*,?\s*$/gm)].map((m) => `{${sliceAfter(s, `const ${m[1]}`, "{", "}")}}`);
  return [...refs, ...objects(body)].map((o) => ({ id: str(o, "id"), label: str(o, "label"), to: str(o, "to"), sub: str(o, "sub") }));
}

function parseSettingsPages(src) {
  return objects(sliceAfter(stripComments(src), "const SETTINGS_PAGES", "[", "]")).map((o) => ({ id: str(o, "id"), label: str(o, "label") }));
}

function renderAdminMap({ areas, account, settingsPages, sha, generatedAt }) {
  const on = (b) => (b === true ? "✅ live" : b === false ? "⛔ off in prod" : "❓ unknown");
  const L = [
    "# V3 admin map (PROD)", "",
    `Generated ${generatedAt} from ${REPO} @ ${sha} (the Production deployment). Prod ignores dev overrides, so this is what users see at https://app.member.dev. Use these labels for click paths.`, "",
    "## Left rail", "", "| Menu | Path | In prod |", "|---|---|---|",
    ...areas.platform.map((a) => `| ${a.label} | \`${a.path}\` | ${on(a.enabled)} |`),
    "", "## Account sections", "",
  ];
  if (areas.platformSubFlags.accountV2 === false) L.push("⛔ The sectioned Account area (accountV2) is OFF in prod; Account is one page.", "");
  L.push("| Section | Path | What it's for |", "|---|---|---|", ...account.map((a) => `| Account → ${a.label} | \`${a.to}\` | ${a.sub || ""} |`));
  L.push("", "## Inside a hub (open a hub from the Dashboard → …)", "", "| Group | Menu | Path | In prod |", "|---|---|---|---|",
    ...areas.hub.map((a) => `| ${a.group || ""} | ${a.label} | \`/hubs/{hubId}${a.segment ? "/" + a.segment : ""}\` | ${on(a.enabled)} |`));
  L.push("", "## Hub Settings", "");
  const v2 = areas.subFlags.settingsV2;
  if (v2 === false) L.push(`⛔ **The new Settings page (settingsV2) is OFF in prod.** Hub → Settings opens the single **General settings** form. These sections in docs/guides/admin-hub-settings.md do NOT exist in the prod admin yet: ${settingsPages.map((p) => `**${p.label}**`).join(", ")}.`);
  else if (v2 === true) L.push("Hub → Settings has these sections:", ...settingsPages.map((p) => `- ${p.label} (\`/hubs/{hubId}/${p.id}\`)`));
  else L.push("❓ settingsV2 state unknown.");
  if (areas.sequenceDeliveryHeld === true) {
    L.push("", "## Holds", "", "⛔ **Sequence delivery is held in prod** (MIO-5018): the controls that start sequence emails (Activate, Resume, Add someone, Enroll in sequence) are disabled with \"Sequence delivery is temporarily unavailable. You can keep managing drafts.\"");
  }
  L.push("", "## Raw flags", "", "```json", JSON.stringify({ subFlags: areas.subFlags, platformSubFlags: areas.platformSubFlags, sequenceDeliveryHeld: areas.sequenceDeliveryHeld }, null, 2), "```");
  return L.join("\n") + "\n";
}

// GitHub REST helper. raw:true returns file text (contents API with the raw media type).
// Each request goes through withRetry; non-OK responses throw errors carrying .status.
function makeGh({ token = process.env.GITHUB_TOKEN, fetchImpl = fetch, sleep } = {}) {
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  const retry = sleep ? { sleep } : {};
  return (apiPath, { raw = false } = {}) => withRetry(async () => {
    const r = await fetchImpl(`https://api.github.com${apiPath}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json", "User-Agent": "mioda-v3-knowledge" },
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw Object.assign(new Error(`GitHub ${r.status} ${apiPath}`), { status: r.status });
    return raw ? r.text() : r.json();
  }, retry);
}

async function prodSha(gh) {
  const deps = await gh(`/repos/${REPO}/deployments?environment=Production&per_page=1`);
  if (!Array.isArray(deps) || !deps[0] || !deps[0].sha) throw new Error("no Production deployment found");
  return deps[0].sha;
}

async function buildAdminMap({ gh, outFile, now = Date.now }) {
  const sha = await prodSha(gh);
  const get = (p) => gh(`/repos/${REPO}/contents/${p}?ref=${sha}`, { raw: true });
  const [areasSrc, accountSrc, navSrc] = await Promise.all([get(FILES.areas), get(FILES.account), get(FILES.hubNav)]);
  const areas = parseAreas(areasSrc);
  if (!areas.platform.length || !areas.hub.length) throw new Error("admin map: no areas parsed");
  const short = sha.slice(0, 9);
  fs.writeFileSync(outFile, renderAdminMap({ areas, account: parseAccount(accountSrc), settingsPages: parseSettingsPages(navSrc), sha: short, generatedAt: new Date(now()).toISOString() }));
  return { sha: short, platform: areas.platform.length, hub: areas.hub.length };
}

module.exports = { parseAreas, parseAccount, parseSettingsPages, renderAdminMap, makeGh, prodSha, buildAdminMap, REPO };

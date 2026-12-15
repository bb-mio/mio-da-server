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
const MESSAGES = "src/lib/i18n/messages/en.json"; // English copy for t('key') labels

// ---- string-aware scanner (skips '…', "…" and `…` with backslash escapes) ----
function skipString(src, i) {
  const q = src[i];
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === "\\") j++;
    else if (src[j] === q) return j + 1;
  }
  throw new Error("admin map: unterminated string literal");
}
const isQuote = (c) => c === "'" || c === '"' || c === "`";

function stripComments(src) {
  const s = String(src);
  let out = "";
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (isQuote(c)) { const j = skipString(s, i); out += s.slice(i, j); i = j; }
    else if (c === "/" && s[i + 1] === "/") { while (i < s.length && s[i] !== "\n") i++; }
    else if (c === "/" && s[i + 1] === "*") {
      const j = s.indexOf("*/", i + 2);
      if (j < 0) throw new Error("admin map: unterminated block comment");
      out += " "; i = j + 2;
    } else { out += c; i++; }
  }
  return out;
}

const decl = (name) => new RegExp(`(?:export\\s+)?const\\s+${name}(?![\\w$])`);

// The text between src[start] (an open char) and its matching close.
function balanced(src, start, open, close, file, name) {
  let depth = 0;
  for (let j = start; j < src.length; j++) {
    if (isQuote(src[j])) { j = skipString(src, j) - 1; continue; }
    if (src[j] === open) depth++;
    else if (src[j] === close && --depth === 0) return src.slice(start + 1, j);
  }
  throw new Error(`admin map: ${file}: "${name}" never closes`);
}

// The text inside the first open/close pair after "<declaration> … =".
function sliceAfter(src, name, open, close, file) {
  const m = decl(name).exec(src);
  if (!m) throw new Error(`admin map: ${file}: "${name}" not found`);
  const eq = src.indexOf("=", m.index);
  const start = eq < 0 ? -1 : src.indexOf(open, eq);
  if (start < 0) throw new Error(`admin map: ${file}: "${name}" has no ${open}`);
  return balanced(src, start, open, close, file, name);
}

// The body of the first array literal assigned inside function `name` ("const x: T[] = [ … ]"),
// skipping the parameter list and return type (MIO-7873, 2026-11-20: the account sections moved
// into accountSectionsFor()).
function arrayInFunction(src, name, file) {
  const m = new RegExp(`function\\s+${name}\\s*\\(`).exec(src);
  if (!m) return null;
  let j = m.index + m[0].length;
  for (let depth = 1; j < src.length && depth; j++) {
    if (isQuote(src[j])) { j = skipString(src, j) - 1; continue; }
    if (src[j] === "(") depth++;
    else if (src[j] === ")") depth--;
  }
  const bodyAt = src.indexOf("{", j);
  if (bodyAt < 0) throw new Error(`admin map: ${file}: function ${name} has no body`);
  const re = /=\s*\[/g;
  re.lastIndex = bodyAt;
  const hit = re.exec(src);
  if (!hit) throw new Error(`admin map: ${file}: function ${name} builds no array I can read`);
  return balanced(src, hit.index + hit[0].length - 1, "[", "]", file, name);
}

// The parameter list text of "function name(…)", or null when the file has no such function.
function functionParams(src, name, file) {
  const m = new RegExp(`function\\s+${name}\\s*\\(`).exec(src);
  if (!m) return null;
  return balanced(src, m.index + m[0].length - 1, "(", ")", file, name);
}

// Top-level comma-separated elements of an array body, trimmed, empties dropped.
function elements(body) {
  const out = [];
  let depth = 0, from = 0;
  for (let j = 0; j < body.length; j++) {
    const c = body[j];
    if (isQuote(c)) { j = skipString(body, j) - 1; continue; }
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (c === "," && depth === 0) { out.push(body.slice(from, j)); from = j + 1; }
  }
  out.push(body.slice(from));
  return out.map((e) => e.trim()).filter(Boolean);
}
// Top-level operands of a boolean expression split on "&&" or "||", trimmed, empties dropped.
function splitTop(expr, op) {
  const out = [];
  let depth = 0, from = 0;
  for (let j = 0; j < expr.length; j++) {
    const c = expr[j];
    if (isQuote(c)) { j = skipString(expr, j) - 1; continue; }
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (!depth && expr.startsWith(op, j)) { out.push(expr.slice(from, j)); from = j + op.length; j += op.length - 1; }
  }
  out.push(expr.slice(from));
  return out.map((e) => e.trim()).filter(Boolean);
}
// "(a || b)" → "a || b": drop parentheses that wrap the whole expression.
function unwrap(expr) {
  let v = String(expr).trim();
  for (; v[0] === "("; v = v.slice(1, -1).trim()) {
    let depth = 0, end = -1;
    for (let j = 0; j < v.length && end < 0; j++) {
      if (isQuote(v[j])) { j = skipString(v, j) - 1; continue; }
      if (v[j] === "(") depth++;
      else if (v[j] === ")" && --depth === 0) end = j;
    }
    if (end !== v.length - 1) break;
  }
  return v;
}

function objects(body, file, what) {
  return elements(body).map((e) => {
    if (e[0] !== "{") throw new Error(`admin map: ${file}: ${what} has a non-object element: ${e.slice(0, 40)}`);
    return e;
  });
}

const unesc = (v) => v.replace(/\\(.)/g, "$1");
// A string field: a literal, or English copy from src/lib/i18n/messages/en.json (a flat key → text
// file) written as label: t('key') (MIO-7873, 2026-11-20) or labelKey: 'key' (#1091, 2026-11-22).
const str = (o, k, msgs = null) => {
  const m = o.match(new RegExp(`\\b${k}:\\s*(?:'((?:[^'\\\\]|\\\\.)*)'|"((?:[^"\\\\]|\\\\.)*)"|`+"`((?:[^`\\\\$]|\\\\.)*)`"+`)`));
  if (m) return unesc(m[1] ?? m[2] ?? m[3]);
  const t = o.match(new RegExp(`\\b${k}:\\s*t\\(\\s*['"]([\\w.-]+)['"]\\s*[,)]`));
  const kk = !t && o.match(new RegExp(`\\b${k}Key:\\s*['"]([\\w.-]+)['"]`));
  if (!t && !kk) return null;
  const key = t ? t[1] : kk[1];
  const text = msgs && msgs[key];
  if (typeof text !== "string") throw new Error(`admin map: "${k}" is ${t ? `t('${key}')` : `${k}Key '${key}'`}, which isn't in ${MESSAGES}`);
  return text;
};
// English copy for a message key, or a loud failure naming where the key came from.
function fromMessages(key, msgs, desc, where) {
  const text = msgs && msgs[key];
  if (typeof text !== "string") throw new Error(`admin map: ${where} is ${desc}, which isn't in ${MESSAGES}`);
  return text;
}
// One label as it's written in the source: 'Hub', t('key'), or a bare message key when the
// declaration types its values as MessageKey.
function labelValue(v, { keyed, msgs, where }) {
  const t = v.match(/^t\(\s*['"]([\w.-]+)['"]\s*[,)]/);
  if (t) return fromMessages(t[1], msgs, `t('${t[1]}')`, where);
  const lit = v.match(/^(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\$]|\\.)*)`)\s*$/);
  if (!lit) throw new Error(`admin map: ${where} isn't a label I can read: ${v.slice(0, 40).replace(/\s+/g, " ")}`);
  const text = unesc(lit[1] ?? lit[2] ?? lit[3]);
  if (keyed) return fromMessages(text, msgs, `message key '${text}'`, where);
  // A dotted, space-free label is a message key someone stopped typing as MessageKey: say so
  // instead of putting "shell.hubNav.group.hub" in front of a reader.
  if (/^[a-z][\w$]*(?:\.[\w$-]+)+$/.test(text)) throw new Error(`admin map: ${where} is '${text}', which looks like a message key but isn't typed MessageKey`);
  return text;
}
// An object literal that maps an id to a label — { Hub: 'shell.hubNav.group.hub' } typed
// Record<…, MessageKey>, or { Hub: 'Hub' } / { Hub: t('key') }. Any file may use this shape.
function labelMap(src, name, file, msgs = null) {
  const s = stripComments(src);
  const m = decl(name).exec(s);
  if (!m) throw new Error(`admin map: ${file}: "${name}" not found`);
  const eq = s.indexOf("=", m.index);
  const keyed = /\bMessageKey\b/.test(s.slice(m.index, eq < 0 ? m.index : eq));
  const out = {};
  for (const e of elements(sliceAfter(s, name, "{", "}", file))) {
    const kv = e.match(/^(?:'([^'\n]+)'|"([^"\n]+)"|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]+)$/);
    if (!kv) throw new Error(`admin map: ${file}: ${name} has an entry I cannot read: ${e.slice(0, 40).replace(/\s+/g, " ")}`);
    const id = kv[1] ?? kv[2] ?? kv[3];
    out[id] = labelValue(kv[4].trim(), { keyed, msgs, where: `${file}: ${name} "${id}"` });
  }
  if (!Object.keys(out).length) throw new Error(`admin map: ${file}: ${name} is empty`);
  return out;
}

const bool = (o, k) => { const m = o.match(new RegExp(`\\b${k}:\\s*(true|false)\\b`)); return m ? m[1] === "true" : null; };
const flags = (body) => Object.fromEntries([...body.matchAll(/(\w+):\s*(true|false)\b/g)].map((m) => [m[1], m[2] === "true"]));

function build(o, file, what, strs, bools, optionalStr = [], msgs = null) {
  const r = {};
  for (const k of strs) {
    r[k] = str(o, k, msgs);
    if (r[k] === null && !optionalStr.includes(k)) throw new Error(`admin map: ${file}: ${what} is missing string field "${k}": ${o.slice(0, 60).replace(/\s+/g, " ")}`);
  }
  for (const k of bools) {
    r[k] = bool(o, k);
    if (r[k] === null) throw new Error(`admin map: ${file}: ${what} needs a literal true/false "${k}": ${o.slice(0, 60).replace(/\s+/g, " ")}`);
  }
  return r;
}
function needFlags(f, keys, file, what) {
  for (const k of keys) if (typeof f[k] !== "boolean") throw new Error(`admin map: ${file}: ${what} is missing "${k}"`);
  return f;
}

// msgs: the English messages (en.json) for labels written as t('key').
function parseAreas(src, msgs = null) {
  const f = FILES.areas;
  const s = stripComments(src);
  const hold = s.match(/HOLD_SEQUENCE_DELIVERY_IN_PRODUCTION\s*(?::\s*\w+\s*)?=\s*(true|false)\b/);
  if (!hold) throw new Error(`admin map: ${f}: HOLD_SEQUENCE_DELIVERY_IN_PRODUCTION not found`);
  return {
    // path is optional: a rail item can open something in place instead of a page ("Ask", 2026-11-11).
    platform: objects(sliceAfter(s, "platformAreas", "[", "]", f), f, "platformAreas").map((o) => build(o, f, "platform area", ["id", "label", "path"], ["enabled"], ["path"], msgs)),
    hub: objects(sliceAfter(s, "hubAreas", "[", "]", f), f, "hubAreas").map((o) => build(o, f, "hub area", ["id", "label", "segment", "group"], ["enabled"], [], msgs)),
    subFlags: needFlags(flags(sliceAfter(s, "areaSubFlags", "{", "}", f)), ["settingsV2"], f, "areaSubFlags"),
    platformSubFlags: needFlags(flags(sliceAfter(s, "platformSubFlags", "{", "}", f)), ["accountV2", "libraryV2"], f, "platformSubFlags"),
    sequenceDeliveryHeld: hold[1] === "true",
  };
}

// What one condition in a list filter means for the prod admin: the env value the deployment sets
// (the gate function's own parameter, written x / !!x / Boolean(x)), or a sub-flag read as
// is<Name>Enabled() / is…Enabled('id'), whose prod value comes from areas.ts. Anything else throws.
function condGate(cond, { file, id, envParam, envVar, flags }) {
  const bare = cond.replace(/^Boolean\s*\(([\s\S]*)\)$/, "$1").replace(/^!!/, "").trim();
  if (envParam && bare === envParam) return { env: envVar };
  const fn = cond.match(/^is([A-Za-z0-9_$]*)Enabled\(\s*(?:['"]([\w-]+)['"]\s*)?\)$/);
  const name = fn && (fn[2] || (fn[1] && fn[1][0].toLowerCase() + fn[1].slice(1)));
  if (name) {
    if (!flags || typeof flags[name] !== "boolean") throw new Error(`admin map: ${file}: "${id}" shows only when ${cond}, but I have no prod flag "${name}" to read that from`);
    return { flag: name, on: flags[name] };
  }
  throw new Error(`admin map: ${file}: "${id}" shows only when ${cond}, which I can't read`);
}

// Which ids a list drops and what each one waits for, from predicates written as
//   .filter((x) => <clause> && <clause> …)      each clause: <cond> || x.id !== 'id'  (either order)
// A clause with no condition (the old `.filter((x) => x.id !== 'id')`) waits on the env value the
// list is called with. mio-platform 654baa83f (MIO-9639, 2026-12-14, "Referrals tab"): one filter
// now carries a gate per section, so read every clause instead of one whole-filter shape. Predicates
// that don't test <param>.id aren't id filters and are skipped; any id filter I can't read throws.
function idGates(s, { file, what, envParam, envVar, flags }) {
  const gates = {};
  for (let m, re = /\.filter\s*\(/g; (m = re.exec(s)); ) {
    const args = balanced(s, s.indexOf("(", m.index), "(", ")", file, `${what} filter`);
    const arrow = args.match(/^\s*\(?\s*([A-Za-z_$][\w$]*)\s*(?::[^=]*)?\)?\s*=>\s*([\s\S]+)$/);
    if (!arrow) continue;
    const [, param, body] = arrow;
    const idRe = new RegExp(`^${param}\\.id\\s*!==\\s*['"]([\\w.-]+)['"]$`);
    if (!new RegExp(`\\b${param}\\.id\\b`).test(body)) continue;
    for (const clause of splitTop(unwrap(body), "&&")) {
      const parts = splitTop(unwrap(clause), "||").map(unwrap);
      const dropped = parts.filter((p) => idRe.test(p));
      const conds = parts.filter((p) => !idRe.test(p));
      const seen = clause.trim().replace(/\s+/g, " ").slice(0, 60);
      if (dropped.length !== 1 || conds.length > 1) throw new Error(`admin map: ${file}: I can't read which ${what} entry this filter keeps: ${seen}`);
      const id = idRe.exec(dropped[0])[1];
      if (gates[id]) throw new Error(`admin map: ${file}: "${id}" is gated more than once and I can only report one condition: ${seen}`);
      gates[id] = conds.length ? condGate(conds[0], { file, id, envParam, envVar, flags }) : { env: envVar };
    }
  }
  return gates;
}

// flags: the prod sub-flags from areas.ts, for sections gated on one of them.
function parseAccount(src, msgs = null, flags = null) {
  const f = FILES.account;
  const s = stripComments(src);
  // Since MIO-6394 (2026-11-10): ACCOUNT_SECTIONS = accountSectionsFor(env.X), and a section dropped
  // by a .filter(… .id !== '…') shows only when X is set (or, since MIO-9639, when a prod flag is on).
  // The full list is ALL_ACCOUNT_SECTIONS (2026-11-10) or, since MIO-7873 (2026-11-20), an array built
  // inside accountSectionsFor() itself, whose first parameter is the env value from the call above.
  const gate = s.match(/const\s+ACCOUNT_SECTIONS(?![\w$])[^=]*=\s*(\w+)\(\s*env\.(\w+)\s*\)/);
  let gates = {};
  if (gate) {
    const params = functionParams(s, gate[1], f);
    const first = params == null ? null : (elements(params)[0] || "").match(/^([A-Za-z_$][\w$]*)/);
    gates = idGates(s, { file: f, what: "ACCOUNT_SECTIONS", envParam: first && first[1], envVar: gate[2], flags });
    if (!Object.keys(gates).length) throw new Error(`admin map: ${f}: ACCOUNT_SECTIONS = ${gate[1]}(env.${gate[2]}) but I can't read which sections its filter drops`);
  }
  const body = !gate ? sliceAfter(s, "ACCOUNT_SECTIONS", "[", "]", f)
    : decl("ALL_ACCOUNT_SECTIONS").test(s) ? sliceAfter(s, "ALL_ACCOUNT_SECTIONS", "[", "]", f)
    : arrayInFunction(s, gate[1], f);
  if (body == null) throw new Error(`admin map: ${f}: ACCOUNT_SECTIONS = ${gate[1]}(…) but neither ALL_ACCOUNT_SECTIONS nor function ${gate[1]} is there`);
  const objs = elements(body).map((e) => {
    if (e[0] === "{") return e;
    if (/^[A-Z][A-Z0-9_]*$/.test(e)) return `{${sliceAfter(s, e, "{", "}", f)}}`;
    throw new Error(`admin map: ${f}: ACCOUNT_SECTIONS has an element I cannot resolve: ${e.slice(0, 40)}`);
  });
  const out = objs.map((o) => {
    const r = build(o, f, "account section", ["id", "label", "to", "sub"], [], ["sub"], msgs);
    const g = gates[r.id];
    return !g ? r : g.env ? { ...r, onlyIf: g.env } : { ...r, flag: g.flag, flagOn: g.on };
  });
  if (!out.length) throw new Error(`admin map: ${f}: no account sections parsed`);
  // A gate for an id the list doesn't have means the filter isn't filtering the list I read.
  for (const id of Object.keys(gates)) if (!out.some((r) => r.id === id)) throw new Error(`admin map: ${f}: the filter gates a section "${id}" that isn't in ACCOUNT_SECTIONS`);
  return out;
}

function parseSettingsPages(src, msgs = null) {
  const f = FILES.hubNav;
  const out = objects(sliceAfter(stripComments(src), "SETTINGS_PAGES", "[", "]", f), f, "SETTINGS_PAGES").map((o) => build(o, f, "settings page", ["id", "label"], [], [], msgs));
  if (!out.length) throw new Error(`admin map: ${f}: no settings pages parsed`);
  return out;
}

// Hub navigation: the Settings sub-pages while that list exists, plus the hub nav group labels.
// Since mio-platform f93520d58 (MIO-6952, 2026-11-23, "one Hub settings page, settings moved onto
// their pages") hub-nav-config.ts has no SETTINGS_PAGES: Hub → Settings is a single page, which is
// why areas.ts now collapses every settings/… segment to 'settings'. All that's left in the file is
// HUB_GROUP_LABEL_KEYS, the group labels f939e7166 (#1117, 2026-11-24) localized. settingsPages is
// null for "there is no list of sub-pages upstream", never an empty list; if neither declaration is
// there, the file changed in a way I can't read and this throws.
function parseHubNav(src, msgs = null) {
  const f = FILES.hubNav;
  const s = stripComments(src);
  const pages = decl("SETTINGS_PAGES").test(s);
  const groups = decl("HUB_GROUP_LABEL_KEYS").test(s);
  if (!pages && !groups) throw new Error(`admin map: ${f}: neither "SETTINGS_PAGES" nor "HUB_GROUP_LABEL_KEYS" found`);
  return {
    settingsPages: pages ? parseSettingsPages(s, msgs) : null,
    groups: groups ? labelMap(s, "HUB_GROUP_LABEL_KEYS", f, msgs) : null,
  };
}

function renderAdminMap({ areas, account, settingsPages, groups = null, sha, generatedAt }) {
  const on = (b) => (b ? "✅ live" : "⛔ off in prod");
  const L = [
    "# V3 admin map (PROD)", "",
    `Generated ${generatedAt} from ${REPO} @ ${sha} (the Production deployment). Prod ignores dev overrides, so this is what users see at https://app.member.dev. Use these labels for click paths.`, "",
    "## Left rail", "", "| Menu | Path | In prod |", "|---|---|---|",
    // areas.ts isOn(): with accountV2 on, the API keys rail item is hidden and /api-keys redirects
    // to Account → Developer tools.
    ...areas.platform.map((a) => `| ${a.label} | ${a.path == null ? "no page of its own" : `\`${a.path}\``} | ${a.id === "apiKeys" && areas.platformSubFlags.accountV2 ? "↪ not in the rail: it's Account → Developer tools" : on(a.enabled)} |`),
    "", "## Account sections", "",
  ];
  if (areas.platformSubFlags.accountV2 === false) L.push("⛔ The sectioned Account area (accountV2) is OFF in prod; Account is one page.", "");
  // A section the source filters out unless something is true: an env value the deployment sets, or
  // a prod sub-flag from areas.ts (MIO-9639, the Referrals tab behind platformSubFlags.referrals).
  const gateNote = (a) =>
    a.onlyIf ? ` (shown only when the deployment sets ${a.onlyIf})`
    : !a.flag ? ""
    : a.flagOn ? ` (behind the ${a.flag} flag, which is ON in prod)`
    : ` (⛔ NOT in the prod admin: the ${a.flag} flag is off)`;
  L.push("| Section | Path | What it's for |", "|---|---|---|", ...account.map((a) => `| Account → ${a.label} | \`${a.to}\` | ${a.sub || ""}${gateNote(a)} |`));
  // areas.ts stores the group as an id ('Hub'); its label lives in hub-nav-config.ts since #1117.
  const groupLabel = (g) => {
    if (!g || !groups) return g || "";
    if (typeof groups[g] !== "string") throw new Error(`admin map: ${FILES.hubNav}: HUB_GROUP_LABEL_KEYS has no label for the hub nav group "${g}"`);
    return groups[g];
  };
  L.push("", "## Inside a hub (open a hub from the Dashboard → …)", "", "| Group | Menu | Path | In prod |", "|---|---|---|---|",
    ...areas.hub.map((a) => `| ${groupLabel(a.group)} | ${a.label} | \`/hubs/{hubId}${a.segment ? "/" + a.segment : ""}\` | ${on(a.enabled)} |`));
  L.push("", "## Hub Settings", "");
  const v2 = areas.subFlags.settingsV2;
  if (settingsPages == null) {
    if (v2 === false) throw new Error(`admin map: ${FILES.hubNav}: settingsV2 is off in prod but there is no list of settings pages, so I can't say which sections are missing`);
    L.push("Hub → Settings is one page (`/hubs/{hubId}/settings`). Since MIO-6952 each setting sits on the page it belongs to, so there are no `settings/…` sub-pages: the sections listed in docs/guides/admin-hub-settings.md are no longer separate screens.");
  } else if (v2 === false) L.push(`⛔ **The new Settings page (settingsV2) is OFF in prod.** Hub → Settings opens the single **General settings** form. These sections in docs/guides/admin-hub-settings.md do NOT exist in the prod admin yet: ${settingsPages.map((p) => `**${p.label}**`).join(", ")}.`);
  else L.push("Hub → Settings has these sections:", ...settingsPages.map((p) => `- ${p.label} (\`/hubs/{hubId}/${p.id}\`)`));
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

// The newest Production deployment whose latest status is "success".
async function prodSha(gh) {
  const deps = await gh(`/repos/${REPO}/deployments?environment=Production&per_page=5`);
  if (!Array.isArray(deps) || !deps.length) throw new Error("no Production deployment found");
  for (const d of deps) {
    if (!d || !d.sha || d.id === undefined) continue;
    const st = await gh(`/repos/${REPO}/deployments/${d.id}/statuses?per_page=1`);
    if (Array.isArray(st) && st[0] && st[0].state === "success") return d.sha;
  }
  throw new Error("no successful Production deployment among the latest 5");
}

async function buildAdminMap({ gh, outFile, now = Date.now }) {
  const sha = await prodSha(gh);
  const get = (p) => gh(`/repos/${REPO}/contents/${p}?ref=${sha}`, { raw: true });
  // The English messages: a commit from before the i18n catalog has none (404), and then any t('…')
  // label fails loudly in str().
  const messages = get(MESSAGES).then((t) => JSON.parse(t)).catch((e) => { if (e.status === 404) return null; throw new Error(`admin map: ${MESSAGES}: ${e.message}`); });
  const [areasSrc, accountSrc, navSrc, msgs] = await Promise.all([get(FILES.areas), get(FILES.account), get(FILES.hubNav), messages]);
  const areas = parseAreas(areasSrc, msgs);
  if (!areas.platform.length || !areas.hub.length) throw new Error("admin map: no areas parsed");
  const short = sha.slice(0, 9);
  const nav = parseHubNav(navSrc, msgs);
  // The account sections can be gated on a prod sub-flag, which lives in areas.ts.
  const account = parseAccount(accountSrc, msgs, { ...areas.platformSubFlags, ...areas.subFlags });
  fs.writeFileSync(outFile, renderAdminMap({ areas, account, ...nav, sha: short, generatedAt: new Date(now()).toISOString() }));
  return { sha: short, platform: areas.platform.length, hub: areas.hub.length };
}

module.exports = { parseAreas, parseAccount, parseSettingsPages, parseHubNav, labelMap, renderAdminMap, makeGh, prodSha, buildAdminMap, REPO, FILES, MESSAGES };

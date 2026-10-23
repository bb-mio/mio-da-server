// v3Releases: what shipped in V3 recently, for "is X out yet?" questions. Admin release
// notes come from mio-platform's CHANGELOG.md at the Production commit; portal notes from
// mio-hub's GitHub releases. The backend has no release notes (breaking API changes are in
// the docs mirror: reference/changelog.md).
const fs = require("fs");
const { prodSha } = require("./v3AdminMap");

const KEEP = new Set(["Features", "Bug Fixes", "Performance Improvements", "Reverts"]);
const MAX_ITEMS = 25;

// "## [1.27.0](compare-url) (2026-10-23)" sections on/after sinceMs, links trimmed.
function changelogSince(md, sinceMs) {
  const out = [];
  if (typeof md !== "string" || !/^## /m.test(md)) throw new Error("changelog: not a string or no '## ' version headings");
  for (const part of md.split(/^## /m).slice(1)) {
    const head = part.split("\n", 1)[0];
    const ver = (head.match(/^\[?v?([0-9][^\]\s]*)\]?/) || [])[1];
    const date = (head.match(/\((\d{4}-\d{2}-\d{2})\)\s*$/) || [])[1];
    const dateMs = Date.parse(date);
    if (!ver || !date || Number.isNaN(dateMs) || dateMs < sinceMs) continue;
    const clean = part.slice(head.length)
      .replace(/\s*\(\[[0-9a-f]{7,}\]\([^)]*\)\)/g, "")
      .replace(/\(\[#(\d+)\]\([^)]*\)\)/g, "(#$1)");
    const kept = [];
    for (const sub of clean.split(/^### /m).slice(1)) {
      const title = sub.split("\n", 1)[0].trim();
      const breaking = /BREAKING CHANGES$/i.test(title);
      if (!breaking && !KEEP.has(title)) continue;
      const items = sub.slice(sub.indexOf("\n") + 1).replace(/\n{3,}/g, "\n\n").trim();
      if (items) kept.push(`#### ${breaking ? "\u26A0 Breaking changes" : title}\n\n${items}`);
    }
    if (!kept.length) continue;
    out.push(`### Admin v${ver} (${date})\n\n${kept.join("\n\n")}`);
  }
  return out;
}

function hubReleasesSince(releases, sinceMs) {
  if (!Array.isArray(releases)) throw new Error("mio-hub releases: response is not an array");
  return releases
    .filter((r) => r && !r.draft && r.published_at && Date.parse(r.published_at) >= sinceMs)
    .map((r) => `### Hub portal ${r.tag_name} (${String(r.published_at).slice(0, 10)})\n${String(r.body || "").replace(/\r/g, "").replace(/^#{1,6} +/gm, "#### ").trim()}`);
}

// sha is optional: pass it to skip the Production deployment lookup.
async function buildReleases({ gh, outFile, sha, now = Date.now, days = 30 }) {
  const since = now() - days * 864e5;
  if (!sha) sha = await prodSha(gh);
  let admin = changelogSince(await gh(`/repos/Searchie-Inc/mio-platform/contents/CHANGELOG.md?ref=${sha}`, { raw: true }), since);
  let portal = hubReleasesSince(await gh("/repos/Searchie-Inc/mio-hub/releases?per_page=40"), since);
  const adminTrim = admin.length > MAX_ITEMS;
  const portalTrim = portal.length > MAX_ITEMS;
  admin = admin.slice(0, MAX_ITEMS);
  portal = portal.slice(0, MAX_ITEMS);
  const md = [
    `# What shipped in V3 (last ${days} days)`, "",
    `Generated ${new Date(now()).toISOString()}. Admin = app.member.dev (Production commit ${sha.slice(0, 9)}). Hub portal = hub.member.dev (GitHub releases). Backend breaking changes: docs/reference/changelog.md.`, "",
    "## Admin (app.member.dev)", "",
    admin.length ? admin.join("\n\n") : "(no admin releases in this window)",
    ...(adminTrim ? ["", "(older admin releases trimmed)"] : []), "",
    "## Hub portal (hub.member.dev)", "",
    portal.length ? portal.join("\n\n") : "(no portal releases in this window)",
    ...(portalTrim ? ["", "(older portal releases trimmed)"] : []),
  ].join("\n") + "\n";
  fs.writeFileSync(`${outFile}.tmp`, md);
  fs.renameSync(`${outFile}.tmp`, outFile);
  return { admin: admin.length, portal: portal.length };
}

module.exports = { changelogSince, hubReleasesSince, buildReleases };

// src/v3Releases.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const rel = require("./v3Releases");

const CHANGELOG = `# Changelog

## [1.27.0](https://github.com/Searchie-Inc/mio-platform/compare/v1.26.1...v1.27.0) (2026-10-23)


### Features

* **embed:** edit screen (MIO-5793) ([#496](https://github.com/Searchie-Inc/mio-platform/issues/496)) ([b17f155](https://github.com/Searchie-Inc/mio-platform/commit/b17f155abc))

## [1.0.0](https://github.com/x/compare/v0.9.0...v1.0.0) (2026-08-01)

* old
`;
const NOW = Date.parse("2026-10-23T12:00:00Z");
const SINCE = NOW - 30 * 864e5;

function tmpOut() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v3r-"));
  return { dir, out: path.join(dir, "releases.md") };
}

function makeFake(calls) {
  return async (p) => {
    calls.push(p);
    if (p.includes("/statuses")) return [{ state: "success" }];
    if (p.includes("/deployments")) return [{ id: 7, sha: "f1fabe5baf" }];
    if (p.includes("CHANGELOG.md?ref=f1fabe5baf")) return CHANGELOG;
    if (p.includes("CHANGELOG.md?ref=abc123def")) return CHANGELOG;
    if (p.includes("mio-hub/releases")) return [{ tag_name: "v0.141.0", published_at: "2026-10-23T11:04:19Z", body: "x" }];
    throw new Error("unexpected " + p);
  };
}

test("changelogSince keeps recent versions and strips commit links", () => {
  const out = rel.changelogSince(CHANGELOG, SINCE);
  assert.equal(out.length, 1);
  assert.match(out[0], /^### Admin v1\.27\.0 \(2026-10-23\)/);
  assert.match(out[0], /edit screen \(MIO-5793\) \(#496\)/);
  assert.doesNotMatch(out[0], /b17f155/);
});

test("hubReleasesSince keeps recent published releases", () => {
  const out = rel.hubReleasesSince([
    { tag_name: "v0.141.0", published_at: "2026-10-23T11:04:19Z", body: "* onboarding page (MIO-5017)" },
    { tag_name: "v0.100.0", published_at: "2026-08-01T00:00:00Z", body: "old" },
    { tag_name: "v0.142.0", draft: true, published_at: null, body: "draft" },
  ], SINCE);
  assert.deepStrictEqual(out, ["### Hub portal v0.141.0 (2026-10-23)\n* onboarding page (MIO-5017)"]);
});

test("buildReleases writes both sections from the prod commit", async () => {
  const { dir, out } = tmpOut();
  try {
    const gh = makeFake([]);
    assert.deepStrictEqual(await rel.buildReleases({ gh, outFile: out, now: () => NOW }), { admin: 1, portal: 1 });
    const md = fs.readFileSync(out, "utf8");
    assert.match(md, /## Admin \(app\.member\.dev\)[\s\S]*v1\.27\.0[\s\S]*## Hub portal \(hub\.member\.dev\)[\s\S]*v0\.141\.0/);
    assert.match(md, /Production commit f1fabe5ba/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildReleases with sha skips the deployments lookup", async () => {
  const { dir, out } = tmpOut();
  try {
    const calls = [];
    const gh = makeFake(calls);
    assert.deepStrictEqual(await rel.buildReleases({ gh, sha: "abc123def", outFile: out, now: () => NOW }), { admin: 1, portal: 1 });
    assert.ok(!calls.some((c) => c.includes("/deployments")));
    assert.ok(calls.some((c) => c.includes("CHANGELOG.md?ref=abc123def")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

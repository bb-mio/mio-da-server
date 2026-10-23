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

test("changelogSince keeps only support-relevant subsections and skips doc-only versions", () => {
  const md = `# Changelog

## [2.0.0](https://x/compare/a...b) (2026-10-23)

### Features

* **a:** shiny (MIO-1) ([#1](https://x/issues/1)) ([abcdef1](https://x/commit/abcdef1))

### Documentation

* **agents:** Codex reviews on gpt-6.1-sol (MIO-2) ([#2](https://x/issues/2))

## [1.9.0](https://x/compare/a...b) (2026-10-22)

### Documentation

* **specs:** only docs ([#3](https://x/issues/3))
`;
  const out = rel.changelogSince(md, SINCE);
  assert.equal(out.length, 1);
  assert.match(out[0], /^### Admin v2\.0\.0 \(2026-10-23\)\n\n#### Features\n\n\* \*\*a:\*\* shiny/);
  assert.doesNotMatch(out[0], /Codex|Documentation/);
});

test("buildReleases caps at 25 per section and notes the trim", async () => {
  const { dir, out } = tmpOut();
  try {
    const cl = Array.from({ length: 30 }, (_, i) => `## [3.${30 - i}.0](https://x/c) (2026-10-23)\n\n### Features\n\n* item${30 - i}\n`).join("\n");
    const hub = Array.from({ length: 30 }, (_, i) => ({ tag_name: `v0.${i}.0`, published_at: "2026-10-23T11:00:00Z", body: "x" }));
    const gh = async (p) => (p.includes("CHANGELOG") ? cl : hub);
    assert.deepStrictEqual(await rel.buildReleases({ gh, sha: "abc123def", outFile: out, now: () => NOW }), { admin: 25, portal: 25 });
    const md = fs.readFileSync(out, "utf8");
    assert.match(md, /v3\.30\.0/);
    assert.doesNotMatch(md, /v3\.5\.0/);
    assert.ok(md.trimEnd().endsWith("(older portal releases trimmed)"));
    assert.match(md, /\(older admin releases trimmed\)\n\n## Hub portal/);
    assert.ok(!fs.existsSync(`${out}.tmp`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hub release body headings are demoted", () => {
  const out = rel.hubReleasesSince([{ tag_name: "v1", published_at: "2026-10-23T00:00:00Z", body: "## What's Changed\n* x\n# Admin\n## Admin" }], SINCE);
  assert.ok(out[0].includes("#### What's Changed"));
  assert.ok(!/^##? /m.test(out[0].replace(/^### Hub portal.*\n/, "")));
  assert.ok(!/^## /m.test(out[0]));
});

test("garbage input throws", async () => {
  assert.throws(() => rel.changelogSince(null, SINCE), /changelog/);
  assert.throws(() => rel.changelogSince("# Changelog\nnothing", SINCE), /changelog/);
  assert.throws(() => rel.hubReleasesSince({ message: "rate limited" }, SINCE), /not an array/);
});

test("BREAKING CHANGES subsection is kept", () => {
  const md = "## [2.0.0](https://x/c) (2026-10-23)\n\n### \u26A0 BREAKING CHANGES\n\n* drop v1 api\n\n### Tests\n\n* t\n";
  const out = rel.changelogSince(md, SINCE);
  assert.match(out[0], /#### \u26A0 Breaking changes\n\n\* drop v1 api/);
  assert.doesNotMatch(out[0], /Tests/);
});

test("v-prefixed headings parse and bad dates are skipped", () => {
  const md = "## v1.2.0 (2026-10-23)\n\n### Features\n\n* a\n\n## 1.1.0 (2026-13-45)\n\n### Features\n\n* b\n";
  const out = rel.changelogSince(md, SINCE);
  assert.equal(out.length, 1);
  assert.match(out[0], /^### Admin v1\.2\.0 /);
});

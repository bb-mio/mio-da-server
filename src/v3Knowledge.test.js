// src/v3Knowledge.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const k = require("./v3Knowledge");

const B = "https://docs.member.dev";
const SITE = {
  [`${B}/llms.txt`]: `- [Start](${B}/index.md)\n- [Ref](${B}/_llms/reference.txt)`,
  [`${B}/_llms/reference.txt`]: `- [Errors](${B}/reference/error-handling.md)\n- [Endpoints](${B}/_llms/reference/endpoints.txt)`,
  [`${B}/_llms/reference/endpoints.txt`]: `- [List files](${B}/api-reference/media-admin/list-files.md)\n- [loop](${B}/_llms/reference.txt)`,
  [`${B}/index.md`]: "# Home",
  [`${B}/reference/error-handling.md`]: "# Errors",
  [`${B}/api-reference/media-admin/list-files.md`]: "# List files",
  [`${B}/openapi/mio-openapi.json`]: JSON.stringify({ paths: { "/a": {}, "/b": {} } }),
};
const fetchText = async (u) => { if (!(u in SITE)) throw new Error(`404 ${u}`); return SITE[u]; };

function tmp(t) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "v3k-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  return out;
}

test("crawl follows nested indexes once each and collects every page", async () => {
  const r = await k.crawl({ fetchText });
  assert.deepStrictEqual(r.pages, [`${B}/api-reference/media-admin/list-files.md`, `${B}/index.md`, `${B}/reference/error-handling.md`]);
  assert.equal(r.indexes.length, 2);
});

test("refreshDocs writes pages at their URL paths, plus llms.txt and the spec", async (t) => {
  const out = tmp(t);
  const r = await k.refreshDocs({ fetchText, outDir: out, minPages: 3, minPaths: 2 });
  assert.deepStrictEqual(r, { pages: 3, failed: 0, paths: 2 });
  assert.equal(fs.readFileSync(path.join(out, "api-reference/media-admin/list-files.md"), "utf8"), "# List files");
  assert.ok(fs.existsSync(path.join(out, "llms.txt")));
  assert.ok(fs.existsSync(path.join(out, "mio-openapi.json")));
});

test("refreshDocs refuses a crawl that looks broken", async (t) => {
  const out = tmp(t);
  await assert.rejects(k.refreshDocs({ fetchText, outDir: out, minPages: 500 }), /only 3 pages/);
  await assert.rejects(k.refreshDocs({ fetchText, outDir: out, minPages: 3, minPaths: 400 }), /only 2 paths/);
});

test("relPath rejects anything that could escape the folder", () => {
  assert.equal(k.relPath(`${B}/guides/cli.md`), "guides/cli.md");
  assert.throws(() => k.relPath(`${B}/../etc/passwd.md`), /bad doc url/);
  assert.throws(() => k.relPath("https://evil.example/guides/cli.md"), /bad doc url/);
  assert.throws(() => k.relPath(`${B}/%2e%2e/etc/passwd.md`), /bad doc url/);
  assert.throws(() => k.relPath(`${B}/%2E%2E/etc/passwd.md`), /bad doc url/);
  assert.throws(() => k.relPath(`${B}/a\\b.md`), /bad doc url/);
  assert.throws(() => k.relPath(`${B}/`), /bad doc url/);
});

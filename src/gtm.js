// GTM publisher for the DA. Creates/updates a Custom HTML tag (fires on All Pages)
// in the sandbox container and PUBLISHES it, so a hub pointing its
// theme.settings.tracking.tagManager at this container runs the JS live — a real,
// tryable feature demo instead of a described-then-reverted one. Auth is a
// service-account JWT (no googleapis dependency), same self-contained style as
// inspect.js / screenshot.js.
//
//   node src/gtm.js status
//   node src/gtm.js list
//   node src/gtm.js set-html --name "<tag name>" (--file <path> | --html '<script>…</script>') [--note "..."]
//   node src/gtm.js remove --name "<tag name>"
//
// Key path: GTM_SA_KEY env, else ~/mio-da-server/secrets/gtm-sa.json. Container ids
// default to the DA sandbox container (override via GTM_ACCOUNT_ID / _CONTAINER_ID /
// _WORKSPACE_ID). SANDBOX ONLY — never point a customer hub at this container.

const fs = require("fs"), crypto = require("crypto"), https = require("https"), path = require("path");
// The real home folder: DA runs set HOME to a keychain-less folder (d2a39c8), where this key isn't.
const KEY = process.env.GTM_SA_KEY || path.join(require("os").userInfo().homedir, "mio-da-server", "secrets", "gtm-sa.json");
const ACCOUNT = process.env.GTM_ACCOUNT_ID || "6361233323";
const CONTAINER = process.env.GTM_CONTAINER_ID || "255688374";
const WORKSPACE = process.env.GTM_WORKSPACE_ID || "2";
const BASE = "https://tagmanager.googleapis.com/tagmanager/v2";
const CTX = `accounts/${ACCOUNT}/containers/${CONTAINER}`;
const WS = `${CTX}/workspaces/${WORKSPACE}`;

const sa = JSON.parse(fs.readFileSync(KEY, "utf8"));
const b64url = (b) => Buffer.from(b).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
function raw(method, url, headers, body) {
  return new Promise((res, rej) => {
    const u = new URL(url);
    const r = https.request({ method, hostname: u.hostname, path: u.pathname + u.search, headers }, (x) => { let d = ""; x.on("data", c => d += c); x.on("end", () => res({ status: x.statusCode, body: d })); });
    r.on("error", rej); if (body) r.write(body); r.end();
  });
}
let _tok;
async function token() {
  if (_tok) return _tok;
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: sa.private_key_id }));
  // edit.containers = tags/triggers; edit.containerversions = create a version;
  // publish = ship it. All three are needed for the full set-html → publish flow.
  const scope = "https://www.googleapis.com/auth/tagmanager.edit.containers https://www.googleapis.com/auth/tagmanager.edit.containerversions https://www.googleapis.com/auth/tagmanager.publish";
  const c = b64url(JSON.stringify({ iss: sa.client_email, scope, aud: sa.token_uri, iat: now, exp: now + 3600 }));
  const s = b64url(crypto.createSign("RSA-SHA256").update(h + "." + c).sign(sa.private_key));
  const r = await raw("POST", sa.token_uri, { "Content-Type": "application/x-www-form-urlencoded" }, "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=" + encodeURIComponent(`${h}.${c}.${s}`));
  const j = JSON.parse(r.body); if (!j.access_token) throw new Error("auth failed: " + r.body.slice(0, 200)); return (_tok = j.access_token);
}
async function api(method, urlPath, bodyObj) {
  const headers = { Authorization: "Bearer " + (await token()) }; let body;
  if (bodyObj) { headers["Content-Type"] = "application/json"; body = JSON.stringify(bodyObj); }
  const r = await raw(method, `${BASE}/${urlPath}`, headers, body);
  if (r.status < 200 || r.status >= 300) throw new Error(`${method} ${urlPath} → ${r.status}: ${r.body.slice(0, 300)}`);
  return r.body ? JSON.parse(r.body) : {};
}
const ALL_PAGES = "2147479553"; // GTM built-in "All Pages" trigger (no creation needed)
const listTags = async (wsPath) => (await api("GET", `${wsPath || WS}/tags`)).tag || [];
// Reads should reflect what's actually PUBLISHED (the Default Workspace goes stale
// once locked), so status/list read the live container version.
const liveTags = async () => { try { return (await api("GET", `${CTX}/versions:live`)).tag || []; } catch (e) { return await listTags(); } };
// create_version permanently LOCKS a workspace ("already submitted"), so each
// mutation runs in a FRESH dedicated workspace based on the latest published
// version (which already contains the live tags, so updates/removes still work).
// Recreate it each run; if the old one can't be deleted, sync + reuse it.
async function editWorkspace() {
  const NAME = "mio-da-auto";
  const list = async () => (await api("GET", `${CTX}/workspaces`)).workspace || [];
  let mine = (await list()).find((w) => w.name === NAME);
  if (mine) {
    try { await api("DELETE", `${CTX}/workspaces/${mine.workspaceId}`); mine = null; }
    catch (e) { try { await api("POST", `${CTX}/workspaces/${mine.workspaceId}:sync`); } catch (e2) {} }
  }
  if (mine) return `${CTX}/workspaces/${mine.workspaceId}`;
  const created = await api("POST", `${CTX}/workspaces`, { name: NAME });
  return `${CTX}/workspaces/${created.workspaceId}`;
}
async function publish(wsPath, note) {
  const v = await api("POST", `${wsPath}:create_version`, { name: `mio-da ${new Date().toISOString().slice(0, 19)}`, notes: note || "mio-da build" });
  const ver = v.containerVersion;
  if (!ver || !ver.containerVersionId) return null; // nothing changed
  await api("POST", `${CTX}/versions/${ver.containerVersionId}:publish`);
  return ver.containerVersionId;
}

(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (k) => { const i = rest.indexOf("--" + k); return i >= 0 ? rest[i + 1] : null; };
  if (cmd === "status") {
    const c = await api("GET", CTX); const tags = await liveTags();
    console.log(`container: ${c.name} (${c.publicId})  live tags: ${tags.length}`);
    tags.forEach((t) => console.log(`  - "${t.name}" [${t.type}] id=${t.tagId}`));
    return;
  }
  if (cmd === "list") { (await liveTags()).forEach((t) => console.log(`${t.tagId}\t${t.type}\t${t.name}`)); return; }
  if (cmd === "set-html") {
    const name = arg("name"); if (!name) throw new Error("--name required");
    let html = arg("html"); const file = arg("file"); if (file) html = fs.readFileSync(file, "utf8");
    if (!html) throw new Error("--html or --file required");
    const wsPath = await editWorkspace();
    const body = { name, type: "html", parameter: [{ type: "template", key: "html", value: html }, { type: "boolean", key: "supportDocumentWrite", value: "false" }], firingTriggerId: [ALL_PAGES] };
    const existing = (await listTags(wsPath)).find((t) => t.name === name);
    const saved = existing ? await api("PUT", `${wsPath}/tags/${existing.tagId}`, body) : await api("POST", `${wsPath}/tags`, body);
    console.log(`${existing ? "updated" : "created"} tag "${name}" (id=${saved.tagId})`);
    const ver = await publish(wsPath, arg("note") || `set ${name}`);
    console.log(ver ? `✓ published version ${ver} — live for hubs pointed at ${(await api("GET", CTX)).publicId}` : "no change to publish");
    return;
  }
  if (cmd === "remove") {
    const name = arg("name"); if (!name) throw new Error("--name required");
    const wsPath = await editWorkspace();
    const existing = (await listTags(wsPath)).find((t) => t.name === name);
    if (!existing) { console.log(`no tag named "${name}"`); return; }
    await api("DELETE", `${wsPath}/tags/${existing.tagId}`);
    console.log(`deleted tag "${name}"`);
    const ver = await publish(wsPath, `remove ${name}`);
    console.log(ver ? `✓ published version ${ver}` : "no change to publish");
    return;
  }
  console.log("usage: gtm.js status | list | set-html --name X (--file F|--html H) [--note N] | remove --name X");
  process.exit(1);
})().catch((e) => { console.log("gtm error: " + e.message); process.exit(1); });

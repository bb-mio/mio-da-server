const test = require("node:test");
const assert = require("node:assert");
delete process.env.OPS_ADMIN_IDS;
delete process.env.OPS_TME_IDS;
const { REPOS, AGENTS, ORDER, canPress, mentionsFor } = require("./repos");

test("repos: until OPS_TME_IDS is set, only Brandon can press anything", () => {
  assert.equal(canPress("U07EHN238HZ", "da"), true);
  assert.equal(canPress("U07EHN238HZ", "tme"), true);
  assert.equal(canPress("U252RG108", "tme"), false);
  assert.equal(canPress("U252RG108", "da"), false);
  assert.equal(canPress("UNOBODY", "tme"), false);
  assert.equal(canPress("U07EHN238HZ", "nope"), false);
});

test("repos: OPS_TME_IDS adds TME-only users (Rashid, later)", () => {
  const { run } = require("./sh");
  const r = run(process.execPath, ["-e", 'const r=require("./src/ops/repos");console.log(JSON.stringify([r.canPress("U252RG108","tme"),r.canPress("U252RG108","da"),r.mentionsFor("tme")]))'],
    { cwd: require("path").join(__dirname, "..", ".."), env: { ...process.env, OPS_TME_IDS: "U252RG108" } });
  assert.deepEqual(JSON.parse(r.out), [true, false, ["U07EHN238HZ", "U252RG108"]]);
});

test("repos: failures ping Brandon", () => {
  assert.deepEqual(mentionsFor("tme"), ["U07EHN238HZ"]);
  assert.deepEqual(mentionsFor("da"), ["U07EHN238HZ"]);
});

test("repos: config hangs together", () => {
  assert.deepEqual(ORDER, ["da", "tme"]);
  for (const key of ORDER) {
    const a = AGENTS[key];
    for (const r of a.repos || []) assert.ok(REPOS[r], `${key} lists unknown repo ${r}`);
    for (const l of (a.control && a.control.restart) || []) assert.match(l, /^com\.mioda\./);
    assert.deepEqual(a.buttons, ["restart", "deploy"], key);
  }
  for (const l of AGENTS.da.critical) assert.ok(AGENTS.da.services.includes(l), `critical ${l} isn't a DA service`);
  assert.equal(AGENTS.tme.detail, "full");
  assert.equal(AGENTS.da.detail, "minimal");
});

test("repos: the DA and TME watch each other (each posts the other's down alerts)", () => {
  assert.equal(AGENTS.da.watcher, "tme");
  assert.equal(AGENTS.tme.watcher, "da");
  for (const key of ORDER) assert.ok(ORDER.includes(AGENTS[key].watcher) && AGENTS[key].watcher !== key, key);
});

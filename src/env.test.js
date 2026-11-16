const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("child_process");

test("env.js gives each address 2.5s to connect, in this process and in children", () => {
  require("./env");
  assert.ok(require("net").getDefaultAutoSelectFamilyAttemptTimeout() >= 2500);
  assert.match(process.env.NODE_OPTIONS, /--network-family-autoselection-attempt-timeout=2500/);
  const child = execFileSync(process.execPath, ["-e", "process.stdout.write(String(require('net').getDefaultAutoSelectFamilyAttemptTimeout()))"], { env: process.env }).toString();
  assert.strictEqual(child, "2500");
});

test("env.js keeps NODE_OPTIONS already set and doesn't add the flag twice", () => {
  const out = execFileSync(process.execPath, ["-e", "require('./src/env'); require('./src/env'); process.stdout.write(process.env.NODE_OPTIONS)"],
    { cwd: require("path").join(__dirname, ".."), env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=512" } }).toString();
  assert.strictEqual(out, "--max-old-space-size=512 --network-family-autoselection-attempt-timeout=2500");
});

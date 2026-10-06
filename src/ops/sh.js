"use strict";
const os = require("os");
const { spawnSync } = require("child_process");

// Run a command without a shell. Never throws: returns { code, out, err }.
// err carries stderr plus why the process failed to start or was killed.
function run(cmd, args, { cwd, timeoutMs = 120000, env } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: env || process.env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  const err = [(r.stderr || "").trim()];
  if (r.error) err.push(String(r.error.message));
  if (r.signal) err.push(`killed by ${r.signal}`);
  return {
    code: r.status === null ? -1 : r.status,
    out: (r.stdout || "").trim(),
    err: err.filter(Boolean).join("\n"),
  };
}

// Minimal environment for child processes that run repo code (npm, tests), so
// tokens loaded into this process never reach another repo's test run.
function cleanEnv(extra = {}) {
  const env = {};
  for (const k of ["HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "SHELL"]) if (process.env[k]) env[k] = process.env[k];
  const home = process.env.HOME || os.homedir();
  env.HOME = home;
  env.PATH = `${home}/.local/node/bin:${home}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  return { ...env, ...extra };
}

module.exports = { run, cleanEnv };

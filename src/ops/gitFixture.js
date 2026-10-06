"use strict";
// Throwaway git setup for ops tests: a bare "github" repo, an "air" clone and,
// on demand, an "other" clone standing in for the Mac or Rashid. No network.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { run } = require("./sh");

// Ignore the machine's git config (signing, hooks, default branch) so tests
// behave the same on the Mac and the Air.
Object.assign(process.env, {
  GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
});

const GIT = process.env.OPS_GIT || "/usr/bin/git";

function sh(cwd, ...args) {
  const r = run(GIT, args, { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
}

function commit(dir, file, content, msg) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
  sh(dir, "add", file);
  sh(dir, "commit", "-q", "-m", msg);
  return sh(dir, "rev-parse", "HEAD");
}

function makeFixture({ pushed = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-git-"));
  const github = path.join(root, "github.git");
  const air = path.join(root, "air");
  const other = path.join(root, "other");
  sh(root, "init", "-q", "--bare", "-b", "main", github);
  fs.mkdirSync(air);
  sh(air, "init", "-q", "-b", "main");
  sh(air, "remote", "add", "origin", github);
  commit(air, "README.md", "hello\n", "first");
  if (pushed) sh(air, "push", "-q", "-u", "origin", "main");
  const cloneOther = () => {
    if (fs.existsSync(other)) sh(other, "pull", "-q", "origin", "main");
    else sh(root, "clone", "-q", github, other);
    return other;
  };
  return { root, github, air, cloneOther, commit, sh, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

module.exports = { makeFixture, commit, sh };

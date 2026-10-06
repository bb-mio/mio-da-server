"use strict";
const { run } = require("./sh");

const GIT = process.env.OPS_GIT || "/usr/bin/git";
const git = (repo, args, opts = {}) => run(GIT, ["-C", repo, ...args], opts);

function rev(repo, ref) {
  const r = git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return r.code === 0 && r.out ? r.out : null;
}
function count(repo, range) {
  const r = git(repo, ["rev-list", "--count", range]);
  return r.code === 0 ? Number(r.out) : null;
}
const isAncestor = (repo, a, b) => git(repo, ["merge-base", "--is-ancestor", a, b]).code === 0;
// --no-optional-locks: a background status must not take index.lock or
// rewrite the index under whoever is working in the repo.
function dirtyFiles(repo) {
  const r = git(repo, ["--no-optional-locks", "status", "--porcelain"]);
  return r.code === 0 && r.out ? r.out.split("\n") : [];
}
function branch(repo) {
  const r = git(repo, ["symbolic-ref", "--short", "-q", "HEAD"]);
  return r.code === 0 ? r.out : null;
}
// Newest first: [{ sha, author, subject }].
function commits(repo, range, max = 10) {
  const r = git(repo, ["log", "--format=%h%x09%an%x09%s", `-n${max}`, range]);
  if (r.code !== 0 || !r.out) return [];
  return r.out.split("\n").map((l) => {
    const [sha, author, ...s] = l.split("\t");
    return { sha, author, subject: s.join("\t") };
  });
}
function changedFiles(repo, from, to) {
  const r = git(repo, ["diff", "--name-only", from, to]);
  return r.code === 0 && r.out ? r.out.split("\n") : [];
}

module.exports = { GIT, git, rev, count, isAncestor, dirtyFiles, branch, commits, changedFiles };

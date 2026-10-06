const test = require("node:test");
const assert = require("node:assert");
const { classify, liveAction, dirtyNotice } = require("./gitSync");

test("classify: first push, ahead, behind, diverged, in sync", () => {
  assert.equal(classify({ ahead: 3, behind: 0, remoteMissing: true }), "push");
  assert.equal(classify({ ahead: 2, behind: 0 }), "push");
  assert.equal(classify({ ahead: 0, behind: 4 }), "behind");
  assert.equal(classify({ ahead: 1, behind: 1 }), "diverged");
  assert.equal(classify({ ahead: 0, behind: 0 }), "in-sync");
});

test("liveAction: deploy only when live is strictly ahead of the Air", () => {
  assert.equal(liveAction({ head: "a", live: null }), "none");
  assert.equal(liveAction({ head: "a", live: "a" }), "none");
  assert.equal(liveAction({ head: "a", live: "b", headIsAncestorOfLive: true }), "deploy");
  assert.equal(liveAction({ head: "a", live: "b", liveIsAncestorOfHead: true }), "none");
  assert.equal(liveAction({ head: "a", live: "b" }), "diverged");
});

test("dirtyNotice: once a day, and only after a full day of uncommitted work", () => {
  const H = 3600e3;
  let s = dirtyNotice({ dirty: true, dirtySince: null, lastNoticeAt: null, now: 1 * H });
  assert.deepEqual(s, { dirtySince: 1 * H, lastNoticeAt: null, notify: false });
  s = dirtyNotice({ dirty: true, dirtySince: 1 * H, lastNoticeAt: null, now: 24 * H });
  assert.equal(s.notify, false);
  s = dirtyNotice({ dirty: true, dirtySince: 1 * H, lastNoticeAt: null, now: 26 * H });
  assert.equal(s.notify, true);
  assert.equal(s.lastNoticeAt, 26 * H);
  s = dirtyNotice({ dirty: true, dirtySince: 1 * H, lastNoticeAt: 26 * H, now: 30 * H });
  assert.equal(s.notify, false);
  s = dirtyNotice({ dirty: true, dirtySince: 1 * H, lastNoticeAt: 26 * H, now: 50 * H });
  assert.equal(s.notify, true);
  s = dirtyNotice({ dirty: false, dirtySince: 1 * H, lastNoticeAt: 50 * H, now: 51 * H });
  assert.deepEqual(s, { dirtySince: null, lastNoticeAt: null, notify: false });
});

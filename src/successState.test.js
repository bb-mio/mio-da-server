const test = require("node:test");
const assert = require("node:assert");
const os = require("os"), path = require("path");
const { createStore } = require("./store");
const { markCarded, isCarded, markGenerated, isGenerated, clearGenerated, stashText, getText } = require("./successState");

function tmpStore() {
  const p = path.join(os.tmpdir(), `succ-${Date.now()}-${Math.random()}.db`);
  return { store: createStore(p), p };
}

test("carded + generated flags round-trip", () => {
  const { store } = tmpStore();
  const ts = "1788358934.001";
  assert.equal(isCarded(store, ts), false);
  markCarded(store, ts);
  assert.equal(isCarded(store, ts), true);
  assert.equal(isGenerated(store, ts), false);
  markGenerated(store, ts);
  assert.equal(isGenerated(store, ts), true);
  store.close();
});

test("flags are independent per timestamp", () => {
  const { store } = tmpStore();
  markCarded(store, "111.1");
  assert.equal(isCarded(store, "111.1"), true);
  assert.equal(isCarded(store, "222.2"), false);
  assert.equal(isGenerated(store, "111.1"), false);
  store.close();
});

test("stashText / getText round-trip (empty default)", () => {
  const { store } = tmpStore();
  const ts = "999.9";
  assert.equal(getText(store, ts), "");           // empty default before any stash
  stashText(store, ts, "I want DFY help migrating my course");
  assert.equal(getText(store, ts), "I want DFY help migrating my course");
  store.close();
});

test("clearGenerated makes isGenerated false again", () => {
  const { store } = tmpStore();
  const ts = "555.5";
  markGenerated(store, ts);
  assert.equal(isGenerated(store, ts), true);
  clearGenerated(store, ts);
  assert.equal(isGenerated(store, ts), false);
  store.close();
});

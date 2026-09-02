// src/successState.js
// Idempotency for the Success Bot, using the existing key/value meta store.
// Two flags per source-message ts: "carded" (button posted) and "generated"
// (pipeline run). We also stash the inquiry text under the same ts so the action
// handler can recover it without an API call. Survives restarts (persisted in store).
const carded = (ts) => `success:carded:${ts}`;
const generated = (ts) => `success:generated:${ts}`;
const textKey = (ts) => `success:text:${ts}`;

const markCarded = (store, ts) => store.setMeta(carded(ts), "1");
const isCarded = (store, ts) => store.getMeta(carded(ts)) === "1";
const markGenerated = (store, ts) => store.setMeta(generated(ts), "1");
const isGenerated = (store, ts) => store.getMeta(generated(ts)) === "1";
// Roll a generated mark back so the inquiry can be retried (isGenerated checks === "1").
const clearGenerated = (store, ts) => store.setMeta(generated(ts), "");
// Stash / recover the original inquiry text so we never need conversations.history.
const stashText = (store, ts, text) => store.setMeta(textKey(ts), String(text || ""));
const getText = (store, ts) => store.getMeta(textKey(ts)) || "";

module.exports = { markCarded, isCarded, markGenerated, isGenerated, clearGenerated, stashText, getText };

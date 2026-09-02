// src/successState.js
// Idempotency for the Success Bot, using the existing key/value meta store.
// Two flags per source-message ts: "carded" (button posted) and "generated"
// (pipeline run). Survives restarts because it's persisted in the store.
const carded = (ts) => `success:carded:${ts}`;
const generated = (ts) => `success:generated:${ts}`;

const markCarded = (store, ts) => store.setMeta(carded(ts), "1");
const isCarded = (store, ts) => store.getMeta(carded(ts)) === "1";
const markGenerated = (store, ts) => store.setMeta(generated(ts), "1");
const isGenerated = (store, ts) => store.getMeta(generated(ts)) === "1";

module.exports = { markCarded, isCarded, markGenerated, isGenerated };

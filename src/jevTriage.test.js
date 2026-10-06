const test = require("node:test");
const assert = require("node:assert");
const T = require("./jevTriage");

const clean = { spam: false, score: 1, reasons: ["link + very short body"] };
const flagged = { spam: true, score: 3, reasons: ["marketing/solicitation language"] };

test("spam: Jev adds a confident flag the rules missed, never over an agent's Not spam", () => {
  assert.deepEqual(T.applyJev(clean, { spamP: 0.96, type: "general", typeConfidence: 0.8 }).verdict, { spam: true, score: 4, reasons: ["link + very short body", "Jev: 96% likely spam"] });
  assert.equal(T.applyJev(clean, { spamP: 0.7, type: "general", typeConfidence: 0.8 }).verdict.spam, false);
  assert.equal(T.applyJev({ ...clean, ham: true }, { spamP: 0.99, type: "general", typeConfidence: 0.8 }).verdict.spam, false);
});

test("spam: when Jev doubts a rule flag it says so, and the flag stays", () => {
  const v = T.applyJev(flagged, { spamP: 0.03, type: "feasibility", typeConfidence: 0.9 }).verdict;
  assert.equal(v.spam, true);
  assert.equal(v.reasons[1], "Jev disagrees: only 3% likely spam, check before closing");
});

test("type: Jev's when confident, else none (the keyword sorter decides)", () => {
  assert.equal(T.applyJev(clean, { spamP: 0.01, type: "bug", typeConfidence: 0.84 }).type, "bug");
  assert.equal(T.applyJev(clean, { spamP: 0.01, type: "bug", typeConfidence: 0.4 }).type, null);
  assert.equal(T.applyJev(clean, null).type, null);
  const meta = { "jev:1": JSON.stringify({ type: "feature", typeConfidence: 0.9 }), "jev:2": JSON.stringify({ type: "bug", typeConfidence: 0.3 }) };
  const store = { getMeta: (k) => meta[k] };
  assert.deepEqual([T.storedType(store, "1"), T.storedType(store, "2"), T.storedType(store, "3")], ["feature", null, null]);
});

const memStore = () => { const m = {}; return { m, getMeta: (k) => m[k] ?? null, setMeta: (k, v) => { m[k] = v; } }; };
const withKey = async (fn) => { const saved = process.env.JEV_API_KEY; process.env.JEV_API_KEY = "jv_live_test"; try { await fn(); } finally { if (saved === undefined) delete process.env.JEV_API_KEY; else process.env.JEV_API_KEY = saved; } };

test("triage: one call per ticket, stored; sets a confident type; off without a key", async () => {
  await withKey(async () => {
    const store = memStore();
    let calls = 0;
    const judge = async () => (calls++, { spamP: 0.95, type: "feasibility", typeConfidence: 0.7, typeProbs: {} });
    const t = { id: "9", subject: "Collab?" };
    const v = await T.triage(t, clean, { store, judge });
    assert.equal(v.spam, true);
    assert.equal(t.type, "feasibility");
    assert.equal(JSON.parse(store.m["jev:9"]).spamP, 0.95);
    assert.equal(t._case, null); // no case asked
    await T.triage({ id: "9" }, clean, { store, judge });
    assert.equal(calls, 1);
    assert.deepEqual(await T.triage({ id: "10" }, clean, { store, judge: async () => null }), clean);
  });
  const saved = process.env.JEV_API_KEY; delete process.env.JEV_API_KEY;
  assert.equal(await T.triage({ id: "11" }, clean, { judge: async () => { throw new Error("should not be called"); } }), clean);
  if (saved !== undefined) process.env.JEV_API_KEY = saved;
});

test("thank-you: both must agree; no second opinion leaves the filter's answer", async () => {
  const saved = process.env.JEV_API_KEY;
  process.env.JEV_API_KEY = "jv_live_test";
  const ty = { match: true, reason: "thanks only", text: "Thanks for the update!" };
  assert.deepEqual(await T.secondOpinion(ty, "Thanks for the update!", { probability: async () => 0.97 }), { ...ty, second: 0.97 });
  assert.deepEqual(await T.secondOpinion(ty, "x", { probability: async () => 0.4 }), { match: false, reason: "second opinion: only 40% a thank-you", second: 0.4 });
  assert.deepEqual(await T.secondOpinion(ty, "x", { probability: async () => null }), ty);
  const no = { match: false, reason: 'contains "?"' };
  assert.equal(await T.secondOpinion(no, "x", { probability: async () => { throw new Error("should not be called"); } }), no);
  const store = memStore();
  let calls = 0;
  const probability = async () => (calls++, 0.2);
  await T.secondOpinion(ty, "x", { store, emailId: "e1", probability });
  const again = await T.secondOpinion(ty, "x", { store, emailId: "e1", probability });
  assert.equal(calls, 1);
  assert.equal(again.match, false);
  if (saved === undefined) delete process.env.JEV_API_KEY; else process.env.JEV_API_KEY = saved;
});

test("common case: set on the ticket at triage and read back for the draft", async () => {
  await withKey(async () => {
    const store = memStore();
    const t = { id: "12" };
    await T.triage(t, clean, { store, judge: async () => ({ spamP: 0.05, type: "general", typeConfidence: 0.9, caseId: "cancel", caseConfidence: 0.86 }) });
    assert.equal(t._case.id, "cancel");
    assert.equal(T.storedCase(store, "12").name, "Cancel subscription or trial");
    assert.equal(T.storedCase(store, "13"), null);
  });
});

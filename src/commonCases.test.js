const test = require("node:test");
const assert = require("node:assert");
const C = require("./commonCases");

test("cases: unique ids, each with a match line, checks and an answer; Jev also gets 'none'", () => {
  const ids = C.CASES.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const c of C.CASES) assert.ok(c.match && c.check.length && c.answer.length, c.id);
  assert.deepEqual(Object.keys(C.criteria()), [...ids, "none"]);
});

test("caseFor: only a confident, known case; 'none' is no case", () => {
  assert.equal(C.caseFor({ caseId: "refund", caseConfidence: 0.9 }).name, "Refund request or disputed charge");
  assert.equal(C.caseFor({ caseId: "refund", caseConfidence: 0.5 }), null);
  assert.equal(C.caseFor({ caseId: "none", caseConfidence: 0.99 }), null);
  assert.equal(C.caseFor({ caseId: "made-up", caseConfidence: 0.99 }), null);
  assert.equal(C.caseFor({ spamP: 0.1 }), null);
  assert.equal(C.caseFor(null), null);
});

test("card note and draft playbook", () => {
  const c = C.caseFor({ caseId: "zoom-import", caseConfidence: 0.93 });
  assert.match(C.cardNote(c), /^📋 \*Common case:\* Zoom recordings not importing \(Jev 93%\)\. Check first: .*SRCH-7660/);
  const p = C.playbook(c);
  assert.match(p, /^== COMMON CASE \(Jev, 93% sure\): Zoom recordings not importing ==/);
  assert.match(p, /if the ticket is different, ignore it/);
  assert.match(p, /\nAnswer:\n- Manual Sync/);
});

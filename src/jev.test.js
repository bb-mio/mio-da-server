const test = require("node:test");
const assert = require("node:assert");
const J = require("./jev");

test("redact: no email, phone or long number leaves; links keep only their host", () => {
  const r = J.redact("Hi, I'm Jane (jane.doe+hub@gmail.com), call me on +1 (416) 555-0199. Order 4111 1111 1111 1111. See https://evil.example.com/login?x=1 [image: Screenshot.png] thanks");
  assert.equal(r, "Hi, I'm Jane ([email]), call me on [number]. Order [number]. See https://evil.example.com/… thanks");
  assert.equal(J.redact("x".repeat(50), 10).length, 10);
});

test("ticket state: sender domain only, redacted subject and body", () => {
  const s = J.ticketState({ senderEmail: "Stu@Stu.me", subject: "Re: call 416-555-0199", body: "My email is a@b.co" });
  assert.equal(s, "Sender domain: stu.me\nSubject: Re: call [number]\n\nMy email is [email]");
});

test("answers: spam probability and the type with its own probability", () => {
  assert.deepEqual(J.readTicket({ spam: { type: "noul", noul: 0.97 }, type: { type: "choice", choice: "general", confidence: 1, probabilities: { general: 0.82, bug: 0.1, feature: 0.05, feasibility: 0.03 } } }),
    { spamP: 0.97, type: "general", typeConfidence: 0.82, typeProbs: { general: 0.82, bug: 0.1, feature: 0.05, feasibility: 0.03 } });
  assert.equal(J.readTicket(null), null);
  assert.equal(J.readTicket({ spam: { noul: 0.1 } }), null);
  const withCase = J.readTicket({ spam: { noul: 0.1 }, type: { choice: "general", probabilities: { general: 0.9 } }, case: { choice: "refund", probabilities: { refund: 0.88, none: 0.1 } } });
  assert.deepEqual([withCase.caseId, withCase.caseConfidence], ["refund", 0.88]);
});

test("calls: off without a key; the key goes only in the header; 402 and errors return null", async () => {
  const saved = process.env.JEV_API_KEY;
  delete process.env.JEV_API_KEY;
  assert.equal(await J.judgeTicket({ subject: "x" }), null);
  process.env.JEV_API_KEY = "jv_live_test";
  let seen;
  const ok = async (url, init) => { seen = { url, init }; return { ok: true, status: 200, json: async () => ({ answers: { spam: { noul: 0.02 }, type: { choice: "bug", probabilities: { bug: 0.9 } } } }) }; };
  assert.deepEqual(await J.judgeTicket({ subject: "Videos won't play", body: "since iOS 27" }, { fetchImpl: ok }), { spamP: 0.02, type: "bug", typeConfidence: 0.9, typeProbs: { bug: 0.9 } });
  assert.equal(seen.init.headers.Authorization, "Bearer jv_live_test");
  assert.ok(!seen.init.body.includes("jv_live_test"));
  const body = JSON.parse(seen.init.body);
  assert.deepEqual(Object.keys(body.questions), ["spam", "type", "case"]);
  assert.ok("none" in body.questions.case.criteria);
  const logs = [];
  assert.equal(await J.judgeTicket({ subject: "x" }, { fetchImpl: async () => ({ ok: false, status: 402, text: async () => "" }), log: (m) => logs.push(m) }), null);
  assert.match(logs[0], /balance is empty/);
  assert.equal(await J.thankYouProbability("Thanks!", { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ answers: { thanks: { noul: 0.96 } } }) }) }), 0.96);
  if (saved === undefined) delete process.env.JEV_API_KEY; else process.env.JEV_API_KEY = saved;
});

test("spend guard: past JEV_DAILY_MAX calls a day, no call goes out and it is logged once", async () => {
  const saved = { key: process.env.JEV_API_KEY, max: process.env.JEV_DAILY_MAX };
  process.env.JEV_API_KEY = "jv_live_test"; process.env.JEV_DAILY_MAX = "2";
  J.spend.day = ""; // a fresh day
  let calls = 0;
  const fetchImpl = async () => (calls++, { ok: true, status: 200, json: async () => ({ answers: { thanks: { noul: 0.9 } } }) });
  const logs = [];
  for (let i = 0; i < 4; i++) await J.thankYouProbability("Thanks!", { fetchImpl, log: (m) => logs.push(m) });
  assert.equal(calls, 2);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /daily cap of 2 calls/);
  J.spend.day = "1999-01-01"; // the next day resets
  assert.equal(await J.thankYouProbability("Thanks!", { fetchImpl }), 0.9);
  for (const [k, v] of [["JEV_API_KEY", saved.key], ["JEV_DAILY_MAX", saved.max]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

const test = require("node:test");
const assert = require("node:assert");
const { bfLine } = require("./blackFriday");
const paying = { self: { found: true, status: "active", plan: "Grow monthly, $119/mo" } };
const free = { self: { found: true, status: "active", plan: "Free (Creator) monthly" } };
const gone = { self: { found: true, status: "cancelled", plan: "Start monthly", possible: [{ email: "x@icloud.com" }] } };
const nobody = { self: { found: false } };

test("sneak peek replies: paying goes to Karleigh; everyone else stays open until verified", () => {
  const t = { subject: "Re: The one thing I'd do differently", body: "SNEAKPEEK please!" };
  assert.match(bfLine(t, paying), /^🖤 \*Black Friday sneak peek reply from a paying customer\* \(Grow monthly, \$119\/mo\): assign to \*Karleigh\* \(Success\)\. Don't close it\.$/);
  assert.match(bfLine(t, free), /no paid membership\.io plan.*Don't close it until that's verified/);
  assert.match(bfLine(t, gone), /no paid membership\.io plan.*A possible other account is listed/);
  assert.match(bfLine(t, nobody), /no paid membership\.io plan/);
  assert.match(bfLine(t, null), /couldn't be checked yet/);
  assert.match(bfLine({ subject: "sneak peek", body: "" }, { self: { found: true, status: "in_trial", plan: "Grow" } }), /on a trial, not paying yet/);
});

test("other Black Friday questions: only customers on a plan are flagged, for Success", () => {
  assert.match(bfLine({ subject: "Black Friday deal?", body: "Is there a BF upgrade?" }, paying), /^🖤 \*Black Friday question from a customer on a plan\* \(Grow monthly, \$119\/mo\): pass to \*Karleigh\* \(Success\)\.$/);
  assert.equal(bfLine({ subject: "Black Friday deal?", body: "" }, nobody), "");
  assert.equal(bfLine({ subject: "Can't log in", body: "help" }, paying), "");
});

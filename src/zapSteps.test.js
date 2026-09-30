const test = require("node:test");
const assert = require("node:assert");
const { VERBS, splitArgs, parsePlan, recordNames, recordData, dataOut } = require("./zapSteps");

test("args: quoted names stay whole", () => {
  assert.deepEqual(splitArgs('app "Google Sheets" "New Spreadsheet Row"'), ["app", "Google Sheets", "New Spreadsheet Row"]);
  assert.deepEqual(splitArgs(`account 'team+scraper@membership.io'`), ["account", "team+scraper@membership.io"]);
  assert.deepEqual(splitArgs('choose "Spreadsheet" "Test Sheet for Support Agent (Do not delete)"'), ["choose", "Spreadsheet", "Test Sheet for Support Agent (Do not delete)"]);
  assert.deepEqual(splitArgs('map "Email" "Email address"'), ["map", "Email", "Email address"]);
  assert.deepEqual(splitArgs('record B'), ["record", "B"]);
  assert.deepEqual(splitArgs('choose "Title" "Say \\"hi\\""'), ["choose", "Title", 'Say "hi"']);
});

test("plan: one move per line; blanks and comments skipped", () => {
  const plan = parsePlan('# trigger\napp "Google Sheets" "New Spreadsheet Row"\n\n  account "team@membership.io"\ncontinue\n');
  assert.deepEqual(plan, [["app", "Google Sheets", "New Spreadsheet Row"], ["account", "team@membership.io"], ["continue"]]);
});

test("every documented verb exists", () => {
  for (const v of ["open", "app", "account", "continue", "choose", "map", "fields", "test", "find-new", "record", "use-record", "retest"]) assert.equal(typeof VERBS[v], "function", v);
});

// Page text as Zapier's editor rendered it on 2026-09-30 (Zap 381970071).
const TRIGGER = "Setup\nConfigure\nTest\nWe found records in your Google Sheets account.\nFind new records\nSpreadsheet Row C\noriginal record pulled on Sep 30, 2026\nSpreadsheet Row B\noriginal record pulled on Sep 30, 2026\nSpreadsheet Row A\noriginal record pulled on Sep 30, 2026\nContinue with selected record\nver. v2026-09-30t16:22-0e15abb9\n\nUntitled Zap | Zapier\n\nRow ID\n3\nEmail address\nteam+zaptest-l2@membership.io\nName\nZap Test L2\nPlacement\nLevel 2 Placement\nEdit";
const STEP = "Setup\nConfigure\nTest\nSend Audience to Membership.io\nA Audience was sent to Membership.io about in 0 seconds\nData in\nData out\nID\n549911773\nTeam Id\n86888\nEmail\nteam+zaptest-all@membership.io\nTags\n1\nAll Levels Passed\nEdit\nRetest step";

test("reading results: sample records, the selected record, and a step's data out", () => {
  assert.deepEqual(recordNames(TRIGGER), ["Spreadsheet Row C", "Spreadsheet Row B", "Spreadsheet Row A"]);
  assert.match(recordData(TRIGGER), /Email address \| team\+zaptest-l2@membership\.io \| Name \| Zap Test L2 \| Placement \| Level 2 Placement$/);
  assert.equal(dataOut(STEP), "ID | 549911773 | Team Id | 86888 | Email | team+zaptest-all@membership.io | Tags | 1 | All Levels Passed");
  assert.equal(recordNames(STEP).length, 0);
});

test("account refuses Brandon's real accounts before touching the page", async () => {
  await assert.rejects(VERBS.account({}, ["brandon.b@membership.io"]), /refused/);
  await assert.rejects(VERBS.account({}, ["br.boualavong@gmail.com"]), /refused/);
});

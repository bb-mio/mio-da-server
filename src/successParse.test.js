const test = require("node:test");
const assert = require("node:assert");
const { extractTicketUrl } = require("./successParse");

test("pulls TICKET_URL sentinel from claude output", () => {
  const out = "…did the work…\nTICKET_URL=https://app.hubspot.com/contacts/23365482/record/0-5/48143467173\n";
  assert.equal(extractTicketUrl(out), "https://app.hubspot.com/contacts/23365482/record/0-5/48143467173");
});

test("falls back to first hubspot ticket link if no sentinel", () => {
  const out = "see https://app.hubspot.com/contacts/23365482/record/0-5/999 for the draft";
  assert.equal(extractTicketUrl(out), "https://app.hubspot.com/contacts/23365482/record/0-5/999");
});

test("returns null when no url", () => {
  assert.equal(extractTicketUrl("no link here"), null);
});

test("treats TICKET_URL=none as null", () => {
  assert.equal(extractTicketUrl("TICKET_URL=none"), null);
});

test("takes the LAST final-line sentinel, ignoring an earlier narrated one", () => {
  const out = [
    "I'll finish by printing TICKET_URL=https://app.hubspot.com/contacts/1/record/0-5/111 as the last line.",
    "…created the ticket and staged the note…",
    "TICKET_URL=https://app.hubspot.com/contacts/23365482/record/0-5/48143467173",
  ].join("\n");
  assert.equal(extractTicketUrl(out), "https://app.hubspot.com/contacts/23365482/record/0-5/48143467173");
});

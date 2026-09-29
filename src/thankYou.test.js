const test = require("node:test");
const assert = require("node:assert");
const { stripReply, isThankYouOnly } = require("./thankYou");

test("strips quoted history, quoted lines and Sent-from", () => {
  assert.equal(stripReply("Ok all done Marcus, thanks! On Mon, Sep 28, 2026 at 7:45 PM Marcus Cohoon from Membership.io < mobile@membership.io> wrote: > Hi Ginny, > In regard"), "Ok all done Marcus, thanks!");
  assert.equal(stripReply("Great, thanks!\nSent from my iPhone"), "Great, thanks!");
  assert.equal(stripReply("Merci !\n> old text\n> more"), "Merci !");
});

test("Gmail wraps the attribution line across a line break (real structure, 2026-09-29)", () => {
  const real = "Ok all done Sam, thanks!\r\n\r\nOn Mon, Sep 28, 2026 at 7:45 PM Sam Lee from Membership.io <\r\nmobile@membership.io> wrote:\r\n\r\n> Hi Ginny,\r\n>\r\n> In regard to your question";
  assert.equal(stripReply(real), "Ok all done Sam, thanks!");
  assert.equal(isThankYouOnly(real).match, true);
});

test("keeps the sign-off (it can be the thanks) but drops the signature below it", () => {
  assert.equal(stripReply("Thank you so much for your help!\n\nBest,\nSarah\nSarah Smith Coaching\n555-123-4567"), "Thank you so much for your help! Best,");
});

test("closes: pure thank-yous", () => {
  for (const t of [
    "Ok all done Marcus, thanks! On Mon, Sep 28, 2026 at 7:45 PM Marcus Cohoon from Membership.io < mobile@membership.io> wrote: > Hi Ginny", // real
    "Thank you so much for your help!\n\nBest,\nSarah\nSarah Smith Coaching\n555-123-4567",
    "Perfect, that worked. Have a great weekend!",
    "Great, thanks!\nSent from my iPhone",
  ]) assert.equal(isThankYouOnly(t).match, true, t);
});

test("stays open: new details, problems, questions, waiting", () => {
  const cases = [
    ["Thank you for checking this! The last digits on the card are: 2769 Other mail addresses possible are: info@lebenmithunden.eu", "details"], // real
    ["I still have not received a response on this. Please advise. Thank you, Liz Rocker Assistant", "still"],                                 // real
    ["Thanks! Quick question though, how do I add a second admin?", "question"],
    ["Thanks but it's still not working", "but"],
    ["No worries, I'll wait. Thanks", "wait"],
    ["Thanks, I'll try that and let you know", "try"],
    ["", "empty"],
    ["Sounds good.", "no thanks phrase"],
  ];
  for (const [t, why] of cases) assert.equal(isThankYouOnly(t).match, false, `${why}: ${t}`);
});

test("long messages never close", () => {
  const long = "Thanks! " + "word ".repeat(40);
  assert.match(isThankYouOnly(long).reason, /too long/);
});

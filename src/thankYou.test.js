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

test("attribution lines in any language (an address in <>, a date, ending in a colon) cut the quote", () => {
  // Real, 2026-09-30: a Portuguese Gmail reply to a Stu McLaren email.
  assert.equal(stripReply("MASTERMIND\r\n\r\nStu McLaren <stumclaren@stu.me> escreveu em ter., 29/09/2026 às 13:44 :\r\n\r\n> so what's changed?"), "MASTERMIND");
  assert.equal(stripReply("Danke!\n\nAm 29.09.2026 um 13:44 schrieb Stu McLaren <stu@x.de>:\n> hallo"), "Danke!");
  assert.equal(stripReply("Write to <help@membership.io> on the 3rd, please."), "Write to <help@membership.io> on the 3rd, please."); // no colon at the end: not an attribution
});

test("thanks FOR an update is closure; asking for one is not", () => {
  // Real, 2026-10-01 (ticket 45670655092): reply to "a fix for this has been released".
  const doug = "Thanks for the update, Brandon. Crossing my fingers 😊 ~Doug\r\n\r\nFrom: Membership.io <help@membership.io>\r\nSent: Thursday, October 1, 2026 8:23 AM\r\nTo: Doug Lietz";
  assert.equal(isThankYouOnly(doug).match, true);
  for (const t of ["Thank you so much for the quick update!", "Appreciate the update, have a good one"]) assert.equal(isThankYouOnly(t).match, true, t);
  for (const [t, why] of [
    ["Thanks. Any update on this?", "asks for one"],
    ["Thanks for the update, but it's still happening", "still"],
    ["Thanks for the update, waiting for the fix then", "waiting"],
    ["Thanks, please send me an update when it's fixed", "asks for one"],
  ]) assert.equal(isThankYouOnly(t).match, false, `${why}: ${t}`);
});

// Replayed 140 real replies (60 days, 2026-10-01) against what support did next.
test("stays open: accepting an offer or a plan means we still owe something", () => {
  for (const [t, why] of [
    ["I actually would love the one hour. Thank you!", "accepts a paid hour; we booked it"],
    ["Sounds good, thank you.\r\n\r\nOn Fri, Sep 11, 2026 at 5:05 PM Membership.io <help@membership.io> wrote:\r\n> Hello", "agrees while we wait on engineering"],
    ["Sounds great, thanks!", "agrees to a plan"],
    ["Thanks! I'd like to go ahead with that.", "wants it done"],
    ["Thank you, please go ahead.", "asks us to act"],
  ]) assert.equal(isThankYouOnly(t).match, false, `${why}: ${t}`);
});

test("curly apostrophes count: wasn’t / can’t still block", () => {
  const rachel = "OK, thanks Brandon. I wasn’t sure what to do because I can’t operate the\r\napp if there is no app yet.\r\n\r\nAppreciate your help!\r\n\r\n\r\nOn Wed, Sep 23, 2026 at 6:58 AM Membership.io <help@membership.io> wrote:\r\n> Hi";
  assert.equal(isThankYouOnly(rachel).match, false);
});

test("signature blocks are cut, so contact details don't block a real thank-you", () => {
  const ayla = "Appreciate it, thank you!\r\n\r\n*Team AYLA | Adapt Your Life Academy*\r\n\r\nEmail:  academy@adaptyourlife.com <Academy@adaptyourlife.com>\r\nWebsite:  www.adaptyourlifeacademy.com <http://www.Adaptyourlifeacademy.com>\r\n\r\n\r\n\r\nOn Wed, Sep 30, 2026 at 4:44 PM Membership.io <help@membership.io> wrote:\r\n> Hi";
  assert.equal(stripReply(ayla), "Appreciate it, thank you!");
  assert.equal(isThankYouOnly(ayla).match, true);
  assert.equal(stripReply("Thanks so much!\nJane Doe\nPhone: 555 123 4567"), "Thanks so much! Jane Doe");
});

test("a new attachment or detail keeps it open, even once the signature is gone", () => {
  for (const [t, why] of [
    ["You're the best. Thank you! I've attached the export of all contacts with hub access. Thank you again!\n[image: Photo]\nLane Rebelo\nMembership.io Specialist", "attached a file"],
    ["Thanks! Here is the screenshot you asked for", "screenshot"],
    ["Thank you! Here's the screen recording", "recording"],
    ["Thanks!\nhttps://www.loom.com/share/abc123", "a recording below the thanks is not a signature"],
    ["Thanks!\nhttps://app.membership.io/hubs/3mVN9oMRD7/", "a link into the app"],
  ]) assert.equal(isThankYouOnly(t).match, false, `${why}: ${t}`);
  assert.equal(isThankYouOnly("Thanks!\n\nSarah Smith\nFitness Reset\nfitnessreset.com\n555-123-4567").match, true); // a plain signature still goes
});

test("an inline image is content, not a signature (real, 2026-09-16)", () => {
  const rachel = "Thank you for getting back to me, Brandon!\r\n\r\nI am stuck on this page:\r\n\r\n[image: Screenshot 2026-09-16 at 10.28.31 AM.png]\r\n\r\nWhat do I upload here?\r\n\r\nAnd do I need to assign testers?\r\n\r\nThank you for your help with this,\r\nRachel\r\n\r\n\r\nOn Wed, Sep 16, 2026 at 8:30 AM Membership.io <help@membership.io> wrote:\r\n> Hi Rachel,";
  assert.equal(isThankYouOnly(rachel).match, false);
  assert.equal(isThankYouOnly("Thanks!\n[image: image.png]").match, false);
  // A long bold signature ("*--*" then credentials and links) is cut: real, 2026-10-01.
  const lori = "Remshar,\r\n\r\nWhew! Thanks!\r\n\r\nLori\r\n\r\n\r\n*--*\r\n*2024 Insightful Accountant Top 50 International ProAdvisor. *\r\nWebsite:                       www.lorikaitken.com\r\n*https://g.page/r/abc/review*";
  assert.equal(isThankYouOnly(lori).match, true);
});

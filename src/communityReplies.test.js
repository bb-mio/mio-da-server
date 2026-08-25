// Threaded replies: the mirror used to snapshot TOP-LEVEL comments only, so a
// staff answer nested under a member's comment (Karleigh -> Karen, post
// aBP8oXVrOQ, 2026-08-12) never reached Slack at all.
const test = require("node:test");
const assert = require("node:assert");
const { formatComment, handleCommunityEvent } = require("./community");
const { newEventsFrom } = require("./poller");

const seenNone = { has: () => false };

// The card now posts under the member's own name + avatar, so repeating the
// author in the body is noise. Header line carries the relationship + id only.
test("a threaded reply leads with who it answers, and its own id", () => {
  const text = formatComment({
    author: "Karleigh @ Membership.io",
    body: "We build out a Hub together from scratch live on the call :)",
    createdAt: "2026-08-12T14:08:00.000Z",
    commentId: 832768,
    parentAuthor: "Karen Monroe",
    parentId: 832767,
    parentHash: "ael3PxKNAV",
  });
  assert.match(text, /^Replying to \*Karen Monroe\*/m, "leads with the relationship");
  // The PARENT's id, not this message's: it is what ties the reply back to the
  // comment it answers, which is the whole point of showing an id at all.
  assert.match(text, /comment ID `832767`/, "must show the parent's id");
  assert.ok(!/832768/.test(text), "its own id here would link to nothing");
  assert.ok(!/Reply from/.test(text), "the bot username already says who wrote it");
});

// The one mirror message stands in for the old separate "replied to your comment"
// alert, so it has to carry the ping itself when the reply is to a watched agent.
test("a reply to a WATCHED agent @mentions them", () => {
  const watchMap = { "555": "U0AGENT" };
  const text = formatComment({
    author: "Ginny Gane", body: "Thanks, that's perfect!",
    commentId: 846560, parentAuthor: "Brandon B", parentId: 846559, parentAudienceId: "555",
  }, Date.now(), watchMap);
  assert.match(text, /^Replying to <@U0AGENT>/m, "watched agent is @mentioned, not plain-named");
  assert.ok(!/\*Brandon B\*/.test(text), "no plain name when we can ping");
  assert.match(text, /comment ID `846559`/, "still shows the parent id");
});

test("a reply to a non-watched member keeps the plain name", () => {
  const text = formatComment({
    author: "X", body: "hi", commentId: 2, parentAuthor: "Some Member", parentId: 1, parentAudienceId: "999",
  }, Date.now(), { "555": "U0AGENT" });
  assert.match(text, /^Replying to \*Some Member\*/m);
});

test("a top-level comment reads as a new reply with its id", () => {
  const text = formatComment({ author: "Karen Monroe", body: "what is Live Members area?", createdAt: "2026-08-12T14:05:40.000Z", commentId: 832767 });
  assert.match(text, /^New Reply/m);
  // Its own id — so a later "Replying to … comment ID 832767" visibly matches it.
  assert.match(text, /comment ID `832767`/);
  assert.ok(!/Reply from/.test(text), "author is shown by the bot identity, not the body");
  assert.ok(!/Replying to/.test(text), "top-level comments must not claim a parent");
});

test("the date reads as Month Day, Year then time", () => {
  const text = formatComment({ author: "K", body: "x", createdAt: "2026-08-12T14:07:31.000Z", commentId: 1 });
  assert.match(text, /August 12, 2026/, "long month/day/year, not 2026-08-12");
  assert.match(text, /10:07 AM EDT/);
});

test("poller emits replies as comment events carrying parent attribution", () => {
  const snapshot = {
    posts: [{ hash: "aBP8oXVrOQ", title: "New week", authorName: "Karleigh", bodyText: "..." }],
    comments: {
      aBP8oXVrOQ: [
        { id: "ael3PxKNAV", numericId: 832767, authorName: "Karen Monroe", bodyText: "what is Live Members area?" },
        { id: "zzTOPreply1", authorName: "Karleigh @ Membership.io", bodyText: "we build it live",
          isModerator: true, parentHash: "ael3PxKNAV", parentId: 832767, parentAuthor: "Karen Monroe" },
      ],
    },
  };
  const events = newEventsFrom(snapshot, seenNone);
  const reply = events.find((e) => e.id === "zzTOPreply1");
  assert.ok(reply, "the threaded reply must be emitted as an event");
  assert.strictEqual(reply.type, "comment");
  assert.strictEqual(reply.parentAuthor, "Karen Monroe");
  assert.strictEqual(reply.parentId, 832767);
});

test("a staff reply nested under a comment still marks the thread answered", async () => {
  const posted = [];
  const reacted = [];
  const slack = {
    post: async (m) => { posted.push(m); return { ts: "111.222" }; },
    react: async (r) => { reacted.push(r); },
  };
  const store = { get: () => "111.222", set: () => {}, has: () => false, setMeta: () => {} };
  await handleCommunityEvent({
    type: "comment", id: "zzTOPreply1", postId: "aBP8oXVrOQ", author: "Karleigh @ Membership.io",
    body: "we build it live", isModerator: true, parentAuthor: "Karen Monroe", parentId: 832767,
  }, { slack, store });
  assert.match(posted[0].text, /Replying to \*Karen Monroe\*/);
  assert.strictEqual(reacted.length, 1, "a staff reply is still an answer -> ✅ on the parent thread");
});

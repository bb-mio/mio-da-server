// Per-message identity: community cards and replies post under the member's own
// name + avatar, so the channel reads like the community thread it mirrors.
const test = require("node:test");
const assert = require("node:assert");
const { handleCommunityEvent, identityFor, DEFAULT_AVATAR } = require("./community");

function fakeSlack() {
  const posted = [];
  return {
    posted,
    post: async (m) => { posted.push(m); return { ts: "111.222" }; },
    react: async () => {},
  };
}
const store = () => ({ get: () => "111.222", set: () => {}, has: () => false, setMeta: () => {} });

test("a member with a photo posts under their own name and avatar", () => {
  const id = identityFor({ author: "Karleigh @ Membership.io", authorPhoto: "https://cdn.membership.io/1/x.jpg" });
  assert.strictEqual(id.username, "Karleigh @ Membership.io");
  assert.strictEqual(id.icon_url, "https://cdn.membership.io/1/x.jpg");
});

test("a photo URL containing a space is encoded (the CDN really serves these)", () => {
  const id = identityFor({ author: "K", authorPhoto: "https://cdn.membership.io/4230903/conversions/Screenshot 9.26.15 AM-audience_photo_optimized.jpg" });
  assert.ok(!/ /.test(id.icon_url), "a raw space would be rejected by Slack");
  assert.match(id.icon_url, /Screenshot%209\.26\.15%20AM/);
});

test("an already-encoded URL is not double-encoded", () => {
  const id = identityFor({ author: "K", authorPhoto: "https://cdn.membership.io/a%20b.jpg" });
  assert.strictEqual(id.icon_url, "https://cdn.membership.io/a%20b.jpg");
});

test("a member with NO photo falls back to the placeholder, not the app icon", () => {
  const id = identityFor({ author: "Karen Monroe", authorPhoto: null });
  assert.strictEqual(id.icon_url, DEFAULT_AVATAR);
  assert.strictEqual(id.username, "Karen Monroe");
});

test("a threaded reply posts as the REPLIER, not the parent author", async () => {
  const slack = fakeSlack();
  await handleCommunityEvent({
    type: "comment", id: "r1", postId: "p1", author: "Karleigh @ Membership.io",
    authorPhoto: "https://cdn.membership.io/k.jpg", body: "we build it live",
    parentAuthor: "Karen Monroe", parentId: 832767, isModerator: true,
  }, { slack, store: store() });
  assert.strictEqual(slack.posted[0].asUser.username, "Karleigh @ Membership.io");
  assert.strictEqual(slack.posted[0].asUser.icon_url, "https://cdn.membership.io/k.jpg");
  assert.match(slack.posted[0].text, /Replying to \*Karen Monroe\*/);
});

test("a new post card carries the post author's identity", async () => {
  const slack = fakeSlack();
  const st = { ...store(), get: () => null };
  await handleCommunityEvent({
    type: "post", id: "p9", title: "New week", author: "Karleigh @ Membership.io",
    authorPhoto: "https://cdn.membership.io/k.jpg", body: "let's build",
  }, { slack, store: st });
  assert.strictEqual(slack.posted[0].asUser.username, "Karleigh @ Membership.io");
  assert.strictEqual(slack.posted[0].asUser.icon_url, "https://cdn.membership.io/k.jpg");
});

// Pure diff: given the current community snapshot and what we've already seen,
// produce the post/comment events that handleCommunityEvent consumes. Posts are
// emitted before comments so a new post's thread exists before its replies.
//
// current: { posts: [{hash,title,bodyText,authorName}], comments: {[postHash]: [{id,bodyText,authorName}]} }
// seen:    { has(kind, id) -> boolean }   // kind is "post" | "comment"

function newEventsFrom(current, seen) {
  const events = [];

  for (const p of current.posts || []) {
    if (!seen.has("post", p.hash)) {
      events.push({
        type: "post", id: p.hash, title: p.title, author: p.authorName, body: p.bodyText,
        spaceName: p.spaceName, createdAt: p.createdAt, url: p.url, authorHash: p.authorHash, categoryId: p.categoryId,
        authorPhoto: p.authorPhoto || null,
      });
    }
  }

  for (const [postHash, list] of Object.entries(current.comments || {})) {
    for (const c of list || []) {
      if (!seen.has("comment", c.id)) {
        events.push({
          type: "comment", id: c.id, postId: postHash, author: c.authorName, body: c.bodyText,
          createdAt: c.createdAt, isModerator: c.isModerator, authorPhoto: c.authorPhoto || null,
          // The comment's OWN numeric id — what the card displays and what an
          // agent quotes back. `id` is the hash, which is not human-friendly.
          commentId: c.numericId || null,
          // Present only on threaded replies (buildSnapshot stamps them); a
          // top-level comment leaves these undefined and renders as before.
          parentHash: c.parentHash || null, parentId: c.parentId || null, parentAuthor: c.parentAuthor || null,
          // The parent comment author's community audience id — lets the mirror
          // @mention them (via the watch map) when the reply is to a watched agent.
          parentAudienceId: c.parentAudienceId != null ? c.parentAudienceId : null,
        });
      }
    }
  }

  return events;
}

module.exports = { newEventsFrom };

// Community reply/mention alert pipeline.
//
// Two inputs, one output:
//   • Pusher push  -> onNotification()  (real time, covers the whole hub)
//   • Poll backstop -> pollOnce()       (re-scans the mirrored categories from the
//                                        snapshot the community poll already took,
//                                        so a socket outage self-heals)
// Output: a threaded Slack message under the community post's card, @mentioning
// the staff member, plus a 12h / 24h business-hours SLA ping if nothing comes back.

const watch = require("./communityWatch");
const { buildCommunityMessage } = require("./community");

const DAY_MS = 86400000;

function createAlertPipeline({
  scraper, slack, store, watchMap, log = console.log, maxAgeHours = 48,
  questionCategoryIds = [], supportMention = "", questionFirstHours = 2, questionBreachHours = 24,
  mentionGraceMs = 4000, directory = null,
} = {}) {
  const targetHash = (a) => a.replyHash || a.commentHash;
  const isStaff = (c) => watchMap[String(c.audienceId)] !== undefined || !!c.isModerator;

  // The post's Slack thread. Alerts can land on posts outside the mirrored
  // categories (VIP Room, Bootcamp…), which have no card yet — post one.
  async function ensureThread(postHash) {
    const existing = store.get("community", postHash);
    if (existing) return existing;
    let post = null;
    try { post = await scraper.fetchDiscussion(postHash); } catch (e) { log(`alert: discussion ${postHash} fetch failed (${e.message})`); }
    if (post && store.setMeta && post.bodyText) store.setMeta(`cbody:${postHash}`, post.bodyText);
    const msg = post
      ? buildCommunityMessage({
          id: postHash, title: post.title, author: post.authorName, body: post.bodyText,
          authorEmail: directory ? await directory.emailFor(post.authorHash) : null,
          spaceName: post.spaceName, createdAt: post.createdAt, url: post.url,
        })
      : { text: `📝 Community post \`${postHash}\`` };
    const { ts } = await slack.post(msg);
    store.set("community", postHash, ts);
    store.mark("post", postHash); // don't also mirror it as a "new post" later
    return ts;
  }

  // A Pusher/notification alert knows the hashes but not the text — fill in the
  // author and body from the API so the Slack message is readable on its own.
  async function hydrate(alert) {
    if (alert.body && alert.actorName) return alert;
    try {
      if (alert.commentHash) {
        const replies = await scraper.fetchReplies(alert.commentHash);
        const match = alert.replyHash
          ? replies.find((r) => r.hash === alert.replyHash)
          : replies.filter((r) => !alert.actorId || r.audienceId === alert.actorId).pop();
        if (match) {
          alert.body = alert.body || match.bodyText;
          alert.actorName = alert.actorName || match.authorName;
          alert.actorHash = alert.actorHash || match.audienceHash;
          alert.replyHash = alert.replyHash || match.hash;
          alert.createdAt = alert.createdAt || match.createdAt;
          return alert;
        }
      }
      // Not a reply — a mention sitting in a top-level comment.
      const comments = await scraper.fetchComments(alert.postHash);
      const c = comments.find((x) => x.hash === alert.commentHash);
      if (c) {
        alert.body = alert.body || c.bodyText;
        alert.actorName = alert.actorName || c.authorName;
        alert.actorHash = alert.actorHash || c.audienceHash;
        alert.createdAt = alert.createdAt || c.createdAt;
      }
    } catch (e) {
      log(`alert hydrate failed for ${alert.id}: ${e.message}`);
    }
    return alert;
  }

  // One member action can reach us up to four ways: a "reply" notification, a
  // "mention" notification, and the backstop's own view of each. They disagree on
  // the hash they carry — the reply notification's action_url has only
  // `?comment=<parent>` while the mention's has `&reply=<reply>` — so keying on
  // that would only unify them after an API hydrate.
  //
  // What all four DO agree on: the parent comment, who acted, and who we're
  // telling. That triple is the identity of the event.
  // `kind` is deliberately absent: replying to you AND @mentioning you in the
  // same breath is one event, not two pings.
  const dedupeKey = (a) => {
    if (a.commentHash && a.actorId) return `${a.commentHash}:${a.actorId}:${a.slackId}`;
    return targetHash(a) ? `${targetHash(a)}:${a.slackId}` : null;
  };

  // Emits run one at a time. Pusher delivers the reply and mention events
  // milliseconds apart, so without this both could pass the dedupe check before
  // either records itself — the classic check-then-act race.
  let chain = Promise.resolve();
  function serialize(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  }

  const emit = (alert, opts) => serialize(() => doEmit(alert, opts));

  async function doEmit(alert, { verify = false } = {}) {
    if (!alert || !alert.id || store.getAlert(alert.id)) return false;
    const before = dedupeKey(alert);
    if (before && store.has("calert", before)) return false;

    // Age guard: on first run (or after long downtime) the backlog is recorded as
    // already-handled instead of dumped into Slack.
    const age = alert.createdAt ? Date.now() - new Date(alert.createdAt).getTime() : 0;
    if (age > maxAgeHours * 3600000) {
      store.addAlert({ ...alert, resolvedAt: new Date().toISOString() });
      if (before) store.mark("calert", before);
      return false;
    }

    await hydrate(alert);
    // hydrate can resolve the reply hash the notification path didn't know yet.
    const key = dedupeKey(alert);
    if (key && key !== before && store.has("calert", key)) return false;

    // The backstop can surface a reply we already dealt with (first run, or an
    // answer typed between polls). Don't page someone about a closed loop.
    if (verify && await isResolved(alert)) {
      store.addAlert({ ...alert, resolvedAt: new Date().toISOString() });
      if (key) store.mark("calert", key);
      return false;
    }

    if (directory && !alert.actorEmail) {
      alert.actorEmail = await directory.emailFor(alert.actorHash || alert.actorId);
    }
    const threadTs = await ensureThread(alert.postHash);
    // A REPLY is already surfaced by the avatar mirror, which now @mentions the
    // agent — so don't double-post the "replied to your comment" alert (Brandon,
    // 2026-08-25). Still REGISTER it so the 12h/24h unanswered nudge + ✅ tracking
    // keep working (they anchor on the post card thread, not on an alert message).
    // A @mention has no mirror equivalent, so those still post.
    let alertTs = null;
    if (alert.kind !== "reply") {
      ({ ts: alertTs } = await slack.post({ text: watch.alertText(alert), thread_ts: threadTs }));
    }
    store.addAlert({ ...alert, threadTs, alertTs });
    if (key) store.mark("calert", key);
    log(`community alert: ${alert.kind} for ${alert.slackId} on ${alert.postHash}${alert.kind === "reply" ? " (mirrored, not alerted)" : ""}`);
    return true;
  }

  // Real-time path. A member who replies to your comment AND @mentions you in it
  // fires BOTH a "reply" and a "mention" notification. "replied to your comment"
  // is the more useful of the two, so hold mentions briefly and let the sibling
  // reply claim the shared dedupe key first. Set COMMUNITY_MENTION_GRACE_MS=0 to
  // treat them as independent again.
  async function onNotification(payload, audienceId) {
    const alert = watch.classifyNotification(payload, watchMap, audienceId);
    if (!alert) return false;
    if (alert.kind === "mention" && mentionGraceMs > 0) {
      await new Promise((r) => setTimeout(r, mentionGraceMs));
    }
    return emit(alert);
  }

  // Has anyone ON THE TEAM answered this post? Another community member chiming
  // in doesn't count. A staff answer is usually a top-level comment (free — it's
  // in the snapshot); only if there isn't one do we pay for the reply lookups.
  async function questionAnswered(comments) {
    if ((comments || []).some(isStaff)) return true;
    for (const c of comments || []) {
      try {
        if ((await scraper.fetchReplies(c.hash)).some(isStaff)) return true;
      } catch (e) {
        log(`question scan: replies for ${c.hash} failed (${e.message})`);
      }
    }
    return false;
  }

  // Chase "Your Questions" posts the team hasn't replied to: 2 business hours,
  // end of that day, then a 24-business-hour breach. Pings @miosupport (the whole
  // group) in the post's own Slack thread, not an individual.
  async function sweepUnansweredQuestions(snapshot, now) {
    if (!questionCategoryIds.length || !supportMention) return 0;
    let pinged = 0;
    const opts = { firstHours: questionFirstHours, breachHours: questionBreachHours };

    for (const post of (snapshot && snapshot.posts) || []) {
      if (!questionCategoryIds.includes(Number(post.categoryId))) continue;
      const id = `post:${post.hash}`;
      // Terminal states are recorded in the never-pruned `seen` set, not just in
      // community_alerts: that table is pruned by EVENT date, so a month-old post
      // still inside the scan window would otherwise be re-opened every poll.
      const settle = () => store.mark("cquestion", post.hash);
      if (store.has("cquestion", post.hash)) continue;
      const known = store.getAlert(id);
      if (known && known.resolvedAt) { settle(); continue; }

      // A post the team itself wrote isn't an unanswered question.
      const comments = (snapshot.comments || {})[post.hash] || [];
      if (post.authorIsStaff) { store.addAlert({ id, kind: "unanswered", postHash: post.hash, createdAt: post.createdAt, resolvedAt: new Date().toISOString() }); settle(); continue; }

      const stage = watch.questionStage(post.createdAt, now, opts);
      if (!known) {
        // Age guard, same as replies: pre-existing backlog is recorded closed
        // rather than dumped into Slack on first run.
        const age = post.createdAt ? Date.now() - new Date(post.createdAt).getTime() : 0;
        if (age > maxAgeHours * 3600000) {
          store.addAlert({ id, kind: "unanswered", postHash: post.hash, createdAt: post.createdAt, resolvedAt: new Date().toISOString() });
          settle();
          continue;
        }
        if (!stage) continue; // still inside the first window — nothing to record yet
      }
      if (stage <= (known ? known.pinged || 0 : 0)) continue;

      if (await questionAnswered(comments)) {
        store.addAlert({ id, kind: "unanswered", postHash: post.hash, createdAt: post.createdAt });
        // Only tick posts we actually chased — otherwise every answered post in
        // the window would sprout a checkmark.
        if (known && known.pinged) await markHandled({ threadTs: known.threadTs });
        store.resolveAlert(id);
        settle();
        continue;
      }

      const threadTs = (known && known.threadTs) || await ensureThread(post.hash);
      await slack.post({ text: watch.unansweredPostText(post, stage, supportMention, opts), thread_ts: threadTs });
      store.addAlert({ id, kind: "unanswered", postHash: post.hash, createdAt: post.createdAt, threadTs, title: post.title, url: post.url });
      store.setAlertPing(id, stage);
      pinged++;
      log(`community question stage ${stage} ping on ${post.hash} (${String(post.title || "").slice(0, 60)})`);
    }
    return pinged;
  }

  // Reflect "handled" back into Slack. The store knowing an alert is resolved is
  // invisible in the channel, so tick the alert itself AND the post card — the
  // card is what you actually see without opening the thread.
  // slack.react swallows already_reacted, so this is idempotent.
  async function markHandled(alert) {
    if (!slack.react) return;
    for (const ts of [alert.alertTs, alert.threadTs]) {
      if (!ts) continue;
      try { await slack.react({ thread_ts: ts, emoji: "white_check_mark" }); }
      catch (e) { log(`react failed on ${ts}: ${e.message}`); }
    }
  }

  // Did we answer or Like it? Either counts as "interacted with".
  async function isResolved(alert) {
    const staff = (id, isMod) => watchMap[String(id)] !== undefined || !!isMod;
    try {
      const reactions = await scraper.fetchReactions(targetHash(alert));
      if (reactions.some((r) => staff(r.audienceId, r.isModerator))) return true;
    } catch (e) { log(`alert reactions check failed (${e.message})`); }
    const after = new Date(alert.createdAt).getTime();
    if (alert.commentHash) {
      try {
        const replies = await scraper.fetchReplies(alert.commentHash);
        if (replies.some((r) => staff(r.audienceId, r.isModerator) && new Date(r.createdAt).getTime() > after)) return true;
      } catch (e) { log(`alert replies check failed (${e.message})`); }
    }
    // An agent may answer with a NEW TOP-LEVEL comment on the post instead of a
    // threaded reply — that closes the loop just as well, and only checking the
    // reply thread would chase someone who had already responded.
    if (alert.postHash) {
      try {
        const comments = await scraper.fetchComments(alert.postHash);
        if (comments.some((c) => staff(c.audienceId, c.isModerator) && new Date(c.createdAt).getTime() > after)) return true;
      } catch (e) { log(`alert post-comments check failed (${e.message})`); }
    }
    return false;
  }

  // Backstop scan + SLA sweep. `snapshot` is the one the community poll already
  // fetched, so discovery costs only the replies calls for staff-authored comments.
  async function pollOnce({ snapshot, now = new Date() } = {}) {
    let emitted = 0;

    for (const [postHash, comments] of Object.entries((snapshot && snapshot.comments) || {})) {
      for (const c of comments || []) {
        const post = ((snapshot.posts || []).find((p) => p.hash === postHash)) || {};
        const withPost = (a) => a && Object.assign(a, { postHash, slug: post.slug || "" });
        if (watchMap[String(c.audienceId)]) {
          let replies = [];
          try { replies = await scraper.fetchReplies(c.hash); }
          catch (e) { log(`alert scan: replies for ${c.hash} failed (${e.message})`); }
          // A staff reply later in the same thread means the loop is already
          // closed — free to check, since we hold the whole list.
          const answeredAfter = replies
            .filter((r) => watchMap[String(r.audienceId)] !== undefined || r.isModerator)
            .map((r) => new Date(r.createdAt).getTime());
          const answered = (r) => answeredAfter.some((t) => t > new Date(r.createdAt).getTime());
          for (const r of replies) {
            if (answered(r)) continue;
            if (await emit(withPost(watch.classifyReply(r, c, watchMap)), { verify: true })) emitted++;
            if (await emit(withPost(watch.classifyMention(r, watchMap)), { verify: true })) emitted++;
          }
        } else if (await emit(withPost(watch.classifyMention(c, watchMap)), { verify: true })) emitted++;
      }
    }

    emitted += await sweepUnansweredQuestions(snapshot, now);

    for (const alert of store.openAlerts()) {
      if (alert.kind === "unanswered") continue; // its own clock, handled above
      // Resolution is checked on EVERY sweep, not just when a ping is due —
      // otherwise a reply you answered straight away shows no ✅ for 12 hours.
      if (await isResolved(alert)) {
        await markHandled(alert);
        store.resolveAlert(alert.id);
        log(`community alert handled ✅ on ${alert.postHash}`);
        continue;
      }
      if (!alert.slackId) continue;              // silently watched -> mirrored, never chased
      const stage = watch.slaStage(alert.createdAt, now);
      if (!stage || stage <= (alert.pinged || 0)) continue;
      await slack.post({ text: watch.slaPingText(alert, stage), thread_ts: alert.threadTs });
      store.setAlertPing(alert.id, stage);
      log(`community SLA ${stage}h ping for ${alert.slackId} on ${alert.postHash}`);
    }

    store.pruneAlerts(new Date(Date.now() - 30 * DAY_MS).toISOString());
    return emitted;
  }

  return { onNotification, pollOnce, emit, ensureThread, isResolved };
}

module.exports = { createAlertPipeline };

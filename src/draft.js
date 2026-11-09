// The status + mio-da + draft + screenshots flow for one ticket. Runs in a
// dedicated worker process (see draftWorker.js) so the heavy claude stream never
// competes with the server's Socket Mode / poll event loop.

const { runMioVaForTicket, extractReply, stripMarkdown, humanizeReply } = require("./mioVaRunner");
const { planShots, extractImpersonations, mintMagicLink, captureUrl } = require("./screenshot");
const shots = require("./shots");
const { slackifyLinks, quoteSections } = require("./format");
const { createEvidenceLog } = require("./evidence");
const { runReviewLoop } = require("./reviewLoop");

// Button under each draft: add context and re-run.
function draftActions(ticketId) {
  return {
    type: "actions",
    elements: [
      { type: "button", text: { type: "plain_text", text: "💬 Add context & re-run", emoji: true }, action_id: "add_context", value: ticketId },
    ],
  };
}

// Everything BEFORE the "Suggested reply" (Verdict + Why) — the agent-facing
// analysis. Keeps the reply out of this block so it isn't shown twice.
function analysisPart(draft) {
  const s = String(draft);
  const m = s.match(/\*{0,2}\s*Suggested reply\s*:?\s*\*{0,2}/i);
  return (m ? s.slice(0, m.index) : s).trim();
}

// The customer-facing reply as a Slack quote (">"), humanized + flattened to
// clean plain text that pastes straight into an email/ticket reply. Several
// sections when it's long, so nothing is cut off (quoteSections).
function replyQuote(draft) {
  const reply = humanizeReply(stripMarkdown(extractReply(draft))).trim() || "(no reply)";
  return quoteSections(reply);
}

async function runDraftAndPost({ ticket, slack, store, thread_ts, log, extraContext, statusTs: preStatusTs }) {
  thread_ts = thread_ts || store.get("ticket", ticket.id);
  if (!thread_ts) { log("no thread_ts for ticket " + ticket.id); return { status: "failed", error: "no Slack thread for this ticket" }; }

  let statusTs = preStatusTs || null;
  const steps = [];
  const start = Date.now();
  let heartbeat = null;
  const render = () => {
    const secs = Math.round((Date.now() - start) / 1000);
    const recent = steps.slice(-4).map((x) => `• ${x}`).join("\n") || "• 🧠 Reading the Membership.io playbook & planning the steps…";
    return `🔎 *Mio DA is investigating…* _(${secs}s)_\n${recent}`;
  };

  try {
    // If an entry point pre-posted a "Requesting Mio DA…" message, morph THAT one
    // (no duplicate); otherwise post a fresh status now.
    if (statusTs) {
      require("./runControl").reportStatus(statusTs);
      await slack.update({ ts: statusTs, text: render() }).catch(() => {});
    } else {
      const s = await slack.post({ text: `🔎 Mio DA is looking into this ${ticket.type} ticket…`, thread_ts });
      statusTs = s.ts;
      require("./runControl").reportStatus(statusTs); // the Cancel button rides on it from the next update
    }
    const push = () => slack.update({ ts: statusTs, text: render() })
      .catch((e) => log("status update failed: " + (e.data ? e.data.error : e.message)));
    heartbeat = setInterval(push, 12000);

    const onProgress = (a) => steps.push(a);
    let usedTier = null;
    const onFallback = (t) => { usedTier = t; };
    const evidence = createEvidenceLog();
    let videoSeen = ""; // a watched customer video, so the reviewer can check claims against its transcript
    // A timeout posts partial findings with a disclaimer (timeoutPartial.js), not "couldn't finish".
    let timedOut = null;
    const firstDraft = await runMioVaForTicket(ticket, { onProgress, onFallback, extraContext, onEvidence: evidence.onEvidence, onVideo: (b) => { videoSeen = b; }, partialOnTimeout: true, onTimedOut: (i) => { timedOut = i; } });
    // Codex second opinion, only when the measure (reviewGate.js) says this draft is
    // worth one; a clean draft adds no delay. On a dispute, re-run the draft ONCE with the
    // critique in the same slot the "Add context & re-run" button uses, then re-review.
    // It posts after the review so an agent never acts on a flagged draft unchecked.
    // Partial findings skip the review: they're labelled unverified, and a revision would
    // re-run the draft that just ran out of time.
    const reviewed = timedOut ? { answer: firstDraft, review: null, block: "" } : await runReviewLoop({
      mode: "quick",
      question: [ticket.subject, ticket.body || ticket.content].filter(Boolean).join("\n\n") + videoSeen,
      answer: firstDraft,
      evidence: evidence.render(),
      toolCount: evidence.count(),
      fallbackTier: usedTier ? String(usedTier.model || usedTier.n) : null,
      onStatus: onProgress,
      log,
      context: { surface: "draft", ticketId: ticket.id, thread_ts, ticketType: ticket.type },
      rerun: async (critique) => {
        const ev2 = createEvidenceLog();
        const again = await runMioVaForTicket(ticket, { onProgress, onFallback, extraContext: [extraContext, critique].filter(Boolean).join("\n\n"), onEvidence: ev2.onEvidence });
        return { answer: again, evidence: ev2.render() };
      },
    });
    const taken = shots.collect(reviewed.answer); // every screenshot the DA took itself (src/shots.js)
    const draft = shots.strip(reviewed.answer);
    clearInterval(heartbeat); heartbeat = null;
    const secsTaken = Math.round((Date.now() - start) / 1000);
    await slack.update({ ts: statusTs, text: timedOut ? `⏱️ *Mio DA timed out, partial findings below* — ${steps.length} steps · ${secsTaken}s` : `✅ *Mio DA finished* — ${steps.length} steps · ${secsTaken}s` }).catch(() => {});
    if (timedOut) {
      // Partial findings are never offered as a copyable customer reply: no Suggested reply
      // quote. "Add context & re-run" is how to finish it.
      await slack.post({ text: "Mio DA partial findings (timed out)", thread_ts, unfurl: false, blocks: [
        { type: "markdown", text: slackifyLinks(draft).slice(0, 8000) },
        draftActions(ticket.id),
      ] });
    } else {
      // Save the draft so the Copy button can retrieve it; post with action buttons.
      if (store.setMeta) store.setMeta(`draft:${ticket.id}`, draft.slice(0, 11000));
      await slack.post({
        text: "Mio DA draft", thread_ts, unfurl: false,
        blocks: [
          { type: "markdown", text: slackifyLinks(analysisPart(draft)).slice(0, 8000) },
          { type: "context", elements: [{ type: "mrkdwn", text: "✍️ *Suggested reply* — copy from the quote below:" }] },
          ...replyQuote(draft),
          draftActions(ticket.id),
        ],
      });
    }
    log(`mio-da ${timedOut ? `partial findings (timed out, ${timedOut.source})` : "draft"} posted for ticket ${ticket.id}`);
    if (reviewed.block) {
      await slack.post({ text: reviewed.block, thread_ts, blocks: [{ type: "section", text: { type: "mrkdwn", text: reviewed.block.slice(0, 2900) } }] })
        .catch((e) => log("review post failed: " + (e.data ? e.data.error : e.message)));
    }

    // Screenshots for the HubSpot note: this run's captures (tmp: deleted once the note is written)
    // and the DA's own (src/shots.js clears its folder on exit).
    const noteImages = [];
    if (process.env.MIOVA_SCREENSHOTS !== "0") {
      const tmp = (n) => require("path").join(require("os").tmpdir(), `shot-${ticket.id}-${n}.png`);
      let n = 0;
      // Hub ids resolved to the hub's live address; a request that can't run is said, not dropped.
      const planned = await planShots(draft).catch((e) => ({ previews: [], clicks: [], notes: [`📸 Couldn't read the capture requests: ${e.message}`] }));
      for (const note of planned.notes) { log(note); await slack.post({ thread_ts, text: note }).catch(() => {}); }

      // 1. plain preview screenshots (build proof / visual state)
      for (const url of planned.previews) {
        const out = tmp(n++);
        try {
          await captureUrl(url, out);
          await slack.uploadImage({ path: out, thread_ts, title: "Mio DA finding", comment: `📸 *What Mio DA saw:* ${url}` });
          noteImages.push({ path: out, tmp: true });
          log(`screenshot posted: ${url}`);
        } catch (e) {
          log(`screenshot failed for ${url}: ${e.message}`);
          await slack.post({ thread_ts, text: `🔗 *Live hub preview:* ${url}` }).catch(() => {});
        }
      }

      // 2. click-through: click an element, report where it actually navigates
      for (const cs of planned.clicks) {
        const out = tmp(n++);
        try {
          const r = await captureUrl(cs.url, out, { click: cs.click });
          await slack.uploadImage({ path: out, thread_ts, title: "Mio DA click-through",
            comment: `👆 *Clicked* "${cs.click}" on ${cs.url}\n➡️ *Landed on:* ${r.landedUrl || "(no navigation)"}` });
          noteImages.push({ path: out, tmp: true });
          log(`click-through posted: ${cs.url} >> ${cs.click} -> ${r.landedUrl}`);
        } catch (e) {
          log(`click-through failed for ${cs.url}: ${e.message}`);
          await slack.post({ thread_ts, text: `👆 Couldn't test click "${cs.click}" on ${cs.url} (${String(e.message).slice(0, 80)})` }).catch(() => {});
        }
      }

      // 3. impersonated view: mint a magic link, screenshot AS the member (no password)
      for (const imp of extractImpersonations(draft)) {
        const out = tmp(n++);
        try {
          const link = await mintMagicLink(imp);
          const target = imp.path
            ? (imp.path.startsWith("http") ? imp.path : link.replace(/\/magiclink\/.*$/, "") + (imp.path.startsWith("/") ? imp.path : "/" + imp.path))
            : link.replace(/\/magiclink\/.*$/, "");
          const r = await captureUrl(target, out, { sessionUrl: link, click: imp.click });
          const nav = imp.click ? `\n👆 *Clicked* "${imp.click}" ➡️ *Landed on:* ${r.landedUrl}` : "";
          await slack.uploadImage({ path: out, thread_ts, title: "Mio DA — as member",
            comment: `🕵️ *Viewing as member* (audience ${imp.audience}) on hub ${imp.hub}${imp.path ? ` — ${imp.path}` : ""}${nav}` });
          noteImages.push({ path: out, tmp: true });
          log(`impersonated shot posted: audience=${imp.audience} hub=${imp.hub}`);
        } catch (e) {
          log(`impersonation failed for audience=${imp.audience}: ${e.message}`);
          await slack.post({ thread_ts, text: `🕵️ Couldn't view as member (audience ${imp.audience}): ${String(e.message).slice(0, 120)}` }).catch(() => {});
        }
      }

      // 4. screenshots the DA took itself: one standard message, numbered (src/shots.js)
      await shots.post(slack, thread_ts, taken, log);
      noteImages.push(...taken.map((s) => ({ path: s.path })));
    }

    // The HubSpot note (after-hours auto DA, 2026-11-05): the same answer, findings and screenshots.
    // MIODA_AUTO_RUN: an after-hours run. MIODA_AUTO_TRIGGER alone: the poller's on-shift
    // new-ticket draft. Neither: a person's Run DA (MIODA_RUN_BY says who).
    const afterHours = process.env.MIODA_AUTO_RUN === "1";
    const auto = afterHours || !!process.env.MIODA_AUTO_TRIGGER;
    const hubspot = require("./hubspotClient").createHubspotClient({});
    const note = await require("./ticketNote").write({
      hubspot, ticket, draft, timedOut: !!timedOut,
      contactId: ticket.senderEmail ? await hubspot.findContactIdByEmail(ticket.senderEmail).catch(() => null) : null,
      trigger: process.env.MIODA_AUTO_TRIGGER || "Run DA",
      by: auto ? null : (process.env.MIODA_RUN_BY || "an agent"),
      auto: afterHours ? "automatic (after hours)" : "automatic",
      caution: ticket._valueLine || "",
      review: require("./ticketNote").plainReview(reviewed.block),
      slackUrl: await slack.permalink(thread_ts),
      images: noteImages, log,
    });
    if (note.ok === false) await slack.post({ thread_ts, text: `⚠️ Couldn't write the HubSpot note: ${note.error}` }).catch(() => {});
    else if (note.ok) log(`ticket note ${note.noteId} written for ${ticket.id} (${note.attached} screenshots)`);
    for (const img of noteImages) if (img.tmp) { try { require("fs").unlinkSync(img.path); } catch {} }
    return { status: timedOut ? "timeout" : "ok", noteId: note.noteId || null, noteError: note.error || null };
  } catch (e) {
    if (heartbeat) clearInterval(heartbeat);
    log(`mio-da draft failed for ${ticket.id}: ${e.message}`);
    const msg = `⚠️ Mio DA couldn't finish (${String(e.message).slice(0, 120)}). Use *Run DA* to retry.`;
    if (statusTs) await slack.update({ ts: statusTs, text: msg }).catch(() => {});
    else await slack.post({ text: msg, thread_ts }).catch(() => {});
    return { status: "failed", error: e.message };
  }
}

module.exports = { runDraftAndPost };

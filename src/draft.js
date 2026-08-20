// The status + mio-da + draft + screenshots flow for one ticket. Runs in a
// dedicated worker process (see draftWorker.js) so the heavy claude stream never
// competes with the server's Socket Mode / poll event loop.

const { runMioVaForTicket, extractReply, stripMarkdown, humanizeReply } = require("./mioVaRunner");
const { extractPreviewUrls, extractClickShots, extractImpersonations, mintMagicLink, captureUrl } = require("./screenshot");
const { slackifyLinks } = require("./format");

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

// The customer-facing reply as a Slack quote block (">"), humanized + flattened
// to clean plain text that pastes straight into an email/ticket reply.
function replyQuote(draft) {
  const reply = humanizeReply(stripMarkdown(extractReply(draft))).trim() || "(no reply)";
  const quoted = reply.split("\n").map((l) => "> " + l).join("\n").slice(0, 2900);
  return { type: "section", text: { type: "mrkdwn", text: quoted } };
}

async function runDraftAndPost({ ticket, slack, store, thread_ts, log, extraContext, statusTs: preStatusTs }) {
  thread_ts = thread_ts || store.get("ticket", ticket.id);
  if (!thread_ts) { log("no thread_ts for ticket " + ticket.id); return; }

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
      await slack.update({ ts: statusTs, text: render() }).catch(() => {});
    } else {
      const s = await slack.post({ text: `🔎 Mio DA is looking into this ${ticket.type} ticket…`, thread_ts });
      statusTs = s.ts;
    }
    const push = () => slack.update({ ts: statusTs, text: render() })
      .catch((e) => log("status update failed: " + (e.data ? e.data.error : e.message)));
    heartbeat = setInterval(push, 12000);

    const draft = await runMioVaForTicket(ticket, { onProgress: (a) => steps.push(a), extraContext });
    clearInterval(heartbeat); heartbeat = null;
    await slack.update({ ts: statusTs, text: `✅ *Mio DA finished* — ${steps.length} steps · ${Math.round((Date.now() - start) / 1000)}s` }).catch(() => {});
    // Save the draft so the Copy button can retrieve it; post with action buttons.
    if (store.setMeta) store.setMeta(`draft:${ticket.id}`, draft.slice(0, 11000));
    await slack.post({
      text: "Mio DA draft", thread_ts,
      blocks: [
        { type: "markdown", text: slackifyLinks(analysisPart(draft)).slice(0, 8000) },
        { type: "context", elements: [{ type: "mrkdwn", text: "✍️ *Suggested reply* — copy from the quote below:" }] },
        replyQuote(draft),
        draftActions(ticket.id),
      ],
    });
    log(`mio-da draft posted for ticket ${ticket.id}`);

    if (process.env.MIOVA_SCREENSHOTS !== "0") {
      const tmp = (n) => require("path").join(require("os").tmpdir(), `shot-${ticket.id}-${n}.png`);
      let n = 0;

      // 1. plain preview screenshots (build proof / visual state)
      for (const url of extractPreviewUrls(draft)) {
        const out = tmp(n++);
        try {
          await captureUrl(url, out);
          await slack.uploadImage({ path: out, thread_ts, title: "Mio DA finding", comment: `📸 *What Mio DA saw:* ${url}` });
          require("fs").unlinkSync(out);
          log(`screenshot posted: ${url}`);
        } catch (e) {
          log(`screenshot failed for ${url}: ${e.message}`);
          await slack.post({ thread_ts, text: `🔗 *Live hub preview:* ${url}` }).catch(() => {});
        }
      }

      // 2. click-through: click an element, report where it actually navigates
      for (const cs of extractClickShots(draft)) {
        const out = tmp(n++);
        try {
          const r = await captureUrl(cs.url, out, { click: cs.click });
          await slack.uploadImage({ path: out, thread_ts, title: "Mio DA click-through",
            comment: `👆 *Clicked* "${cs.click}" on ${cs.url}\n➡️ *Landed on:* ${r.landedUrl || "(no navigation)"}` });
          require("fs").unlinkSync(out);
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
          require("fs").unlinkSync(out);
          log(`impersonated shot posted: audience=${imp.audience} hub=${imp.hub}`);
        } catch (e) {
          log(`impersonation failed for audience=${imp.audience}: ${e.message}`);
          await slack.post({ thread_ts, text: `🕵️ Couldn't view as member (audience ${imp.audience}): ${String(e.message).slice(0, 120)}` }).catch(() => {});
        }
      }
    }
  } catch (e) {
    if (heartbeat) clearInterval(heartbeat);
    log(`mio-da draft failed for ${ticket.id}: ${e.message}`);
    const msg = `⚠️ Mio DA couldn't finish (${String(e.message).slice(0, 120)}). Use *Run DA* to retry.`;
    if (statusTs) await slack.update({ ts: statusTs, text: msg }).catch(() => {});
    else await slack.post({ text: msg, thread_ts }).catch(() => {});
  }
}

module.exports = { runDraftAndPost };

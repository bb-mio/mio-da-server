// Standalone worker for a free-form /mio-da ask. Runs claude in its own process
// (so the heavy stream never starves the server loop). Posts a live status
// message + the answer into the channel/thread; if the bot can't post there
// (a DM it isn't in / a channel it isn't a member of), it falls back to the
// slash command's response_url so the answer still lands where it was asked.
//   node askWorker.js <channel> <thread_ts> <prompt> [response_url]
require("./env");
require("./runControl").workerInit(); // the Cancel button stops this run cleanly (src/runControl.js)

const { createSlackClient } = require("./slackClient");
const { runMioVaAsk, offersDraft, humanizeReply } = require("./mioVaRunner");
const { slackifyLinks, quoteSections } = require("./format");
const { escalateButton } = require("./escalate");
const usage = require("./usage");
const { createEvidenceLog } = require("./evidence");
const { runReviewLoop, enabled: reviewerOn } = require("./reviewLoop");
const reviewContext = require("./reviewContext");
const shots = require("./shots");
shots.startRun(); // this run's screenshot folder, handed to the DA's tools (src/shots.js)
process.on("exit", () => shots.finish());
const files = require("./files");
files.startRun(); // this run's files folder (a CSV report), posted in the thread after the answer (src/files.js)
process.on("exit", () => files.finish());

// index.js opens the usage row and hands us its id, because only this process
// knows how the run actually ended (and whether the backup LLM had to step in).
const usageId = Number(process.env.MIODA_USAGE_ID || 0) || null;
const usageStart = Date.now();

const log = (...a) => console.log(new Date().toISOString(), "[ask-worker]", ...a);

(async () => {
  const channel = process.argv[2];
  const thread_ts = process.argv[3] || null;
  const prompt = process.argv[4] || "";
  const responseUrl = process.argv[5] || null;
  const mode = process.argv[6] || "answer"; // answer | research | execute | chat
  const preStatusTs = process.argv[7] || null; // pre-posted "Requesting…" msg to morph
  const resumeSession = process.argv[8] || null; // claude session id to resume (chat threads)
  const EPHEMERAL_USER = process.env.MIODA_EPHEMERAL_USER || null; // guest-channel private reply → post ephemerally to this user
  if (!channel || !prompt) { log("usage: askWorker.js <channel> <thread_ts> <prompt> [response_url] [mode] [statusTs] [resumeSession]"); process.exit(1); }

  // Local per-thread memory (the Mac has plenty of disk): remember the claude
  // session id so a follow-up @mention resumes the conversation, and keep a rolling
  // transcript as a fallback to rebuild context if a session is ever lost.
  const openStore = () => { const { createStore } = require("./store"); const path = require("path"); return createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db")); };
  const rememberSession = (sid) => { if (!sid || !thread_ts) return; try { const s = openStore(); s.setMeta(`chatsession:${thread_ts}`, sid); s.close(); } catch (e) { log("session store failed: " + e.message); } };
  const forgetSession = () => { if (!thread_ts) return; try { const s = openStore(); s.setMeta(`chatsession:${thread_ts}`, ""); s.close(); } catch {} };
  // How far into the thread this session has read (src/threadUpdates.js): the next resume of the
  // session sends everything posted after this stamp. Stamped at exit, so the answer this run
  // posts sits behind it and isn't handed back to the model as "new".
  if (thread_ts && (resumeSession || ["answer", "research", "chat"].includes(mode))) {
    const tu = require("./threadUpdates");
    process.on("exit", () => { try { const s = openStore(); s.setMeta(tu.seenKey(thread_ts), tu.nowTs()); s.close(); } catch {} });
  }
  const appendTranscript = (q, a) => { if (!thread_ts) return; try { const s = openStore(); const prev = s.getMeta(`transcript:${thread_ts}`) || ""; const turn = `\n\n--- agent: ${String(q).slice(0, 1500)}\n--- DA: ${String(a).slice(0, 3000)}`; s.setMeta(`transcript:${thread_ts}`, (prev + turn).slice(-16000)); s.close(); } catch (e) { log("transcript store failed: " + e.message); } };

  const respondUrl = async (payload) => {
    if (!responseUrl) throw new Error("no response_url");
    await require("axios").post(responseUrl, payload, { headers: { "Content-Type": "application/json" }, timeout: 15000 });
  };
  // response_url is the legacy webhook endpoint — it doesn't accept the newer
  // `markdown` block, so convert GFM to Slack mrkdwn and send as plain text.
  const gfmToMrkdwn = (s) => String(s)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "<$2|$1>") // links
    .replace(/\*\*(.+?)\*\*/g, "*$1*")                         // bold
    .replace(/^(\s*)[-*] /gm, "$1• ");                         // bullets

  const slack = createSlackClient({ channel });
  const steps = [];
  const start = Date.now();
  const secs = () => Math.round((Date.now() - start) / 1000);
  const render = () => `🔎 *Mio DA is working…* _(${secs()}s)_\n${steps.slice(-4).map((x) => `• ${x}`).join("\n") || "• 🧠 Reading the Membership.io playbook & planning the steps…"}`;

  let statusTs = null, heartbeat = null, viaUrl = false;
  // Try to post a live status into the channel; if the bot can't, switch to
  // response_url mode (single "working" note, then the answer). If an entry point
  // pre-posted a "Requesting Mio DA…" message, morph THAT one (no duplicate).
  // Ephemeral mode (guest channel): SKIP all channel status — the handler already posted
  // an ephemeral ack and the answer posts ephemerally; a public "working…" line would leak.
  if (!EPHEMERAL_USER) try {
    if (preStatusTs) {
      statusTs = preStatusTs;
      require("./runControl").reportStatus(statusTs);
      await slack.update({ ts: statusTs, text: render() }).catch(() => {});
    } else {
      const s = await slack.post({ text: "🔎 Mio DA is working on this…", thread_ts });
      statusTs = s.ts;
      require("./runControl").reportStatus(statusTs); // the Cancel button rides on it from the next update
      await slack.update({ ts: statusTs, text: render() }).catch(() => {});
    }
    heartbeat = setInterval(() => slack.update({ ts: statusTs, text: render() }).catch(() => {}), 12000);
  } catch (e) {
    if (!responseUrl) { log("cannot post to channel and no response_url: " + (e.data ? e.data.error : e.message)); process.exit(0); }
    viaUrl = true;
    log("channel not postable (" + (e.data ? e.data.error : e.message) + "); using response_url");
    await respondUrl({ response_type: "in_channel", text: "🔎 Mio DA is working on this — I'll post the answer here shortly…" }).catch(() => {});
  }

  try {
    let capturedSession = null;
    let usedTier = null;
    let fastLane = null; // set when the answer came from the account lookup (src/fastLane.js)
    let exportHandled = false; // the export pipeline took this request (src/exportPipeline.js)
    let timedOut = null; // set when the run hit its time limit and posted partial findings (timeoutPartial.js)
    const toolTally = {};
    const onProgress = (a) => { if (a !== steps[steps.length - 1]) steps.push(a); };
    const onFallback = (t) => { usedTier = t; };
    const onTool = (n) => { toolTally[n] = (toolTally[n] || 0) + 1; };
    const evidence = createEvidenceLog();
    // Videos uploaded straight into the thread never reach the prompt text, so look for
    // them here. A chat turn resumes a session that already watched them.
    const videoFiles = ["chat", "execute", "spy"].includes(mode) ? []
      : await require("./watchVideo").slackThreadVideos(channel, thread_ts).catch((e) => { log("thread video lookup failed: " + e.message); return []; });
    let videoSeen = ""; // the reviewer gets the transcript too, or it flags video-based claims as unsupported
    const firstAnswer = await runMioVaAsk(prompt, {
      onProgress, mode,
      resume: resumeSession || undefined,
      onSessionId: (sid) => { capturedSession = sid; },
      onFallback, onTool, onEvidence: evidence.onEvidence,
      videoFiles, onVideo: (b) => { videoSeen = b; },
      onFastLane: (q) => { fastLane = q; },
      partialOnTimeout: true, onTimedOut: (i) => { timedOut = i; },
      // Exports post their CSV in THIS thread (never a DM; never a client channel).
      onExportRequest: async (pre) => {
        if (viaUrl || mode !== "answer") return false;
        if (heartbeat) { clearInterval(heartbeat); heartbeat = null; } // the status message becomes the form
        const lk = require("./lookup");
        const store = openStore();
        try {
          const r = await require("./exportPipeline").begin({
            text: prompt, pre, channel, thread_ts, formTs: statusTs, ephemeralUser: EPHEMERAL_USER, slack, store, log,
            run: require("./mioVaRunner").runMioVaRaw, model: process.env.FAST_LANE_MODEL || process.env.MIOVA_MODEL || "sonnet",
            nova: (p) => lk.novaRo(p), lookupAccount: (e) => lk.lookupAccount(e),
          });
          if (r.ephemeral) await slack.postEphemeral({ user: EPHEMERAL_USER, thread_ts, text: r.text }).catch(() => {});
          exportHandled = Boolean(r.handled);
          return exportHandled;
        } finally { store.close(); }
      },
    });
    if (exportHandled) {
      usage.finish(usageId, { status: "ok", duration_ms: Date.now() - usageStart, model: "export-pipeline" });
      log("export pipeline took this request");
      process.exit(0);
    }
    // Codex second opinion on first-invoke answers, gated by the measure (reviewGate.js);
    // a clean answer adds no delay. Builds/repros are never reviewed (a revision would
    // re-run the build), nor are follow-up modes. A dispute RESUMES this claude session
    // with the critique, so the revision has everything it already checked in context.
    const REVIEWABLE = new Set(["answer", "chat", "community"]);
    // A fast-lane answer is a value read off the account record: nothing for Codex to check.
    // Partial findings from a timeout skip it too: a revision would re-run what just ran out of time.
    const reviewed = REVIEWABLE.has(mode) && !fastLane && !timedOut ? await runReviewLoop({
      mode: "quick",
      question: prompt + videoSeen,
      answer: firstAnswer,
      evidence: evidence.render(),
      toolCount: evidence.count(),
      fallbackTier: usedTier ? String(usedTier.model || usedTier.n) : null,
      onStatus: onProgress,
      log,
      context: { surface: `ask:${mode}`, usageId, thread_ts },
      rerun: async (critique) => {
        const ev2 = createEvidenceLog();
        const resumeFrom = capturedSession;
        const followUp = `${critique}\n\nThen give your complete, corrected answer to the original question (the whole answer, not just what changed).`;
        const again = await runMioVaAsk(resumeFrom ? followUp : `${prompt}\n\n${followUp}`, {
          onProgress, mode,
          resume: resumeFrom || undefined,
          onSessionId: (sid) => { capturedSession = sid; },
          onFallback, onTool, onEvidence: ev2.onEvidence,
          videoFiles: resumeFrom ? [] : videoFiles,
          noPrefetch: true, // the first run's lookups are in the evidence already
        });
        // A resumed revision only re-runs the checks the critique raised, so the
        // re-review needs the original evidence as well as the new checks.
        const ev = resumeFrom ? [evidence.render(), ev2.render()].filter(Boolean).join("\n\n--- checks made during the revision ---\n\n") : ev2.render();
        return { answer: again, evidence: ev };
      },
    }) : null;
    const answer = reviewed ? reviewed.answer : firstAnswer;
    const reviewBlock = reviewed ? reviewed.block : "";
    usage.finish(usageId, {
      status: timedOut ? "partial" : "ok",
      duration_ms: Date.now() - usageStart,
      model: fastLane ? "fast-lane" : usedTier ? usedTier.model : (process.env.MIOVA_MODEL || "sonnet"),
      fallback_tier: usedTier ? usedTier.n : null,
      ...(timedOut ? { error: `timed out; partial findings posted (${timedOut.source})` } : {}),
    });
    const doneLine = () => (timedOut ? `⏱️ *Mio DA timed out, partial findings below* — ${secs()}s` : `✅ *Mio DA finished* — ${secs()}s`);
    if (usageId && Object.keys(toolTally).length) { try { const s = openStore(); s.setMeta("tools:uid:" + usageId, JSON.stringify(toolTally)); s.close(); } catch (e) { log("tools store failed: " + e.message); } }
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    // Persist this thread's conversation for the next @mention: remember the
    // session id (answer/research/chat threads) + append to the local transcript.
    if (["answer", "research", "chat"].includes(mode)) { rememberSession(capturedSession); appendTranscript(prompt, answer); }
    const { extractLogin } = require("./screenshot");
    const login = extractLogin(answer);
    // Display: strip the raw LOGIN_ markers, append a clean copyable login block.
    let md = slackifyLinks(answer).replace(/^\s*LOGIN_(?:EMAIL|PASSWORD):.*$/gim, "").replace(/^\s*(?:ZAP_)?SHOT:.*$/gim, "").replace(/^\s*FILE:.*$/gim, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 11000);
    if (login) md += `\n\n🔑 *Test login* (to view the build):\n\`\`\`\nEmail:    ${login.email}\nPassword: ${login.password}\n\`\`\``;
    const ephemeral = !!EPHEMERAL_USER && !viaUrl;
    if (ephemeral) {
      // Guest-accessible channel → reply PRIVATELY to the asker ("Only visible to you").
      // Text-only: no live status, no screenshots, no buttons. The actions this answer
      // would offer as buttons are rendered as a numbered text menu; the asker invokes
      // one by @mentioning the DA again with the action word (handled in index.js).
      try {
        const store = openStore();
        const sess = store.getMeta(`chatsession:${thread_ts}`) || null;
        store.setMeta(`draftctx:${thread_ts}`, JSON.stringify({ prompt: prompt.slice(0, 8000), channel, resume: sess || null }));
        store.close();
      } catch (e) { log("ephemeral ctx store failed: " + e.message); }
      const acts = [];
      if ((mode === "answer" || mode === "chat" || !mode) && offersDraft(answer)) acts.push("Draft a customer reply", "Replicate the issue");
      if ((mode === "answer" || mode === "chat" || !mode) && process.env.ENGINEER_DIR) acts.push("Investigate deeper");
      acts.push("Escalate to another channel");
      const menu = "\n\n———\n*Actions* — reply by @mentioning me with the action word (e.g. `@Membership.io Digital Assistant draft`):\n" +
        acts.map((a, i) => `${i + 1}. ${a}`).join("\n");
      await slack.postEphemeral({ user: EPHEMERAL_USER, thread_ts, text: (md + (reviewBlock ? "\n\n" + reviewBlock : "") + menu).slice(0, 38000) });
      log(`answer posted EPHEMERAL to ${EPHEMERAL_USER} [${mode}]`);
    } else if (viaUrl) {
      await respondUrl({ response_type: "in_channel", text: gfmToMrkdwn(md + (reviewBlock ? "\n\n" + reviewBlock : "")).slice(0, 38000) });
    } else if (mode === "draft" && thread_ts && !timedOut) { // partial findings are never a copyable customer reply
      // A produced customer-facing reply → store it (so Copy reply works) and post
      // it as a humanized, copyable quote block with Copy / Add context buttons.
      await slack.update({ ts: statusTs, text: doneLine() }).catch(() => {});
      try {
        const { createStore } = require("./store");
        const path = require("path");
        const store = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
        store.setMeta(`draft:${thread_ts}`, answer.slice(0, 8000));
        store.close();
      } catch (e) { log("draft store failed: " + e.message); }
      const reply = humanizeReply(md).trim() || "(no reply)";
      await slack.post({ text: "Mio DA draft", thread_ts, unfurl: false, blocks: [
        { type: "section", text: { type: "mrkdwn", text: "✍️ *Draft customer reply* — review, then Copy:" } },
        ...quoteSections(reply), // several sections if long: never cut off
        { type: "actions", elements: [
          { type: "button", text: { type: "plain_text", text: "📋 Copy reply", emoji: true }, action_id: "copy_reply", value: thread_ts, style: "primary" },
          { type: "button", text: { type: "plain_text", text: "💬 Add context", emoji: true }, action_id: "va_add_ctx", value: `draft:${thread_ts}` },
          escalateButton(thread_ts),
        ] },
      ] });
    } else if (mode === "replicate" && thread_ts) {
      // Reproduction steps → post as a skimmable list with an Add-context refine.
      await slack.update({ ts: statusTs, text: doneLine() }).catch(() => {});
      await slack.post({ text: "Mio DA replication steps", thread_ts, unfurl: false, blocks: [
        { type: "section", text: { type: "mrkdwn", text: "🔁 *Steps to reproduce*" } },
        { type: "markdown", text: md },
        { type: "actions", elements: [
          { type: "button", text: { type: "plain_text", text: "✅ Draft reply", emoji: true }, action_id: "va_draft", value: thread_ts, style: "primary" },
          { type: "button", text: { type: "plain_text", text: "💬 Add context", emoji: true }, action_id: "va_add_ctx", value: `replicate:${thread_ts}` },
          escalateButton(thread_ts),
        ] },
      ] });
    } else {
      await slack.update({ ts: statusTs, text: doneLine() }).catch(() => {});
      const blocks = [{ type: "markdown", text: md }];
      // Research mode → offer a one-click "build this" that runs the approved plan.
      if (mode === "research" && thread_ts && !timedOut) { // no "Build it" on a half-finished plan
        try {
          const { createStore } = require("./store");
          const path = require("path");
          const store = createStore(process.env.STORE_PATH || path.join(__dirname, "..", "data", "state.db"));
          store.setMeta(`plan:${thread_ts}`, JSON.stringify({ request: prompt.slice(0, 2000), plan: answer.slice(0, 8000), channel }));
          store.close();
          blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "Approve to build this in the *sandbox*, or add feedback to refine the plan →" }] });
          blocks.push({ type: "actions", elements: [
            { type: "button", text: { type: "plain_text", text: "▶️ Build it in the sandbox", emoji: true }, action_id: "va_build", value: thread_ts, style: "primary" },
            { type: "button", text: { type: "plain_text", text: "💬 Add feedback", emoji: true }, action_id: "va_feedback", value: thread_ts },
            escalateButton(thread_ts),
          ] });
        } catch (e) { log("plan store failed: " + e.message); }
      } else if (thread_ts && (mode === "answer" || mode === "chat" || mode === "community" || !mode)) {
        const actions = [];
        // An answer that offers to draft the customer reply → make it actionable:
        // store the thread context (+ chat session for full-context resume) and add
        // the draft/replicate/add-context buttons. Community answers never get this
        // — the DA can't post to the community, so there's no "draft/post" offer.
        if (mode !== "community" && offersDraft(answer)) {
          try {
            const store = openStore();
            const sess = store.getMeta(`chatsession:${thread_ts}`) || null;
            store.setMeta(`draftctx:${thread_ts}`, JSON.stringify({ prompt: prompt.slice(0, 8000), channel, resume: sess || null }));
            store.close();
            blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "Want the customer-facing reply, or should I try to reproduce it? →" }] });
            actions.push(
              { type: "button", text: { type: "plain_text", text: "✅ Yes, draft it", emoji: true }, action_id: "va_draft", value: thread_ts, style: "primary" },
              { type: "button", text: { type: "plain_text", text: "🔁 Replicate this", emoji: true }, action_id: "va_replicate", value: thread_ts },
              { type: "button", text: { type: "plain_text", text: "💬 Add context", emoji: true }, action_id: "va_add_ctx", value: `draft:${thread_ts}` },
            );
          } catch (e) { log("draftctx store failed: " + e.message); }
        }
        // Offer a deeper investigation — the DA itself digs into Sentry / source /
        // the ticket and replies in this same thread (same DA voice, no separate user).
        // Only shown once the capability is configured (ENGINEER_DIR set on the server).
        if (process.env.ENGINEER_DIR) actions.push({ type: "button", text: { type: "plain_text", text: "🔎 Investigate deeper", emoji: true }, action_id: "da_investigate", value: thread_ts });
        // "🧪 Second opinion" → force a Codex review of an answer the gate let through
        // unreviewed (or whose review couldn't run). Saves what it checked, so the review
        // sees the evidence and a revision can resume this session (secondOpinion.js).
        const wasReviewed = !!(reviewed && reviewed.review && reviewed.review.status === "ok");
        if (!wasReviewed && reviewerOn() && reviewContext.handlerRegistered()) {
          try {
            const id = reviewContext.save({ question: prompt.slice(0, 12000), answer: answer.slice(0, 20000), evidence: evidence.render(), toolCount: evidence.count(), session: capturedSession, mode, channel, thread_ts });
            actions.push(reviewContext.button(id));
          } catch (e) { log("reviewctx save failed: " + e.message); }
        }
        // Escalate is mandatory on every DA thread reply — always present, even when
        // there's nothing else to offer.
        actions.push(escalateButton(thread_ts));
        blocks.push({ type: "actions", elements: actions });
      } else if (timedOut && thread_ts) {
        // A timed-out draft, plan or build: its own buttons don't fit partial findings,
        // but Escalate is on every DA thread reply.
        blocks.push({ type: "actions", elements: [escalateButton(thread_ts)] });
      }
      await slack.post({ text: "Mio DA", thread_ts, blocks, unfurl: false });
      if (reviewBlock) {
        await slack.post({ text: reviewBlock, thread_ts, blocks: [{ type: "section", text: { type: "mrkdwn", text: reviewBlock.slice(0, 2900) } }] })
          .catch((e) => log("review post failed: " + (e.data ? e.data.error : e.message)));
      }
    }
    log("answer posted" + (viaUrl ? " (response_url)" : "") + " [" + mode + "]");

    // Visual proof: if mio-da built anything in a hub, screenshot the live
    // preview URL(s) and post them as replies (channel path only — file uploads
    // need channel access; response_url can't upload).
    if (!ephemeral && !viaUrl && process.env.MIOVA_SCREENSHOTS !== "0") {
      // The answer/@mention path can now run the SAME visual directives as the
      // ticket-draft path (draft.js): plain preview, SHOT_CLICK navigation, and
      // IMPERSONATE. Before this, an "@Mio DA impersonate X" landed here and had
      // no way to execute it, so it declined ("can't from this box"). (Kept in
      // step with draft.js by hand — the three loops mirror it; consolidate into
      // one screenshot.js helper if a third caller ever needs them.)
      const path = require("path"), fs = require("fs");
      const { planShots, extractImpersonations, mintMagicLink, captureUrl } = require("./screenshot");
      const tmp = (n) => path.join(require("os").tmpdir(), `shot-ask-${process.pid}-${n}.png`);
      let n = 0;
      // Hub ids are resolved to the hub's live address; requests that can't run come back as notes.
      const planned = await planShots(answer).catch((e) => ({ previews: [], clicks: [], notes: [`📸 Couldn't read the capture requests: ${e.message}`] }));
      const previews = planned.previews, clicks = planned.clicks, imps = extractImpersonations(answer);
      for (const note of planned.notes) { log(note); await slack.post({ thread_ts, text: note }).catch(() => {}); }
      // Zapier builds (zapBrowser.js): the DA screenshots each step it built and tested
      // and lists them as ZAP_SHOT lines; only files zapBrowser wrote are uploaded.
      const zapShots = require("./zapBrowser").extractZapShots(answer);
      const taken = shots.collect(answer); // every screenshot the DA took itself this run (src/shots.js)
      const any = previews.length || clicks.length || imps.length || zapShots.length || taken.length;
      if (any) await slack.update({ ts: statusTs, text: `📸 Capturing the live hub…${imps.length ? " (viewing as the member)" : login ? " (signing in as the test member)" : ""}` }).catch(() => {});

      for (const url of previews) {
        const out = tmp(n++);
        try {
          await captureUrl(url, out, { login });
          await slack.uploadImage({ path: out, thread_ts, title: "Hub preview", comment: `📸 *Live hub preview:* ${url}` });
          fs.unlinkSync(out);
          log(`screenshot posted: ${url}`);
        } catch (e2) {
          log(`screenshot failed for ${url}: ${e2.message}`);
          await slack.post({ thread_ts, text: `🔗 *Live hub preview:* ${url}` }).catch(() => {});
        }
      }

      // Click-through: click an element, report where it actually navigates.
      for (const cs of clicks) {
        const out = tmp(n++);
        try {
          const r = await captureUrl(cs.url, out, { click: cs.click });
          await slack.uploadImage({ path: out, thread_ts, title: "Mio DA click-through",
            comment: `👆 *Clicked* "${cs.click}" on ${cs.url}\n➡️ *Landed on:* ${r.landedUrl || "(no navigation)"}` });
          fs.unlinkSync(out);
          log(`click-through posted: ${cs.url} >> ${cs.click} -> ${r.landedUrl}`);
        } catch (e2) {
          log(`click-through failed for ${cs.url}: ${e2.message}`);
          await slack.post({ thread_ts, text: `👆 Couldn't test click "${cs.click}" on ${cs.url} (${String(e2.message).slice(0, 80)})` }).catch(() => {});
        }
      }

      // Impersonated view: mint a one-time magic link, screenshot AS the member
      // (no password). READ-ONLY — never click anything that changes their data.
      for (const imp of imps) {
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
          fs.unlinkSync(out);
          log(`impersonated shot posted: audience=${imp.audience} hub=${imp.hub}`);
        } catch (e2) {
          log(`impersonation failed for audience=${imp.audience}: ${e2.message}`);
          await slack.post({ thread_ts, text: `🕵️ Couldn't view as member (audience ${imp.audience}): ${String(e2.message).slice(0, 120)}` }).catch(() => {});
        }
      }
      for (const zs of zapShots) {
        try {
          await slack.uploadImage({ path: zs.path, thread_ts, title: zs.caption, comment: `⚡ *Zap:* ${zs.caption}` });
          fs.unlinkSync(zs.path);
          log(`zap screenshot posted: ${zs.caption}`);
        } catch (e2) { log(`zap screenshot failed (${zs.caption}): ${e2.message}`); }
      }
      await shots.post(slack, thread_ts, taken, log); // one standard message, numbered
      if (any) await slack.update({ ts: statusTs, text: doneLine() }).catch(() => {});
    }
    // Files the DA made for this answer (a CSV report), posted in THIS thread (src/files.js). A
    // client's channel only gets a private note: files never go there and are never DMed.
    const made = files.collect(answer);
    if (made.length) {
      if (ephemeral) await slack.postEphemeral({ user: EPHEMERAL_USER, thread_ts, text: files.elsewhereNote(made) }).catch(() => {});
      else if (viaUrl) await respondUrl({ response_type: "ephemeral", text: "📎 I made a file for this but can't post files here. Ask me in #mio-digital-assistant to get it." }).catch(() => {});
      else await files.post(slack, thread_ts, made, log);
    }
  } catch (e) {
    if (heartbeat) clearInterval(heartbeat);
    usage.finish(usageId, { status: "error", duration_ms: Date.now() - usageStart, error: e.message });
    log("ask failed: " + e.message);
    // Self-heal a dead chat session: if resuming failed (session gone/expired),
    // forget it so the NEXT @mention re-reads the thread fresh and starts a new
    // session — don't drop the session on a transient timeout/rate-limit.
    let msg = `⚠️ Mio DA couldn't finish (${String(e.message).slice(0, 120)}).`;
    // ...but not a launcher failure: "/bin/sh: claude: command not found" matched "not found"
    // and wiped a live thread's session (2026-10-06).
    if (resumeSession && /resume|session|not found|no conversation|no such/i.test(String(e.message)) && !/command not found|ENOENT|spawn /i.test(String(e.message))) {
      forgetSession();
      msg = `⚠️ I lost this thread's chat session — @mention me again and I'll pick it back up from the thread.`;
      log(`cleared dead chat session for ${thread_ts}`);
    }
    if (viaUrl) await respondUrl({ response_type: "in_channel", text: msg }).catch(() => {});
    else if (statusTs) await slack.update({ ts: statusTs, text: msg }).catch(() => {});
  }
  process.exit(0);
})().catch((e) => { log("worker error:", e.message); process.exit(1); });

// thankYouReplay — replay real customer replies (inbound right after one of our outbound
// emails) from the last N days through the thank-you classifier, with what happened
// next as a rough label, to check thankYou.js before changing it or switching the
// closer on. Read-only. JSON lines on stdout; output holds customer text, so delete it.
//   node src/thankYouReplay.js [days=60] > /tmp/replies.jsonl

require("./env");
const axios = require("axios");
const { stripReply, isThankYouOnly } = require("./thankYou");
const hs = require("./hubspotTickets").createHubspotTickets();
const DAYS = Number(process.argv[2] || 60);
const H = { headers: { Authorization: `Bearer ${process.env.HUBSPOT_TOKEN}` }, timeout: 20000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const pipes = (await axios.get("https://api.hubapi.com/crm/v3/pipelines/tickets", H)).data.results;
  const closed = new Set(pipes.flatMap((p) => p.stages.filter((s) => s.metadata.ticketState === "CLOSED").map((s) => s.id)));
  const since = Date.now() - DAYS * 864e5;
  const ids = [];
  let after;
  do {
    const r = await axios.post("https://api.hubapi.com/crm/v3/objects/tickets/search", {
      filterGroups: [{ filters: [{ propertyName: "hs_lastmodifieddate", operator: "GTE", value: String(since) }] }],
      properties: ["hs_pipeline_stage"], sorts: [{ propertyName: "hs_lastmodifieddate", direction: "DESCENDING" }], limit: 100, ...(after ? { after } : {}),
    }, H);
    for (const t of r.data.results) ids.push({ id: t.id, closed: closed.has(t.properties.hs_pipeline_stage) });
    after = r.data.paging && r.data.paging.next && r.data.paging.next.after;
  } while (after && ids.length < 600);
  process.stderr.write(`tickets: ${ids.length}\n`);
  let n = 0;
  for (const t of ids) {
    let em;
    try { em = await hs.emails(t.id, 30); } catch (e) { await sleep(2000); continue; }
    for (let i = 1; i < em.length; i++) {
      const e = em[i], prev = em[i - 1];
      if (!e.inbound || prev.inbound || e.ts < since) continue;
      const text = stripReply(e.text);
      const v = isThankYouOnly(e.text);
      const rest = em.slice(i + 1);
      const nextOut = rest.find((x) => !x.inbound);
      const nextIn = rest.find((x) => x.inbound);
      console.log(JSON.stringify({
        ticket: t.id, ts: new Date(e.ts).toISOString(), words: text ? text.split(/\s+/).length : 0, text: text.slice(0, 400),
        match: v.match, reason: v.reason, last: i === em.length - 1, ticketClosed: t.closed,
        weRepliedAfter: nextOut ? Math.round((nextOut.ts - e.ts) / 36e5) + "h" : null,
        theyWroteAgain: nextIn ? Math.round((nextIn.ts - e.ts) / 36e5) + "h" : null,
      }));
      n++;
    }
    await sleep(150);
  }
  process.stderr.write(`pairs: ${n}\n`);
})().catch((e) => { process.stderr.write("ERR " + e.message + "\n"); process.exit(1); });

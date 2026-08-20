const { createSlackClient } = require("C:\\mio-surface-server\\src\\slackClient");
const { handleTicketEvent } = require("C:\\mio-surface-server\\src\\ticket");
const { runMioVaForTicket } = require("C:\\mio-surface-server\\src\\mioVaRunner");
const { InMemoryThreadMap } = require("C:\\mio-surface-server\\src\\threadMap");
(async () => {
  const slack = createSlackClient({});
  const store = new InMemoryThreadMap();
  const ticket = { id:"TEST-FEAS", subject:"Multi-currency pricing", body:"Is it possible to sell my membership in both USD and EUR?", type:"feasibility", url:"https://app.hubspot.com/contacts/ticket/TESTFEAS", createdAt:new Date().toISOString(), sourceType:"EMAIL", pipelineName:"TME - Support", stageName:"New" };
  await handleTicketEvent(ticket, { slack, store });
  const thread_ts = store.get("ticket","TEST-FEAS");
  await slack.post({ text:"🤖 Running Mio VA on this feasibility ticket…", thread_ts });
  const draft = await runMioVaForTicket(ticket);
  await slack.post({ text:"*🤖 Mio VA draft*\n"+draft.slice(0,3500), thread_ts });
  console.log("DRAFT POSTED to thread", thread_ts, "| draft length:", draft.length);
})().catch(e => console.log("ERR:", e.message));

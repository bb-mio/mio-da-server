require("C:\\mio-surface-server\\src\\index");
const { createHubspotClient } = require("C:\\mio-surface-server\\src\\hubspotClient");
const { runMioVaForTicket } = require("C:\\mio-surface-server\\src\\mioVaRunner");
const { classifyTicket } = require("C:\\mio-surface-server\\src\\classifier");
(async () => {
  const t = await createHubspotClient({}).fetchTicket("46683136386");
  t.type = classifyTicket(t);
  console.log(new Date().toISOString(), "starting standalone run, type:", t.type);
  try {
    const draft = await runMioVaForTicket(t, { onProgress: (a)=>console.log(new Date().toISOString(),"STEP:",a.slice(0,50)) });
    console.log(new Date().toISOString(), "DRAFT OK, length:", draft.length);
  } catch (e) { console.log(new Date().toISOString(), "RUN REJECTED:", e.message.slice(0,300)); }
  process.exit(0);
})().catch(e=>{console.log("OUTER ERR:", e.message); process.exit(1);});

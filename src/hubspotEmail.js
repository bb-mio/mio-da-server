// One-way "unsubscribe from ALL HubSpot email" for a contact, in EVERY brand, + a status read.
//
// The portal has two brands (HubSpot business units): 0, North Results / Stu, and 614947,
// membership.io. The legacy Email Subscriptions API (`unsubscribeFromAll`) only opts a contact out of
// the default brand: Kate (asunsti, ticket card button 2026-11-09) kept getting membership.io email
// until Zyra unsubscribed her by hand on 11-13 ("it appears that unsubscribing from all emails is only
// unsubscribing them from NR emails"). The Communication Preferences v4 API sets the brand-wide
// opt-out per business unit, so this does it for every brand, then reads each one back.
//
// ⚠️ This is opt-OUT ONLY. HubSpot deliberately blocks programmatic RE-subscribe
// ("You cannot subscribe an unsubscribed address", verified 2026-09-17), so a contact who's opted
// out can only opt back in themselves (a preferences page or form). Do NOT build a re-subscribe here;
// it's a compliance guardrail.

const API = "https://api.hubapi.com";
const BRAND_NAMES = { 0: "North Results", 614947: "membership.io" };

function createHubspotEmail({ token, http = require("axios") } = {}) {
  token = token || process.env.HUBSPOT_TOKEN;
  const cfg = () => ({ headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeout: 20000 });
  const enc = encodeURIComponent;
  const brandName = (id) => BRAND_NAMES[id] || `brand ${id}`;
  let defs = null;
  async function definitions() {
    if (!defs) defs = ((await http.get(`${API}/communication-preferences/v3/definitions`, cfg())).data || {}).subscriptionDefinitions || [];
    return defs;
  }
  async function brandIds() {
    const ids = [...new Set((await definitions()).map((d) => Number(d.businessUnitId || 0)))].sort((a, b) => a - b);
    return ids.length ? ids : [0];
  }
  async function brandOut(email, id) {
    const r = await http.get(`${API}/communication-preferences/v4/statuses/${enc(email)}/unsubscribe-all?channel=EMAIL&businessUnitId=${id}`, cfg());
    return ((r.data && r.data.results) || []).some((x) => x.status === "UNSUBSCRIBED");
  }

  // Brand-by-brand opt-out state, plus the legacy spam/bounce flags.
  async function getStatus(email) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    if (!email) throw new Error("email required");
    const [legacy, ids] = await Promise.all([
      http.get(`${API}/email/public/v1/subscriptions/${enc(email)}`, cfg()).then((r) => r.data || {}).catch(() => ({})),
      brandIds(),
    ]);
    const brands = [];
    for (const id of ids) brands.push({ id, name: brandName(id), out: await brandOut(email, id) });
    return { email: legacy.email || email, brands, optedOutOfAll: brands.every((b) => b.out), markedAsSpam: !!legacy.markedAsSpam, bounced: !!legacy.bounced };
  }

  // Opt the contact out of every brand they aren't already out of. Idempotent.
  // → { changed, alreadyOut, status, newlyOut, fallback: [brands done the old way], blocked: [brands it had no access to change] }
  async function unsubscribeAll(email) {
    const before = await getStatus(email);
    if (before.optedOutOfAll) return { changed: false, alreadyOut: true, status: before, newlyOut: [], fallback: [], blocked: [] };
    const fallback = [], blocked = [];
    for (const b of before.brands.filter((x) => !x.out)) {
      try {
        await http.post(`${API}/communication-preferences/v4/statuses/${enc(email)}/unsubscribe-all?channel=EMAIL&businessUnitId=${b.id}`, {}, cfg());
      } catch (e) {
        const s = e.response && e.response.status;
        if (s !== 401 && s !== 403) throw e;
        // No write access to the newer API: the legacy opt-out covers brand 0 (it ignores businessUnitId,
        // checked 2026-11-16); elsewhere, each active type. Without that access either (the private app
        // needs the communication_preferences write scope), the brand is reported, not thrown.
        if (b.id === 0) { await http.put(`${API}/email/public/v1/subscriptions/${enc(email)}`, { unsubscribeFromAll: true }, cfg()); fallback.push(b.name); continue; }
        try {
          for (const d of (await definitions()).filter((x) => Number(x.businessUnitId || 0) === b.id && x.isActive !== false)) {
            await http.post(`${API}/communication-preferences/v3/unsubscribe`, { emailAddress: email, subscriptionId: String(d.id) }, cfg());
          }
          fallback.push(b.name);
        } catch (e2) {
          const s2 = e2.response && e2.response.status;
          if (s2 !== 401 && s2 !== 403) throw e2;
          blocked.push(b.name);
        }
      }
    }
    const after = await getStatus(email);
    const was = new Map(before.brands.map((x) => [x.id, x.out]));
    return { changed: true, alreadyOut: false, status: after, newlyOut: after.brands.filter((x) => x.out && !was.get(x.id)).map((x) => x.name), fallback, blocked };
  }

  return { getStatus, unsubscribeAll };
}

module.exports = { createHubspotEmail, BRAND_NAMES };

// One-way "unsubscribe from ALL HubSpot email" for a contact, + a status read.
// Uses the DA's existing HUBSPOT_TOKEN (Bearer) via the legacy Email Subscriptions
// API. `PUT {unsubscribeFromAll:true}` sets the contact's portal-wide opt-out
// (unsubscribeFromPortal), covering every subscription in one call.
//
// ⚠️ This is opt-OUT ONLY. HubSpot deliberately blocks programmatic RE-subscribe
// ("You cannot subscribe an unsubscribed address" — verified 2026-09-17), so a
// contact who's opted out can only opt back in themselves (a preferences page /
// form). Do NOT try to build a re-subscribe here; it's a compliance guardrail.

const axios = require("axios");
const BASE = "https://api.hubapi.com/email/public/v1/subscriptions";

function createHubspotEmail({ token } = {}) {
  token = token || process.env.HUBSPOT_TOKEN;
  const auth = () => ({ headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeout: 15000 });

  // Current portal-wide email state for an address.
  async function getStatus(email) {
    if (!token) throw new Error("HUBSPOT_TOKEN not set");
    if (!email) throw new Error("email required");
    const r = await axios.get(`${BASE}/${encodeURIComponent(email)}`, auth());
    const d = r.data || {};
    return {
      email: d.email || email,
      subscribed: d.subscribed,
      optedOutOfAll: !!d.unsubscribeFromPortal, // the "opted out of ALL email" flag
      markedAsSpam: !!d.markedAsSpam,
      bounced: !!d.bounced,
    };
  }

  // Opt the contact out of ALL portal email. Idempotent: if already out, makes no
  // call. Returns { changed, alreadyOut, status }.
  async function unsubscribeAll(email) {
    const before = await getStatus(email);
    if (before.optedOutOfAll) return { changed: false, alreadyOut: true, status: before };
    await axios.put(`${BASE}/${encodeURIComponent(email)}`, { unsubscribeFromAll: true }, auth());
    return { changed: true, alreadyOut: false, status: await getStatus(email) };
  }

  return { getStatus, unsubscribeAll };
}

module.exports = { createHubspotEmail };

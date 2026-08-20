// Community member email lookup — for escalating a post into a HubSpot ticket.
//
// WHY THIS IS A SEPARATE TOKEN. The community hub session cannot supply emails at
// all: HubAudienceResource (app/Http/Resources/Api/HubAudienceResource.php) has no
// `email` branch under any condition — not for moderators, not for hub owners — so
// comments, /member/{hash} and the member directory all come back without one. The
// only surface that carries emails is the app-side team API, and the community hub
// belongs to team 65314 while the DA's owner token sits on team 66252 (cross-team
// reads 403).
//
// Team context is USER state, not token state, so having the server switch teams
// per lookup would move Brandon's own active team out from under his other tools.
// Instead this takes an OPTIONAL token issued from an account that already lives on
// team 65314. Unset -> emailFor() returns null and the cards simply omit the line.

const axios = require("axios");

const APP_BASE = "https://app.membership.io";

function createMemberDirectory({ token, store, log = console.log } = {}) {
  token = (token || process.env.MIO_COMMUNITY_TOKEN || "").trim();

  // Emails don't change often and the same handful of members recur, so cache
  // per audience hash. A miss is cached as "" so we don't re-ask every poll;
  // a FAILURE is not cached, so a bad token self-heals once it's fixed.
  async function emailFor(audienceHash) {
    if (!token || !audienceHash) return null;
    const key = `cemail:${audienceHash}`;
    const cached = store && store.getMeta ? store.getMeta(key) : undefined;
    if (cached !== undefined) return cached || null;
    try {
      const r = await axios.get(`${APP_BASE}/api/audience/${audienceHash}`, {
        headers: { Authorization: `Bearer ${token}`, accept: "application/json" },
        timeout: 10000,
      });
      const d = (r.data && (r.data.data || r.data)) || {};
      const email = d.email || null;
      if (store && store.setMeta) store.setMeta(key, email || "");
      return email;
    } catch (e) {
      const code = e.response ? e.response.status : e.message;
      log(`member email lookup failed for ${audienceHash} (${code})` +
          (code === 403 || code === 404 ? " — is MIO_COMMUNITY_TOKEN on the Membership.io Team (65314)?" : ""));
      return null;
    }
  }

  return { emailFor, enabled: !!token };
}

module.exports = { createMemberDirectory };

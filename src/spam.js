// Lightweight, conservative spam heuristic for inbound support tickets.
// Goal: flag obvious cold-marketing / SEO / crypto / pharma solicitations that
// aren't real support requests — WITHOUT false-flagging genuine tickets. It only
// annotates (adds a "Possible Spam" banner); it never drops or hides a ticket.

// Phrases that, on their own, are a strong spam signal in a product support inbox.
const STRONG = [
  /\bseo\b/, /search engine ranking/, /first page of google/, /rank(?:ing)? (?:your|on google)/,
  /back ?links?/, /link ?building/, /guest post/, /\bdo-?follow\b/,
  /increase (?:your )?(?:traffic|sales|visibility)/, /boost your (?:website|traffic|business|ranking)/,
  /web(?:site)? (?:design|development) services/, /app development services/, /digital marketing/,
  /business proposal/, /collaboration opportunity/, /partnership opportunity/,
  /bitcoin|crypto(?:currency)?|forex\b|binary option/, /investment opportunity/,
  /\bviagra\b|\bcialis\b|online pharmacy/, /\bcasino\b|online gambling/,
  /lead generation services/, /we can (?:help )?(?:you )?rank/,
  // Cold sales / influencer / collab outreach landing in a SUPPORT queue.
  /potential collaboration/, /\bugc creator\b/, /content creator/,
  /your (?:work|content|approach|philosophy|membership|brand)[^.]{0,40}stood out/,
  /complete our \d+[- ]question survey/, /i'?d love to (?:collaborate|partner|work with)/,
  /media collaboration/, /collaboration invitation/,
  // Account/page-block phishing (Facebook "Community Standards" scare).
  /your (?:page|account) (?:will be|has been|is scheduled to be) (?:blocked|deleted|disabled|unpublished|removed|suspended)/,
  /community standards/, /page will be (?:blocked|deleted|disabled)/,
  // Fake "Meta for Business" / Facebook / Instagram ad-account phishing.
  /meta (?:for business|platforms|ads|sup(?:p?ort)?|business suite)\b/,
  /ad account (?:is |has been )?(?:disabled|blocked|restricted|paused|deactivat|suspended|limited)/,
  /(?:business|ad) account has been (?:restricted|disabled|suspended|blocked)/,
  /advertising limited access/, /restricted from advertising/, /limited access to (?:your )?ad/,
  /compliance notice/, /trademark (?:misuse|infringement)/, /brand impersonation/,
  /non[- ]compliant advertising/, /page deletion notice/, /ads? policy violation/,
  /your ads? (?:have|has) been paused/, /copyright violation/,
  // Review-management scams ("Reviews Dropping on Your Profile?", "Expert In Authentic Reviews").
  /\b(?:negative|bad|harmful|fake|authentic|permanent|1[- ]star|5[- ]star|one[- ]star|five[- ]star) (?:google |trustpilot |online )?reviews?\b/,
  /\breviews? (?:dropping|disappearing|turning customers away|pulling down|getting more attention|damaging)\b/,
  /\b(?:trustpilot|glassdoor)\b[^.\n]{0,60}\breviews?\b/, /\breview score\b/, /\bprofile warnings?\b/,
  // Meta "verified badge" bait ("The page X is now eligible to receive...", "blue page activity").
  /\b(?:eligible|selected|approved) (?:to receive|for) (?:the |a )?(?:blue|verified|verification|meta[- ]verified)\b/,
  /\bblue (?:page activity|badge|tick|check ?mark)\b/, /\bmeta[- ]verified\b/, /\bverified[- ]badge\b/, /\bp[aá]gina azul\b/,
  // Logistics / voicemail phishing ("Consignment Update CL-...", "You have received a New Voice Mail").
  /\bconsignment (?:update|notice|details)\b/, /\blogistics (?:overview|update|notice)\b/,
  /\bnew voice ?mail\b/, /\bvoice ?mail (?:received|notification|message waiting)\b/,
  // Paid-collab / ad-list pitches.
  /\bpaid collaboration\b/, /\bsponsored (?:post|content|collaboration)\b/, /\bpartnership proposal\b/,
  /\bmillions of emails\b/, /\badvertise to millions\b/, /\bget featured on\b/,
];

// Weaker signals — need to accumulate (or pair with a link) to flag.
const WEAK = [
  /i (?:came across|stumbled upon|was browsing|visited|checked out) your (?:website|site)/,
  /i (?:noticed|found) (?:that )?your (?:website|site)/,
  /reaching out to (?:offer|introduce)/,
  /no obligation|risk[- ]free|100% free|money[- ]back/,
  /kindly (?:revert|respond|reply)/,
  /dear (?:sir|madam|owner|webmaster)/,
  /unsubscribe|opt[- ]?out/,
  /while reviewing/, /\b\d{2,3}% off\b/, /across (?:tiktok|instagram|youtube)/,
  /\bfree sample\b/, /\border inquiry\b/,
];

const URL_RE = /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|biz|info|xyz|ru|cn)\b/gi;

// Domains that carry NO spam signal in our own support inbox. Counting raw URL
// matches flagged real customers constantly: "my hub is
// https://hub-k5wyn4rp0e.membership.io" scored 3 "links", and a ticket that
// merely mentions membership.io plus the sender's own signature scored 7-9.
const OWN_DOMAINS = new Set([
  "membership.io", "searchie.io", "searchie.com", "hubspot.com", "member.dev",
]);

const DOMAIN_RE = /\b((?:[a-z0-9-]+\.)+(?:com|net|org|io|biz|info|xyz|ru|cn|co|app|dev|me|ai))\b/gi;

// Count DISTINCT third-party domains rather than regex hits. Three different
// outside domains is a real solicitation signal; saying "membership.io" five
// times is not, and neither is the sender's own address in their signature.
function externalDomains(text, senderDomain = "") {
  const found = new Set();
  let m;
  DOMAIN_RE.lastIndex = 0;
  while ((m = DOMAIN_RE.exec(text)) !== null) {
    const parts = m[1].toLowerCase().split(".");
    const root = parts.slice(-2).join(".");        // strip subdomains
    if (OWN_DOMAINS.has(root)) continue;
    if (senderDomain && root === senderDomain) continue;
    found.add(root);
  }
  return found;
}

// Senders dressed up as a big brand on a domain that isn't the brand's
// (meta283@facebook-business-verified-badge.com, support4@capcut-security.win).
// Tokens are matched whole ("meta", not "metamorphosis-coaching.com"); longer
// brand names may carry a suffix ("capcutpro"). Free mail hosts are skipped, so a
// googlemail.com customer or a gmail user called googlefan isn't caught.
const BRANDS = {
  meta: ["meta.com", "facebook.com", "facebookmail.com", "fb.com"], facebook: ["facebook.com", "facebookmail.com", "fb.com", "meta.com"],
  instagram: ["instagram.com", "facebookmail.com"], capcut: ["capcut.com"], tiktok: ["tiktok.com"], paypal: ["paypal.com"],
  google: ["google.com", "youtube.com"], youtube: ["youtube.com", "google.com"], microsoft: ["microsoft.com"], stripe: ["stripe.com"],
};
function brandImpersonation(email, freeProviders) {
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  const local = email.slice(0, at), domain = email.slice(at + 1);
  if (freeProviders.has(domain)) return null; // gmail/googlemail etc. are real mailboxes, never a lookalike
  const toks = [...domain.split(/[.-]/), ...local.split(/[._+-]/)]
    .map((t) => t.replace(/\d+$/, "")).filter(Boolean);
  for (const [brand, official] of Object.entries(BRANDS)) {
    const hit = toks.some((t) => t === brand || (brand.length >= 6 && t.startsWith(brand)));
    if (hit && !official.some((d) => domain === d || domain.endsWith("." + d))) return brand;
  }
  return null;
}

const { cleanBody } = require("./format");

// Free / shared mail hosts — NEVER denylist a whole one of these off a single
// spam mark (a real customer could be on gmail). Domain training only applies
// to non-free domains.
const FREE_PROVIDERS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "ymail.com", "icloud.com", "me.com", "mac.com", "aol.com",
  "proton.me", "protonmail.com", "gmx.com", "mail.com", "yandex.com", "zoho.com",
]);

// --- learning from the CONTENT of marked spam --------------------------------
//
// Training on sender/domain alone barely helps: spammers rotate addresses, and
// free hosts (gmail) are deliberately never denylisted, so a scam resent from a
// fresh burner used to score ZERO. What actually repeats is the TEXT. These
// compare a new ticket against the bodies of everything an agent has marked.

// Common English + support-desk vocabulary that carries no spam signal. Without
// this, "please"/"account"/"membership" dominate every overlap score and real
// customer tickets start matching scams.
const STOP = new Set([
  "the","and","for","you","your","yours","our","ours","are","was","were","have","has","had","not",
  "but","with","that","this","these","those","from","they","them","their","there","here","what",
  "when","where","which","while","would","could","should","will","can","cant","dont","doesnt",
  "about","into","over","then","than","also","just","like","some","any","all","its","his","her",
  "been","being","does","did","how","why","who","whom","get","got","out","off","own","too","very",
  "hello","thanks","thank","regards","best","dear","sincerely","hope","well","please","kindly",
  // product vocabulary — appears in spam and genuine tickets alike
  "membership","member","members","hub","hubs","video","videos","account","support","team",
  "page","pages","content","email","emails","site","website","link","links","help","course",
  "courses","platform","customer","customers","user","users","time","need","want","know","make",
]);

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 4 && w.length <= 24 && !STOP.has(w) && !/^\d+$/.test(w));
}

// Adjacent token pairs, e.g. "reputation management", "trustpilot profile".
function bigrams(toks) {
  const out = [];
  for (let i = 0; i + 1 < toks.length; i++) out.push(`${toks[i]} ${toks[i + 1]}`);
  return out;
}

// Overlap coefficient, not Jaccard: |A∩B| / min(|A|,|B|). A short scam quoted
// inside a longer ticket still scores high, which Jaccard would dilute away.
function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let hits = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of small) if (big.has(t)) hits++;
  return hits / small.size;
}

// Rebuilding the corpus for every ticket in a 300-ticket poll would be wasteful,
// so cache it and invalidate on (row count + newest timestamp) — a new mark takes
// effect on the very next poll.
let _corpus = { key: null, docs: [], terms: new Set() };

function corpusFor(store) {
  if (!store || typeof store.spamMarks !== "function") return null;
  let rows;
  try { rows = store.spamMarks() || []; } catch { return null; }
  if (!rows.length) return null;

  const key = `${rows.length}|${rows[0].ts || ""}`;
  if (_corpus.key === key) return _corpus;

  const docs = [];
  const seenIn = new Map(); // PHRASE -> how many distinct marked spams contain it
  for (const r of rows) {
    const toks = tokenize(`${r.subject || ""} ${r.body || ""}`);
    const set = new Set(toks);
    if (set.size < 6) continue;             // too thin to compare against
    docs.push(set);
    for (const p of new Set(bigrams(toks))) seenIn.set(p, (seenIn.get(p) || 0) + 1);
  }
  // PHRASES, not single words. Single tokens were tried and were a disaster: with
  // a ~16-mark corpus, "appears in 2+ marked spams" selects for ordinary English
  // (through, reply, quick, details, people, already, follow…), and every real
  // customer email trips 3+ of them. It caused 4 confirmed false positives on
  // genuine billing/access tickets. A shared two-word phrase is far rarer.
  const terms = new Set();
  for (const [p, n] of seenIn) if (n >= 2) terms.add(p);

  _corpus = { key, docs, terms };
  return _corpus;
}

// Exposed for tests — lets a suite start from a clean cache.
function _resetCorpusCache() { _corpus = { key: null, docs: [], terms: new Set() }; }

// Normalize a ticket's sender into { email, domain } (lowercased).
function senderParts(ticket = {}) {
  const email = String(ticket.senderEmail || "").trim().toLowerCase();
  const at = email.lastIndexOf("@");
  return { email, domain: at > 0 ? email.slice(at + 1) : "" };
}

// Returns { spam: boolean, score: number, reasons: string[] }.
// opts.store (optional): consult accumulated "Mark as Spam" training signals.
function detectSpam(ticket = {}, { store } = {}) {
  const cleanedBody = cleanBody(ticket.body).replace(/\[image:[^\]]*\]/gi, " ");
  const subject = String(ticket.subject || "");
  const raw = `${subject}\n${cleanedBody}`;         // case + script preserved
  const text = raw.toLowerCase();                    // for English keyword match
  if (!text.trim()) return { spam: false, score: 0, reasons: [] };

  const reasons = [];
  let score = 0;
  // "AI Chat Escalation" tickets are our hub AI chat summarising a member's own
  // question, so keyword rules don't apply; only what agents taught (sender marks).
  const system = /^\s*AI Chat Escalation\s*$/i.test(subject);

  if (!system) {
    for (const re of STRONG) {
      if (re.test(text)) { score += 3; reasons.push("marketing/solicitation language"); break; }
    }
    for (const re of WEAK) {
      if (re.test(text)) { score += 1; reasons.push("cold-outreach phrasing"); break; }
    }

    const brand = brandImpersonation(senderParts(ticket).email, FREE_PROVIDERS);
    if (brand) { score += 3; reasons.push(`sender impersonates ${brand}`); }

    // CJK flood — membership.io is an English platform; a ticket dominated by
    // Chinese/Japanese characters is the invoice/WeChat spam wave, not a customer.
    const cjk = (raw.match(/[㐀-鿿豈-﫿＀-￯]/g) || []).length;
    if (cjk >= 8) { score += 3; reasons.push("non-Latin (CJK) spam text"); }
    if (/增值税|发票|微信|薇信|请设置拒收|正规|开票/.test(raw)) { score += 3; reasons.push("invoice/WeChat spam"); }

    // Subject that is JUST an email address (the @tribehub.com flood).
    if (/^\s*[^\s@]+@[^\s@]+\.[^\s@]+\s*$/.test(subject)) { score += 3; reasons.push("subject is an email address"); }

    // Meta/Facebook/Instagram + an account-action/violation term = ad-account
    // phishing. Requires BOTH so legit "connect my Instagram/Facebook" tickets
    // (no violation/restriction language) don't trip it.
    if (/\b(?:meta|facebook|instagram)\b/.test(text) &&
        /(?:ad account|ads? polic|policy violation|community standard|compliance notice|restricted from advert|trademark|impersonation|page deletion|deactivation notice|non[- ]complian|limited access|appeal (?:your|this)|suspended from|copyright violation|account (?:needs |requires )?verif|verify your (?:account|business|page))/.test(text)) {
      score += 3; reasons.push("Meta/Facebook account-action phishing");
    }

    const outside = externalDomains(raw, senderParts(ticket).domain);
    const links = outside.size;
    if (links >= 3) { score += 2; reasons.push(`${links} external domains`); }
    else if (links >= 1 && cleanedBody.length < 160) { score += 1; reasons.push("link + very short body"); }
  }

  // Learned signals from agents' "Mark as Spam" (sender = exact, near-certain;
  // domain only when it's not a free/shared host).
  if (store && store.spamKnown) {
    const { email, domain } = senderParts(ticket);
    if (email && store.spamKnown("sender", email) > 0) { score += 5; reasons.push("sender marked spam before"); }
    if (domain && !FREE_PROVIDERS.has(domain) && store.spamKnown("domain", domain) > 0) { score += 3; reasons.push("domain marked spam before"); }
  }

  // CONTENT match against previously marked spam — the part that survives a
  // change of sender address.
  const corpus = system ? null : corpusFor(store);
  if (corpus) {
    const mine = new Set(tokenize(raw));
    // Short tickets overlap with anything by chance; require real substance.
    if (mine.size >= 10) {
      let best = 0;
      for (const doc of corpus.docs) {
        if (doc.size < 10) continue;
        const o = overlap(mine, doc);
        if (o > best) best = o;
      }
      // Graduated, because "resent verbatim" and "vaguely similar" are not the
      // same evidence. Only a near-duplicate of something an agent personally
      // marked is strong enough to flag on its own.
      if (best >= 0.75) { score += 3; reasons.push("near-duplicate of spam marked before"); }
      else if (best >= 0.45) { score += 2; reasons.push("closely matches spam marked before"); }

      // Phrases that recur across separate marked spams ("reputation management",
      // "trustpilot profile"). Requires TWO distinct shared phrases: a single
      // coincidental pair like "let know" must never be enough on its own.
      if (corpus.terms.size) {
        const mineBigrams = new Set(bigrams(tokenize(raw)));
        let hits = 0;
        for (const p of mineBigrams) if (corpus.terms.has(p)) hits++;
        if (hits >= 2) { score += 1; reasons.push("recurring spam phrasing"); }
      }
    }
  }

  // De-duplicate reason strings while preserving order.
  const seen = new Set();
  const uniq = reasons.filter((r) => (seen.has(r) ? false : seen.add(r)));

  // An agent said "Not spam" for this sender: never flag them again.
  if (store && store.spamKnown) {
    const { email } = senderParts(ticket);
    if (email && store.spamKnown("ham_sender", email) > 0) return { spam: false, score, reasons: uniq, ham: true };
  }
  return { spam: score >= 3, score, reasons: uniq };
}

module.exports = { detectSpam, senderParts, FREE_PROVIDERS, tokenize, overlap, bigrams, externalDomains, brandImpersonation, _resetCorpusCache };

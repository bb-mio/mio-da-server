// commonCases — the support requests that keep coming back, and how we handle each
// (Brandon, 2026-10-06). Jev matches a new ticket to one (src/jev.js, same call as spam
// and type); the card shows the case and what to check first, and the case's playbook
// goes into the draft.
//
// Picked from 225 labelled support tickets (late Sept to early Oct 2026): each case came
// up 3+ times. Playbooks come from our own replies on those tickets and from confirmed
// findings. They say what to check and how we usually answer, never a verdict: the
// ticket in front of you can still be different. Edit freely; `match` is what Jev reads.

const CASES = [
  {
    id: "cancel", name: "Cancel subscription or trial",
    match: "The writer wants to cancel or stop their own membership.io subscription, plan or free trial, or can't find how to (for example the Cancel button is greyed out).",
    check: [
      "Chargebee: plan, status, renewal date (a renewal charged in the last 14 days usually means they want that payment back too, even if they only wrote \"cancel\"), and whether it is a trial with no card (then nothing will be charged; the trial just ends)",
      "Their other email threads, in case they already asked to cancel there",
      "Black Friday 2025 annual plans renewed at list price in Nov 2026 ($294 to $490, $714 to $1,190, $1,314 to $2,190) with no reminder email",
      "Summit plan = TME+ and membership.io bundled: cancelling TME+ cancels the bundled membership.io plan",
    ],
    answer: [
      "Greyed-out Cancel button: it unlocks once the cancellation terms are acknowledged.",
      "Already set not to renew: say so, with the date access runs to.",
      "Before the end date: when a subscription ends, stored content is eventually deleted, so suggest downloading videos, audio and transcripts first (https://help.membership.io/control-transcript-audio-and-video-downloads).",
      "If they may come back: the Pause plan, $10/month, keeps content, hubs and audiences (https://help.membership.io/cancelling-an-account-vs-pausing-a-plan).",
      "Ask what's prompting the cancellation. Churn is a caution case: run check.py and escalate if it fires.",
    ],
  },
  {
    id: "refund", name: "Refund request or disputed charge",
    match: "The writer asks for a refund, says they were charged after cancelling, or reports a charge they don't recognise or didn't authorise.",
    check: [
      "Chargebee and Stripe for a charge matching their name and email; for an unrecognised charge get amount, date and card last 4 (we can't search by full card number)",
      "Their other email threads: a cancellation often lives on another thread; a coaching program and the membership.io subscription are separate",
      "Old Kajabi-connected Stripe gateway: charges there are outside our system",
      "Already disputed with their bank (a chargeback): the evidence for Stripe comes from dispute.js (capabilities.md)",
      "\"No renewal reminder\": check whether one was actually sent (Chargebee's subscription_renewal_reminder event is not an email; the Nov 2026 membership.io annual renewals got no reminder email). Report it as a fact for whoever decides",
    ],
    answer: [
      "Refunds are a human decision; gather the facts, don't promise one.",
      "Policy is no refunds; explain why warmly and link https://resources.membership.io/refund; offer the Pause plan when it fits.",
      "No matching charge on our side: say so and suggest they keep working with their bank.",
      "Workshop VIP payments after the Nov 2 workshop was cancelled were refunded on request (5 to 10 business days).",
    ],
  },
  {
    id: "delete-account", name: "Delete an account made by mistake",
    match: "The writer created a membership.io account by mistake, or doesn't want the account they made, and asks for it to be deleted or their data removed.",
    check: [
      "Which account (email) and that it isn't someone's paid, in-use account",
      "Deleting is done by a human with admin access; the DA can't",
    ],
    answer: [
      "After it's deleted: confirm it, and say that if they still look logged in it's the browser's cached session; logging out ends it and they won't be able to log back in.",
      "Optional: ask what led them not to go ahead.",
    ],
  },
  {
    id: "card-update", name: "Card update or payment confirmation",
    match: "A membership.io customer says they updated their card or paid by transfer and asks us to confirm it went through, or can't log in to update their payment details.",
    check: ["Chargebee: latest invoice and subscription status"],
    answer: [
      "Paid: confirm it went through.",
      "Not yet: there's a 14-day grace period from the date the payment was due, so they have time.",
    ],
  },
  {
    id: "paid-no-access", name: "Member paid but wasn't added or can't get in",
    match: "A hub owner says someone paid for their hub or course but wasn't added as a member, shows as pending, or can't get access.",
    check: [
      "The buyer's email, then their member record: Pending with no password = they haven't finished setting up their login, they do have access",
      "How they paid: a Stripe Payment Link on a ONE-TIME price charges but adds nobody (known; the hub's own checkout works)",
      "Paid, then shows canceled within seconds while Stripe says Active = the subscription sync race (SRCH-7575)",
      "Loki 'Hub Registration' line for that hub at signup time shows whether they self-registered",
    ],
    answer: [
      "Ask for the buyer's email and the Stripe receipt if we don't have them.",
      "Pending: explain it means login not set up yet, and point them to the welcome email or Forgot password, Send Magic Link.",
      "One-time Payment Link: say it's known on our side, use the hub's checkout for one-time prices.",
    ],
  },
  {
    id: "join-without-paying", name: "Members joining without paying",
    match: "A hub owner says people can join or get into their hub without paying, or wants to remove or hide the free plan.",
    check: [
      "The hub's prices: the built-in free tier is on every hub and is often the only plan, or still visible at checkout",
      "Segments gating paid content: Plans, not Products (Products counts unfinished checkouts as buyers)",
    ],
    answer: [
      "The free plan can't be deleted but can be hidden: Payments > Pricing > Customize in editor, eye icon, Nobody.",
      "Selling through an external cart: set the Register page to Hidden.",
      "Give the steps; don't change their hub for them.",
    ],
  },
  {
    id: "member-login", name: "Member can't log in",
    match: "A member, or a hub owner about a member, can't log in: magic link or welcome email not arriving, credentials not recognised, stuck in a login loop.",
    check: [
      "The member's email and their record: never finished first login (no password) is common, even years later",
      "Hub using its own email host (Settings > Emails > Email Configuration): a warning there means welcome and magic-link emails aren't sending",
      "Which link they use: login page vs Register URL; a different email than they joined with gives 'credentials do not match'",
    ],
    answer: [
      "Ask for the member's email and a screenshot including the address bar if we don't have them.",
      "Try a private/incognito window (saved passwords cause most mismatches); Forgot your password? then Send Magic Link.",
    ],
  },
  {
    id: "unsubscribe", name: "Unsubscribe from our emails",
    match: "The writer wants to stop receiving emails from us or unsubscribe from a mailing list or community updates.",
    check: [
      "Which emails: Membership.io Community updates (the DA's unsubscribe action can do it) or a marketing list (opt them out of that email in HubSpot)",
    ],
    answer: ["Confirm they've been opted out of that email; keep it short."],
  },
  {
    id: "tme-access", name: "TME or workshop access, replays or schedule",
    match: "About a Membership Experience (TME) program or workshop: where the replays or recordings are, a session link or schedule, or confusion about what they bought and where to log in.",
    check: [
      "Which program: last year's workshop recordings are in The Membership Workshop hub (hub.membershipworkshop.com), Parts 1 to 3; the Big 3 Bundle = last year's VIP replays",
      "AI Foundation Bundle and AI workshops live in The Creator Lab (hub.member.dev/creator-lab), a separate login",
      "Which hubs they already have access to, and the date of the event they mean (the Nov 2 workshop was cancelled; Oct 5 was an old planned date)",
    ],
    answer: [
      "Say which hub has what, with each login link; for login trouble: Forgot your password? then Send Magic Link.",
      "Anyone who already has The Membership Workshop gets the Big 3 too. Never call the free recordings 'VIP recordings'.",
    ],
  },
  {
    id: "mobile-playback", name: "Videos won't play on iPhone, iPad or Safari",
    match: "Videos won't start, buffer forever or stop right away on iPhone, iPad, Safari or iOS, while they play on desktop. Not other video problems (resume position, downloads, view counts, uploads).",
    check: [
      "Device, iOS version and browser; iOS 27 has a known playback issue on the older player",
      "Chargebee subscription entitlement player-v2 for the account (a per-account override, not part of any plan)",
    ],
    answer: [
      "The fix we've applied: move the account to the latest video player (a human with Chargebee access does it), then ask the member to fully close the browser and test again.",
    ],
  },
  {
    id: "zoom-import", name: "Zoom recordings not importing",
    match: "New Zoom recordings aren't showing up or importing into their library.",
    check: [
      "The Zoom folder's sync setting and last sync: since Sep 4 2026, folders with auto-import off get no scheduled check (SRCH-7660), so nothing new appears until a manual Sync",
      "Run integrationWatch.js check zoom for vendor changes",
    ],
    answer: [
      "Manual Sync: Library, three dots next to the Zoom folder, Sync (https://help.membership.io/sync-your-folder-for-new-content); it's known on our side and escalated.",
      "Expect it to come back after their next recording until the fix ships.",
    ],
  },
];

const byId = new Map(CASES.map((c) => [c.id, c]));
// Tested 2026-10-06 on 100 labelled tickets (61 in a case): at 0.8, 60 notes shown and 54 matched
// the label; most of the rest were label gaps where Jev's pick fit. The two plainly wrong notes
// were at 0.72 (now under the cut) and a resume-position ticket called iPhone playback (match
// line since narrowed). 0.7 added only that 0.72 one.
const MIN = () => Number(process.env.JEV_CASE_MIN || 0.8);
const pct = (p) => `${Math.round(p * 100)}%`;

// What Jev chooses between: each case's description, plus "none".
function criteria() {
  return { ...Object.fromEntries(CASES.map((c) => [c.id, c.match])), none: "None of these, or not a support request." };
}

// The case Jev picked, when confident. `jv` is a stored judgment (jev:<ticketId>).
function caseFor(jv) {
  if (!jv || !jv.caseId || jv.caseId === "none" || !(jv.caseConfidence >= MIN())) return null;
  const c = byId.get(jv.caseId);
  return c ? { ...c, p: jv.caseConfidence } : null;
}

// The card's line: the case and what to check first.
function cardNote(c) {
  return `📋 *Common case:* ${c.name} (Jev ${pct(c.p)}). Check first: ${c.check.slice(0, 2).join("; ")}.`;
}

// The draft's context block.
function playbook(c) {
  return [
    `== COMMON CASE (Jev, ${pct(c.p)} sure): ${c.name} ==`,
    "How we usually handle this, from our past replies and confirmed findings. Verify it against THIS ticket; if the ticket is different, ignore it.",
    "Check:", ...c.check.map((x) => `- ${x}`),
    "Answer:", ...c.answer.map((x) => `- ${x}`),
  ].join("\n");
}

module.exports = { CASES, criteria, caseFor, cardNote, playbook };

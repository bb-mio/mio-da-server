// thankYou — is a customer's latest email JUST a thank-you (safe to auto-close)?
// Deliberately strict: a false "yes" closes a real customer's open question.
// Anything borderline returns false and the ticket falls under normal SLA.

const QUOTE_MARKERS = [
  // "On Mon, Sep 28, 2026 at … wrote:". Gmail wraps this line ("… <\r\nme@x.com> wrote:"), so it may span line breaks.
  /\bOn\s(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|\d{1,2}[\/.-]|[A-Z][a-z]{2,8}\s\d)[\s\S]{0,240}?\bwrote:/i,
  /^\s*From:\s/im,
  /-{2,}\s*Original Message\s*-{2,}/i,
  /\bLe\s[^\n]{0,160}?a écrit\s*:/i,
  /\bEl\s[^\n]{0,160}?escribió\s*:/i,
  // Any language: a line with an address in <>, a date/time digit, ending in ":"
  // ("Stu McLaren <stu@x> escreveu em ter., 29/09/2026 às 13:44 :", "Am … schrieb … <x@y>:").
  /^(?=[^\n]*<[^>\s]+@[^>\s]+>)(?=[^\n]*\d)[^\n]*:[ \t]*$/m,
  /^\s*Sent from my\b/im,
  /^_{5,}\s*$/m,
];
const SIGN_OFF = /^(?:thanks|thank you|many thanks|thanks again|cheers|best|regards|kind regards|warm regards|warmly|sincerely|xo+|with gratitude)[\s,!.]*$/i;

function stripReply(text) {
  let s = String(text || "").replace(/\r\n?/g, "\n");
  let cut = s.length;
  for (const re of QUOTE_MARKERS) { const m = re.exec(s); if (m && m.index < cut) cut = m.index; }
  s = s.slice(0, cut);
  let lines = s.split("\n").filter((l) => !/^\s*>/.test(l)).map((l) => l.trim());
  const dash = lines.findIndex((l) => l === "--" || l === "-- ");
  if (dash >= 0) lines = lines.slice(0, dash);
  const off = lines.findIndex((l) => SIGN_OFF.test(l));
  if (off >= 0) lines = lines.slice(0, off + 1); // keep the sign-off line, drop name/phone/links below it
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

const THANKS = /\b(?:thanks|thank\s?you|thx|ty|cheers|appreciate(?:d| it)?|grateful|all set|all good|all done|that worked|works now|working now|perfect|sorted|resolved|got it|brilliant|awesome)\b/i;
const BLOCK = /\?|n't\b|\b(?:still|not|no longer|never|issues?|problems?|errors?|broken|bug|but|however|although|also|another|questions?|please advise|how|when|why|where|can you|could you|would you|will you|urgent|asap|refund|cancel|wait|waiting|pending|updates?|let me know|let you know|hear back|hear from|look forward|try|trying|test|testing|see if|follow up|soon)\b/i;
// Thanks FOR an update is closure ("Thanks for the update, Brandon. Crossing my fingers",
// Doug Lietz on 2026-10-01, a reply to "a fix has been released"). It is taken out before
// the block check, so "update" still blocks when it's asked for ("any update?").
const THANKS_FOR_UPDATE = /\b(?:thanks|thank\s?you|appreciate)(?:\s+(?:so|very)\s+much)?(?:\s+for)?\s+(?:the|your|this|that)\s+(?:quick\s+|speedy\s+|kind\s+)?updates?\b/gi;
const DETAILS = /https?:\/\/|www\.|\S+@\S+\.\S+|\d{3,}/i;
const MAX_WORDS = 30;

function isThankYouOnly(raw) {
  const text = stripReply(raw);
  if (!text) return { match: false, reason: "empty" };
  const words = text.split(/\s+/).length;
  if (words > MAX_WORDS) return { match: false, reason: `too long (${words} words)` };
  if (!THANKS.test(text)) return { match: false, reason: "no thanks/closure phrase" };
  const b = text.replace(THANKS_FOR_UPDATE, "thanks").match(BLOCK);
  if (b) return { match: false, reason: `contains "${b[0]}"` };
  if (DETAILS.test(text)) return { match: false, reason: "new details (link, email or number)" };
  return { match: true, reason: "thanks only", text };
}

module.exports = { stripReply, isThankYouOnly };

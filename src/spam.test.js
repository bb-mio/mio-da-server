const test = require("node:test");
const assert = require("node:assert");
const { detectSpam, brandImpersonation, FREE_PROVIDERS, _resetCorpusCache } = require("./spam");

const t = (subject, body = "", senderEmail = "someone@example.org") => ({ subject, body, senderEmail });
const spam = (tk, opts) => { _resetCorpusCache(); return detectSpam(tk, opts || {}).spam; };

test("this week's misses are caught (real subjects, 2026-09-22..28)", () => {
  const cases = [
    t("Reviews Dropping on Your Profile? Test permanent 5 reviews First, Pay After", "", "olafirst41@gmail.com"),
    t("Are your reviews turning customers away?", "", "johnsonsandra3300@gmail.com"),
    t("1-Star Google, Trustpilot , reddit and Glassdoor Reviews Making Your Business Look Bad?", "", "joy463759@gmail.com"),
    t("Expert In Authentic Reviews", "", "marktommy669@gmail.com"),
    t("Are Harmful Reviews and Profile Warnings Damaging Your Business Reputation?", "", "manejerry956@gmail.com"),
    t("Congratulations! The page Stu McLaren is now eligible to receive a blue verification badge", "", "meta283@facebook-business-verified-badge.com"),
    t("Congratulations! The page Membershipio is now eligible to receive a blue badge", "", "facebook-case219@verified-badge.com"),
    t("🎉 Gratulerer! Siden Stu McLaren er valgt ut til 1 års gratis tilgang", "", "support32@capcutpro-service.win"),
    t("Consignment Update CL-VQN2GHA2ZL - Crawford Logistics", "", "jenna@616stay.tw"),
    t("Logistics overview HL-PQEBPJLHA8 - Harrison Logistics", "", "daniel.lima@culturainglesamanaus.com.br"),
    t("Invitation: You have received a New Voice Mail — Please listen Now.", "", "diane@blueprintleadership.com"),
    t("Quick Follow Up on Flova Paid Collaboration", "", "collabs@ahacreatorworks.digital"),
    t("Advertise to MILLIONS OF EMAILS - The best deals today", "", "vzqwsqksnan@poltekpelsumbar.ac.id"),
    t("Stu McLaren & SiteGround - partnership proposal", "", "zhorzh.i@siteground.com"),
    t("your payment method has expired.Please update your payment information", "", "icloud.supp@googleusercontent.com"),
  ];
  for (const c of cases) assert.equal(spam(c), true, c.subject);
});

test("real customers stay clean", () => {
  const cases = [
    t("Re: Hey :)", "Thanks Stu, loved the workshop, see you Thursday.", "julie.kate.mcmanus@googlemail.com"),
    t("New Trial - Testing Membership.io/99", "", "estherchava@googlemail.com"),
    t("How to Segment Pages", "Can I show a page only to members who bought my course?", "ajw@alisonwearing.com"),
    t("Custom CSS", "Where do I paste custom CSS for my register page?", "katesaal@gmail.com"),
    t("Zoom meetings not downloading", "My zoom imports are stuck.", "hello@metamorphosis-coaching.com"),
  ];
  for (const c of cases) assert.equal(spam(c), false, c.subject);
});

test("AI Chat Escalations are member questions: no keyword rules (Catherine Seo)", () => {
  const body = "General summary of interaction: The user, Catherine Seo, is experiencing difficulty resetting their password. She runs a digital marketing course.";
  assert.equal(spam(t("AI Chat Escalation", body, "catherine@lipedema-simplified.org")), false);
  // A plain ticket with the same pitch words still flags.
  assert.equal(spam(t("Grow your traffic", "We offer SEO and digital marketing services.", "x@pitch.biz")), true);
});

test("brand lookalikes: whole tokens, never free hosts", () => {
  assert.equal(brandImpersonation("meta283@facebook-business-verified-badge.com", FREE_PROVIDERS), "meta");
  assert.equal(brandImpersonation("support4@capcut-security.win", FREE_PROVIDERS), "capcut");
  assert.equal(brandImpersonation("noreply@facebookmail.com", FREE_PROVIDERS), null);
  assert.equal(brandImpersonation("x@business.facebook.com", FREE_PROVIDERS), null);
  assert.equal(brandImpersonation("hello@metamorphosis-coaching.com", FREE_PROVIDERS), null);
  assert.equal(brandImpersonation("googlefan@gmail.com", FREE_PROVIDERS), null);
  assert.equal(brandImpersonation("anyone@googlemail.com", FREE_PROVIDERS), null);
});

test("learned signals: a marked sender flags, a Not-spam sender never does", () => {
  const sig = new Map();
  const store = { spamKnown: (k, v) => sig.get(`${k}:${v}`) || 0, spamMarks: () => [] };
  const tk = t("Quick question", "Hi there, quick question for you.", "burner@newdomain.co");
  assert.equal(spam(tk, { store }), false);
  sig.set("sender:burner@newdomain.co", 1);
  assert.equal(spam(tk, { store }), true);
  sig.set("ham_sender:burner@newdomain.co", 1);
  assert.equal(spam(tk, { store }), false);
  const pitch = t("Expert In Authentic Reviews", "", "burner@newdomain.co");
  assert.equal(detectSpam(pitch, { store }).ham, true);
});

const test = require("node:test");
const assert = require("node:assert");
process.env.JEV_API_KEY = process.env.JEV_API_KEY || "test-key";
delete process.env.MIODA_USAGE_ID;
const { prefetch, requestState, customerEmail, readKind, render, statusLine } = require("./prefetch");

const TICKET = `A support agent mentioned me in this Slack thread and asked / forwarded: "check billing and generate an escalation"
Use the thread below as context — summarize the issue, answer the question / do the analysis, and give a clear recommendation or next steps.

--- THREAD ---
<@U07EHN238HZ>: 🎫 *Mio* — <https://app.hubspot.com/contacts/1/record/0-5/2|open in HubSpot> 👤 *From:* Scott Mills · scott@scottwmills.com *Subject:* Cancellation requested &gt; Hi, call me on +1 (555) 010-2030
--- END THREAD ---`;

test("requestState drops our wrapper and Slack markup, and redacts", () => {
  const s = requestState(TICKET);
  assert.doesNotMatch(s, /support agent mentioned me|Use the thread below|THREAD ---|<@U/);
  assert.match(s, /check billing and generate an escalation/);
  assert.match(s, /open in HubSpot https:\/\/app\.hubspot\.com\/…/);
  assert.doesNotMatch(s, /scott@|555/);
  assert.match(s, /Cancellation requested > Hi/);
});

test("customerEmail skips our own addresses and robots", () => {
  assert.equal(customerEmail("From: team+scraper@membership.io, hello-6@northresults.hs-inbox.com, noreply@x.com, then <mailto:Kerri@Gmail.com|Kerri@Gmail.com>."), "kerri@gmail.com");
  assert.equal(customerEmail("nothing here"), null);
  assert.equal(customerEmail("karleigh@membership.io only"), null);
});

test("readKind takes the choice and its probability", () => {
  assert.deepEqual(readKind({ kind: { choice: "billing", probabilities: { billing: 0.91, other: 0.09 } } }), { type: "billing", confidence: 0.91, probs: { billing: 0.91, other: 0.09 } });
  assert.equal(readKind({ kind: { choice: "nonsense" } }), null);
  assert.equal(readKind(null), null);
});

test("render: a confident set type names its row; low confidence names nothing", () => {
  const hi = render({ kind: { type: "billing", confidence: 0.9 }, minConfidence: 0.6, email: "a@b.com", accountText: "Account lookup for a@b.com: ..." });
  assert.match(hi, /Investigation type: "Billing, cancel, refund" \(Jev 90%\)/);
  assert.match(hi, /don't run it again for this email/);
  const lo = render({ kind: { type: "billing", confidence: 0.4 }, minConfidence: 0.6, email: null });
  assert.doesNotMatch(lo, /Investigation type/);
  const other = render({ kind: { type: "other", confidence: 0.8 }, minConfidence: 0.6 });
  assert.match(other, /none of the set paths/);
  assert.match(render({ kind: null, minConfidence: 0.6, email: "a@b.com", accountError: "Nova: Unauthenticated." }), /failed \(Nova: Unauthenticated\.\); run lookup\.js yourself/);
});

const fakeLookup = (delay = 10) => ({
  lookupAccount: async (email) => { await new Promise((r) => setTimeout(r, delay)); return { email, teamHubs: [{ team: { id: 7, f: { name: "Team Seven" } }, hubs: [] }] }; },
  format: (r) => `Account lookup for ${r.email}: fake`,
});
const fileRow = (id, title, up, tc) => ({ fields: [["id", id], ["title", title], ["status_upload", up], ["status_transcode", tc], ["status_transcription", null], ["created_at", "2026-10-14 10:00:00"]].map(([attribute, value]) => ({ attribute, value })) });
const nova = async (p) => { assert.match(p, /viaResource=teams&viaResourceId=7&/); return { resources: [fileRow(1, "Call recording", "media_uploading", null), fileRow(2, "Intro", "media_processed", "transcoding_processed"), fileRow(3, "From Vimeo", null, null)] }; };
const decideAs = (choice, p = 0.88, plan = {}) => async (state, q) => {
  assert.ok(q.kind && q.kind.criteria.files);
  for (const k of ["lookup_only", "billing", "history"]) assert.equal(q[k].type, "noul", `plan question ${k}`);
  assert.doesNotMatch(state, /@/);
  const a = { kind: { choice, probabilities: { [choice]: p } } };
  for (const [k, v] of Object.entries(plan)) a[k] = { noul: v };
  return a;
};
const capOk = () => true;

test("prefetch: files type brings the account and the recent files, flagging unprocessed ones", async () => {
  const r = await prefetch("my upload is grey, customer jo@studio.com", { decide: decideAs("files"), nova, lookup: fakeLookup(), capCheck: capOk });
  assert.equal(r.kind.type, "files");
  assert.equal(r.email, "jo@studio.com");
  assert.match(r.block, /"Upload, import, processing"/);
  assert.match(r.block, /Account lookup for jo@studio\.com: fake/);
  assert.match(r.block, /1 "Call recording" · media_uploading \/ null \/ null .*⚠️ not fully processed/);
  assert.doesNotMatch(r.block, /2 "Intro".*⚠️/);
  assert.match(r.block, /3 "From Vimeo" · null \/ null \/ null .*⚠️ never processed: all statuses empty/);
  assert.equal(statusLine(r), "🧭 Looks like: Upload, import, processing · account looked up");
});

test("prefetch: other types don't fetch files; no email means no lookup", async () => {
  let novaCalls = 0;
  const r = await prefetch("how do I post in a space?", { decide: decideAs("other"), nova: async () => { novaCalls++; return {}; }, lookup: fakeLookup(), capCheck: capOk });
  assert.equal(r.email, null);
  assert.equal(novaCalls, 0);
  assert.match(r.block, /none of the set paths/);
  assert.doesNotMatch(r.block, /Account lookup/);
});

test("prefetch never waits past its cap: a slow lookup is left to the DA", async () => {
  const t0 = Date.now();
  const r = await prefetch("refund for jo@studio.com", { decide: decideAs("billing"), nova, lookup: fakeLookup(2000), capCheck: capOk, timeoutMs: 200 });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(r.kind.type, "billing");
  assert.match(r.block, /lookup for jo@studio\.com failed \(not back within 0s\); run lookup\.js yourself/);
});

test("prefetch survives Jev failing, and is off with PREFETCH=0", async () => {
  const r = await prefetch("refund for jo@studio.com", { decide: async () => { throw new Error("Jev 500: boom"); }, nova, lookup: fakeLookup(), capCheck: capOk });
  assert.equal(r.kind, null);
  assert.match(r.block, /Account lookup for jo@studio\.com: fake/);
  assert.equal(await prefetch("how do I post?", { decide: async () => null, capCheck: capOk }), null);
  process.env.PREFETCH = "0";
  try { assert.equal(await prefetch("refund for jo@studio.com", { decide: decideAs("billing"), lookup: fakeLookup(), capCheck: capOk }), null); } finally { delete process.env.PREFETCH; }
});

test("prefetch respects the daily cap (no Jev call past it)", async () => {
  let called = false;
  const r = await prefetch("how do I post?", { decide: async () => { called = true; return null; }, capCheck: () => false });
  assert.equal(called, false);
  assert.equal(r, null);
});

// --- tool plan + fast lane (2026-10-16) ---
const { srchKeys, readPlan } = require("./prefetch");
const acctWithBilling = (delay = 10) => ({
  lookupAccount: async (email) => { await new Promise((r) => setTimeout(r, delay)); return { email, teamHubs: [], billing: { kind: "one", customer: { id: "cus_1" } } }; },
  format: (r) => `Account lookup for ${r.email}: fake`,
});

test("srchKeys and readPlan", () => {
  assert.deepEqual(srchKeys("has SRCH-7674 shipped? also SRCH-7674 and SRCH-1, MIO-5"), ["SRCH-7674", "SRCH-1"]);
  assert.deepEqual(readPlan({ kind: { choice: "billing", probabilities: { billing: 0.9 } }, lookup_only: { noul: 0.2 }, billing: { noul: 0.95 } }),
    { kind: { type: "billing", confidence: 0.9, probs: { billing: 0.9 } }, lookupOnly: 0.2, billing: 0.95, history: null, contentExport: null });
});

test("fast lane: only when Jev is sure, the account came back, and no SRCH key is involved", async () => {
  const yes = await prefetch("is jo@studio.com on Scale?", { decide: decideAs("billing", 0.9, { lookup_only: 0.93 }), lookup: fakeLookup(), capCheck: capOk });
  assert.equal(yes.fastLane, true);
  assert.match(yes.accountText, /Account lookup for jo@studio\.com/);
  const unsure = await prefetch("is jo@studio.com on Scale?", { decide: decideAs("billing", 0.9, { lookup_only: 0.6 }), lookup: fakeLookup(), capCheck: capOk });
  assert.equal(unsure.fastLane, false);
  const jira = await prefetch("is jo@studio.com affected by SRCH-7674?", { decide: decideAs("other", 0.9, { lookup_only: 0.95 }), lookup: fakeLookup(), capCheck: capOk, deps: { jira: async (k) => `${k} [Closed]` } });
  assert.equal(jira.fastLane, false);
  const failed = await prefetch("is jo@studio.com on Scale?", { decide: decideAs("billing", 0.9, { lookup_only: 0.95 }), lookup: { lookupAccount: async () => { throw new Error("Nova down"); }, format: () => "" }, capCheck: capOk });
  assert.equal(failed.fastLane, false);
});

test("the plan pulls billing records and email history only when Jev asks for them", async () => {
  const calls = [];
  const deps = {
    chargebee: () => ({ recentBilling: async (id) => { calls.push(`cb:${id}`); return { invoices: [{ id: "inv_9", date: 1791800000, total: 219, currency: "USD", status: "paid" }], credits: [{ id: "cn_1", date: 1791900000, total: 49, refunded: 49, status: "refunded", reason: "Product Unsatisfactory", invoice: "inv_8" }] }; } }),
    hubspot: () => ({ contactHistoryByEmail: async (e) => { calls.push(`hs:${e}`); return { found: true, emails: [{ ts: Date.parse("2026-09-01"), direction: "INCOMING_EMAIL", subject: "Cancel please", text: "Please cancel my plan" }] }; } }),
  };
  const r = await prefetch("jo@studio.com says she was refunded twice", { decide: decideAs("billing", 0.9, { billing: 0.92, history: 0.81, lookup_only: 0.1 }), lookup: acctWithBilling(), capCheck: capOk, deps });
  assert.deepEqual(calls.sort(), ["cb:cus_1", "hs:jo@studio.com"]);
  assert.match(r.block, /Also fetched because the request needs them: billing records \(Jev 92%\), earlier emails \(Jev 81%\)/);
  assert.match(r.block, /invoice inv_9 2026-10-1\d: 219 USD · paid/);
  assert.match(r.block, /credit note cn_1 .*refunded 49 · Product Unsatisfactory · for invoice inv_8/);
  assert.match(r.block, /2026-09-01 from them · "Cancel please": Please cancel my plan/);
  calls.length = 0;
  await prefetch("what plan is jo@studio.com on?", { decide: decideAs("billing", 0.9, { billing: 0.3, history: 0.2 }), lookup: acctWithBilling(), capCheck: capOk, deps });
  assert.deepEqual(calls, []);
  await prefetch("jo@studio.com refund. THIS CONTACT'S EARLIER EMAILS (OTHER threads): ...", { decide: decideAs("billing", 0.9, { history: 0.95 }), lookup: acctWithBilling(), capCheck: capOk, deps });
  assert.deepEqual(calls, [], "a ticket that already carries the history isn't fetched twice");
});

test("a SRCH key gets its Jira status and deploy line, even with no email", async () => {
  const r = await prefetch("has SRCH-7674 been resolved?", { decide: decideAs("other", 0.9), capCheck: capOk, deps: { jira: async (k) => `● ${k} [Closed]\nProduction deploy (deploy watch): LIVE, shipped in #962` } });
  assert.match(r.block, /JIRA \(jira\.js, with production deploy status\):\n● SRCH-7674 \[Closed\]\nProduction deploy/);
  assert.equal(r.fastLane, false);
});

// Laravel's two lines for one "Oops" error, as loki-ro prints them (2026-10-20, a team-invite accept).
const T_ID = "edad6982-984f-486a-bbe9-e43bb707cb40";
const HIT = String.raw`# 1 lines · 24.0h window · limit 5 (read-only, redacted)
2026-10-20T18:22:40.345Z [2026-10-20 18:22:40] production.ERROR: array (
  'error_id' => 'searchie-edad6982-984f-486a-bbe9-e43bb707cb40',
  'message' => 'Call to undefined method App\\Services\\Chargebee\\ChargebeeSubscriptionService::subscribe()',
  'trace' => 
  array (
    0 => '/var/www/webapp/releases/build-969/app/Http/Controllers/Api/TeamUserInvitationController.php:201    App\\Http\\Controllers\\Api\\TeamUserInvitationController->assignFreePlan',
    9 => '/var/www/webapp/releases/build-969/app/Http/Middleware/SearchieDevTool.php:59    Illuminate\\Pipeline\\Pipeline->Illuminate\\Pipeline\\{closure}',
  ),
)  
`;
// The request lines around it: the same error from another request half a second later (signed in), then ours.
const NEAR = String.raw`# 3 lines · 0.0h window · limit 100 (read-only, redacted)
2026-10-20T18:22:40.900Z [2026-10-20 18:22:40] production.ERROR: Call to undefined method App\Services\Chargebee\ChargebeeSubscriptionService::subscribe() {"userId":17920,"exception":"[object] (Error(code: 0): Call to undefined method App\\Services\\Chargebee\\ChargebeeSubscriptionService::subscribe() at /var/www/webapp/releases/build-969/app/Http/Controllers/Api/TeamUserInvitationController.php:371)
[stacktrace]
#0 /var/www/webapp/releases/build-969/app/Http/Controllers/Api/TeamUserInvitationController.php(201): App\\Http\\Controllers\\Api\\TeamUserInvitationController->assignFreePlan()
2026-10-20T18:22:40.345Z [2026-10-20 18:22:40] production.ERROR: Call to undefined method App\Services\Chargebee\ChargebeeSubscriptionService::subscribe() {"exception":"[object] (Error(code: 0): Call to undefined method App\\Services\\Chargebee\\ChargebeeSubscriptionService::subscribe() at /var/www/webapp/releases/build-969/app/Http/Controllers/Api/TeamUserInvitationController.php:371)
[stacktrace]
#0 /var/www/webapp/releases/build-969/app/Http/Controllers/Api/TeamUserInvitationController.php(201): App\\Http\\Controllers\\Api\\TeamUserInvitationController->assignFreePlan()
#1 /var/www/webapp/releases/build-969/vendor/laravel/framework/src/Illuminate/Routing/Controller.php(54): App\\Http\\Controllers\\Api\\TeamUserInvitationController->accept()
#2 /var/www/webapp/releases/build-969/vendor/laravel/framework/src/Illuminate/Routing/ControllerDispatcher.php(45): Illuminate\\Routing\\Controller->callAction()
#9 /var/www/webapp/releases/build-969/vendor/laravel/framework/src/Illuminate/Pipeline/Pipeline.php(180): App\\Http\\Middleware\\SearchieDevTool->handle()
#63 /var/www/webapp/releases/build-969/public/index.php(52): App\\Http\\Kernel->handle()
2026-10-20T18:22:40.345Z [2026-10-20 18:22:40] production.ERROR: array (
  'error_id' => 'searchie-edad6982-984f-486a-bbe9-e43bb707cb40',
  'message' => 'Call to undefined method App\\Services\\Chargebee\\ChargebeeSubscriptionService::subscribe()',
)
`;
const NONE = "# 0 lines · 24.0h window · limit 5 (read-only, redacted)\n";
const COUNT = `# 6 matching lines · last 24.0h (counted by Loki; read-only)
        5  (no label)
        1  user=17920
# the top 2 groups cover 6 of 6
`;
const fakeLoki = (calls, { found = true } = {}) => async (a) => {
  calls.push(a);
  if (a[0] === "count") return COUNT;
  if (a[1].includes("production.ERROR")) return NEAR;
  return found && a[3] === "24h" && !a.includes("--to") ? HIT : NONE;
};
// The two files as github-ro prints them (a header line, then the source), cut down from searchie's.
const CONTROLLER = String.raw`# searchie-inc/searchie/app/Http/Controllers/Api/TeamUserInvitationController.php (2000 bytes)
<?php

class TeamUserInvitationController extends Controller
{
    public function accept($token)
    {
        $invitation = TeamUserInvitation::where('invitation_token', $token)->firstOrFail();

        $user = Auth::user();
        // Guide the invitee to create an account
        if (! $user || $user->email != $invitation->email) {
            if (! User::where('email', $invitation->email)->first()) {
                return redirect('/register');
            }

            $userUpdated = User::where('email', $invitation->email)->first();
            if (! $userUpdated->is_onboard) {
                $userUpdated->onboard_step = 2;
                $userUpdated->save();
                $this->assignFreePlan($userUpdated);
            }

            return redirect('/login');
        }
        return response()->json(['ok' => true]);
    }

    public function assignFreePlan($userUpdated)
    {
        $customer = $userUpdated->currentTeam->chargebeeCustomer;
        if ($customer) {
            $plan = ChargebeeItemPrice::free()->first();
            $subscription = app(ChargebeeSubscriptionService::class)->subscribe($customer, $plan);
        }
    }
}
`;
const SERVICE = String.raw`# searchie-inc/searchie/app/Services/Chargebee/ChargebeeSubscriptionService.php (900 bytes)
<?php

class ChargebeeSubscriptionService
{
    public function skipTrialAndCharge(User $user): ?ChargebeeSubscription
    {
    }

    // public function subscribe(ChargebeeCustomer $customer, ?ChargebeeItemPrice $plan = null)
    // {
    // }
}
`;
const fakeGithub = (calls = []) => async (a) => {
  calls.push(a.join(" "));
  const svc = /ChargebeeSubscriptionService/.test(a[2]);
  if (a[0] === "file") return svc ? SERVICE : CONTROLLER;
  if (a[0] === "commits") return svc ? "fdd9de88\t2025-09-11T19:05:12Z\tJay-r Albano\tfeat(onboarding) SRCH-6427: subscription and estimation\n" : "c69ecd11\t2025-12-18T10:32:49Z\tJay-r Albano\tSRCH-7037 team member audience fix without needing to switch team\n";
};
const { traceIds, lookupTrace, renderTraces } = require("./prefetch");

test("traceIds: the searchie-<uuid> error ids a request names, at most two", () => {
  assert.deepEqual(traceIds(`trace ID searchie-EDAD6982-984f-486a-bbe9-e43bb707cb40, again searchie-${T_ID}; job uuid ${T_ID}`), [T_ID]);
  assert.deepEqual(traceIds("searchie-11111111-1111-1111-1111-111111111111 searchie-22222222-2222-2222-2222-222222222222 searchie-33333333-3333-3333-3333-333333333333").length, 2);
  assert.deepEqual(traceIds("searchie-inc and SEARCHIE-INC-6DX are not error ids"), []);
});

test("a trace: the error, where it broke, who was signed in, how often, and the code that leads there", async () => {
  const calls = [], gh = [];
  const t = await lookupTrace(T_ID, { loki: fakeLoki(calls), github: fakeGithub(gh), days: 3 });
  assert.deepEqual(calls[0].slice(2), ["--from", "24h", "--limit", "5"], "the newest day first; found there, no older day is searched");
  assert.equal(calls[0][1], `{service_name="laravel"} |= "${T_ID}"`);
  assert.deepEqual(calls[1].slice(2), ["--from", "2026-10-20T18:22:38.345Z", "--to", "2026-10-20T18:22:42.345Z", "--limit", "100"]);
  assert.deepEqual(calls[2], ["count", '{service_name="laravel"} |= `production.ERROR: Call to undefined method App\\Services\\Chargebee\\ChargebeeSubscriptionService::subscribe()` | regexp `"userId":(?P<user>[0-9]+)`', "--by", "user", "--from", "24h"]);
  assert.equal(calls.length, 3, "Loki: the day, the request's line, the count; one at a time");
  assert.deepEqual(gh.sort(), ["commits searchie app/Http/Controllers/Api/TeamUserInvitationController.php --limit 1", "commits searchie app/Services/Chargebee/ChargebeeSubscriptionService.php --limit 1", "file searchie app/Http/Controllers/Api/TeamUserInvitationController.php", "file searchie app/Services/Chargebee/ChargebeeSubscriptionService.php"]);
  const out = renderTraces([t]);
  assert.equal(out.split("\n").slice(2, 7).join("\n"), [
    `• searchie-${T_ID} · 2026-10-20 18:22:40 UTC · build-969`,
    "  error: Call to undefined method App\\Services\\Chargebee\\ChargebeeSubscriptionService::subscribe()",
    "  thrown at: app/Http/Controllers/Api/TeamUserInvitationController.php:371",
    "  app calls, innermost first: TeamUserInvitationController->assignFreePlan ← TeamUserInvitationController->accept",
    "  signed in: no app user (no userId on the request's error line)",
  ].join("\n"));
  assert.match(out, /\n  same error, last 24 h: 6 \(user 17920 ×1, not signed in ×5\)\. For 7 days \(about 25 s\): loki-ro count '.*' --by user --from 7d\n/);
  assert.match(out, /\n    accept\(\) in app\/Http\/Controllers\/Api\/TeamUserInvitationController\.php, up to its call to assignFreePlan\(\):\n         5 \| public function accept\(\$token\)\n/);
  assert.match(out, /\n        11 \|     if \(! \$user \|\| \$user->email != \$invitation->email\) \{\n/);
  assert.match(out, /\n        17 \|         if \(! \$userUpdated->is_onboard\) \{\n/);
  assert.match(out, /\n    →   20 \|             \$this->assignFreePlan\(\$userUpdated\);\n    assignFreePlan\(\) in /, "the caller stops at its call");
  assert.match(out, /\n    →   33 \|         \$subscription = app\(ChargebeeSubscriptionService::class\)->subscribe\(\$customer, \$plan\);\n/);
  assert.match(out, /\n    app\/Http\/Controllers\/Api\/TeamUserInvitationController\.php: last changed 2025-12-18, c69ecd11 "SRCH-7037 team member audience fix without needing to switch team" \(Jay-r Albano\)\n/);
  assert.match(out, /\n    subscribe\(\) in app\/Services\/Chargebee\/ChargebeeSubscriptionService\.php: commented out \(line 9\); the file is unchanged since 2025-09-11 \(fdd9de88 "feat\(onboarding\) SRCH-6427: subscription and estimation", Jay-r Albano\), so it has been this way since at least then \(when it was removed isn't known\)\n/);
  assert.match(out, /this IS the error the person hit: lead with it\. Sentry only adds counts and first-seen; if Sentry is down, this is enough/);
  assert.match(out, /required shape: what the code does at that step and the condition \(the `if`s above\) that sends this customer's request to the failing line; who else \(the count\) and since when \(last changed\) only from these facts\.$/);
});

test("a trace whose code and count didn't come back still shows what it found, and how to get the rest", async () => {
  const t = await lookupTrace(T_ID, { loki: async (a) => (a[0] === "count" ? "" : a[1].includes("production.ERROR") ? NEAR : HIT), github: async () => { throw new Error("github-ro: 503"); } });
  const out = renderTraces([t]);
  assert.match(out, /error: Call to undefined method/);
  assert.match(out, /same error: not counted in time\. Run: loki-ro count '.*' --by user --from 24h/);
  assert.match(out, /code: not fetched in time\. Read it: github-ro\.mjs file searchie <the thrown-at path>/);
  assert.match(renderTraces([{ uuid: T_ID }]), /wasn't back in time/, "cut off before anything was found");
});

test("a trace Loki doesn't have, or can't answer in time, says how to look further", async () => {
  const t = await lookupTrace(T_ID, { loki: fakeLoki([], { found: false }), days: 3 });
  assert.match(renderTraces([t]), /Loki returned nothing for it in the last 72 h\. Loki has returned empty results for searches that overlap others, so run it once more on its own .* --from 24h\. Older: --from 96h --to 72h, and further back 24 h at a time/);
  const broken = await lookupTrace(T_ID, { loki: async () => { throw new Error("local rate limit (20/min)"); }, days: 2 });
  assert.match(renderTraces([broken]), /last 48 h \(part of the search failed: local rate limit \(20\/min\)\)/);
  assert.match(renderTraces([{ uuid: T_ID, timedOut: true }]), /wasn't back in time\. Run it yourself: .* --from 24h/);
});

test("prefetch: an error id in the request is looked up first, never goes to the fast lane, and shows on the card", async () => {
  const calls = [];
  const r = await prefetch(`jo@studio.com can't accept the invite: "Oops, something went wrong on our end." searchie-${T_ID}`, { decide: decideAs("other", 0.9, { lookup_only: 0.95 }), lookup: fakeLookup(), capCheck: capOk, deps: { loki: fakeLoki(calls), github: fakeGithub() } });
  assert.ok(r.block.indexOf("ERROR TRACES") < r.block.indexOf("--- END"), "inside the block");
  assert.match(r.block, /error: Call to undefined method App\\Services\\Chargebee/);
  assert.match(r.block, /commented out \(line 9\)/, "the code came back inside the cap");
  assert.equal(r.fastLane, false);
  assert.equal(r.traces, 1);
  assert.match(statusLine(r), / · error trace found in the logs$/);
  const slow = await prefetch(`Oops searchie-${T_ID}`, { decide: decideAs("other", 0.9), capCheck: capOk, timeoutMs: 20, traceTimeoutMs: 60, deps: { loki: () => new Promise(() => {}) } });
  assert.match(slow.block, /wasn't back in time/);
});

test("trace searches run one at a time: an empty newest day is asked again, and no older day starts late", async () => {
  const seen = [];
  let n = 0;
  const flaky = async (a) => { seen.push(a.slice(2, 4).join(" ")); if (a[1].includes("production.ERROR")) return NEAR; return a[3] === "24h" && n++ ? HIT : NONE; };
  const t = await lookupTrace(T_ID, { loki: flaky, days: 2 });
  assert.equal(t.message, "Call to undefined method App\\Services\\Chargebee\\ChargebeeSubscriptionService::subscribe()");
  assert.deepEqual(seen.slice(0, 2), ["--from 24h", "--from 24h"], "asked again before going further back");
  let clock = 0;
  const slowDays = [];
  const slow = async (a) => { slowDays.push(a[3]); clock += 13000; return NONE; };
  const m = await lookupTrace(T_ID, { loki: slow, days: 3, now: () => clock });
  assert.deepEqual(slowDays, ["24h", "24h"], "a 13 s day (and its retry) leaves no time to start the next");
  assert.equal(m.days, 1);
});

test("the ticket-draft path gets the traces as its own block, looked up once per worker", async () => {
  const { traceBlock } = require("./prefetch");
  assert.equal(await traceBlock("no error id here", { deps: { loki: async () => { throw new Error("not called"); } } }), "");
  const calls = [];
  const deps = { loki: fakeLoki(calls), github: fakeGithub() };
  const text = `CUSTOMER EMAIL: office@studio.com\nKey Points: can't accept the invite, "Oops" with trace ID searchie-${T_ID}.`;
  const b = await traceBlock(text, { deps });
  assert.match(b, /^\n\n--- ALREADY LOOKED UP FOR YOU \(by the server, before you started\) ---\n\nERROR TRACES/);
  assert.match(b, /commented out \(line 9\)/);
  assert.match(b, /--- END OF WHAT WAS LOOKED UP ---$/);
  const n = calls.length;
  assert.equal(await traceBlock(text + " (review re-run)", { deps }), b);
  assert.equal(calls.length, n, "the re-run doesn't search Loki again");
});

---
name: "Zapier Builds"
description: "How membership.io customers use Zapier and how to handle their requests: pick native vs webhooks vs Zapier, give an exact Zap recipe with our Zapier app's real trigger and action names, and diagnose broken Zaps. Use for any question mentioning Zapier, Make, webhooks, connecting a cart, CRM or email tool, granting hub access after an outside purchase, removing access on cancel, or 'how do I build X' that membership.io doesn't do natively. When the Zapier MCP is connected, prototype the Zap in our sandbox before answering. Triggers: zapier, zap, make.com, webhook, thrivecart, kajabi, kit, convertkit, activecampaign, flodesk, gohighlevel, samcart, paypal, external cart, grant access after purchase, remove access on cancel."
---

# Zapier Builds

Customers use Zapier to glue membership.io to the tools we don't replace: their checkout, their email tool, their CRM. Most requests are one of four builds or one of six breakages. Answer with exact steps they can follow; never build in the customer's own accounts.

## What customers actually ask

From 549 HubSpot tickets that are really about Zapier (2023 to Sep 2026):

- **Direction:** about 3 in 4 Zaps bring people **in** (a purchase elsewhere grants hub access). The rest send new members **out** to an email tool or CRM, and that share is growing (none in 2023, 18 in 2025).
- **Apps:** Kit (ConvertKit) 71, Stripe 54, ThriveCart 49, ActiveCampaign 23, PayPal 21, Kajabi 20, GoHighLevel 16, Flodesk 15, Keap 12. Then Zoom, Make.com, Shopify, MailerLite, Mailchimp, SamCart, WooCommerce, ClickFunnels, Google Sheets, Digistore24, Ontraport, Kartra.
- **Request types:** a Zap stopped working (34%), a trigger or action we don't have (17%), general how-to (14%), hub access after an outside purchase, pre-sales "do you work with X?", new members to an email tool, then tags, removing access on cancel or refund, and migrations.

## Step 1: pick the right tool before building anything

1. **Stripe only?** Recommend native **Payments** instead. The external-cart guide says Stripe users should set up Payments because it removes the need for Zapier.
2. **Scale plan and the event exists as a webhook?** Webhooks work without Zapier's per-task cost (Account Settings > Developers > Webhooks). **Scale only:** confirm the plan in Chargebee before offering. Events: `hub.audience.added`, `hub.audience.removed` (fires only when someone is fully detached from the hub, not on a subscription change), `hub.audience.onboarding_completed`, `audience.created/updated/deleted/restored`, `audience.activity.added`, `segment.audience.added/removed`, and hub, folder and file create/update/delete/restore events.
3. **Otherwise use Zapier** with our app, listed in Zapier as **Membership.io**.
4. **No trigger or action for it?** Say so plainly and log the feature request. Tickets show customers told "Zapier can do that" when no matching trigger existed; don't repeat that.

## Our Zapier app

Verified from Zapier's app page (zapier.com/apps/membershipio) on 2026-09-30. Zapier still says **Audience** where membership.io now says **Contact**; explain that once in a reply.

**Triggers (18):** New Audience, New Audience Tag, New Audience Activity, New Attribute, Hub Onboarding Completed, New Achievement, New achievement to audience, New Hub, New Playlist, New Playlist to Hub, New File, File Processed, New File Tag, New File to Playlist, New Folder, New Folder to Playlist, New Tag to Playlist, New Widget or Plugin.

**Searches (2):** Find Audience, Find or Add Audience.

**Actions (16):** Add or Update Audience, Add Hub Access, Remove Hub Access, Add Audience Tag, Remove Audience Tag, Delete Audience, Add Achievement, Remove Achievement(s) From an Audience, Add File, Add File Tag, Add File(s) to Playlist, Remove File(s) From a Playlist, Add Folder(s) to Playlist, Remove Folder(s) From a Playlist, Add Tag(s) to Playlist, Remove Tag(s) From a Playlist.

## The four common builds

### A. Purchase in another tool gives hub access (the most common)

Carts: ThriveCart, Kajabi, PayPal, SamCart, Shopify, WooCommerce, GoHighLevel, Keap, or Stripe when they won't use Payments.

1. The checkout must collect **first name, last name and email** (phone optional).
2. **Trigger:** the cart's "new successful purchase" event. The name varies by cart; don't invent one. Look it up (or check it through the MCP) before naming it. For Stripe, our CRM article names New Payment, Checkout Session Completed and New Subscription.
3. **Action:** Membership.io > **Add or Update Audience**:
   - **Email:** required. A Zap without valid email data fails.
   - **Name:** first name, a space, last name (otherwise it imports as "FirstnameLastname").
   - **Hubs:** pick one or more.
   - **Email Hub Login?:** **Yes**, so the member gets their access email right away.
   - **Tags:** optional.
4. Test with real data, then Publish.

Always use **Add or Update Audience** for contact Zaps. It creates or updates the contact and grants hub access in one step. **Add Hub Access** and **Find Audience** are the usual wrong picks behind "added but no email" and "nothing happened".

### B. Cancel or refund removes access

- There is **no cancellation trigger from membership.io**; the event must come from the cart. For Stripe that's **Canceled Subscription**; for others, the cart's cancel or refund trigger, if it has one.
- **Action:** Membership.io > **Remove Hub Access**. Add **Remove Audience Tag** if they tag by status.
- Removal happens when the Zap runs, so an immediate cancel removes access immediately. If they want access to last until the paid period ends, the cart's end-of-term event is the trigger, if the cart has one.

### C. New member goes to an email tool or CRM

For Kit, ActiveCampaign, Flodesk, MailerLite, Mailchimp or HubSpot:

- **Trigger:** Membership.io > **New Audience**, or **Hub Onboarding Completed** if they want people who finished onboarding.
- **Action:** the email tool's "add or update subscriber" step, plus a tag.
- **Known gap:** New Audience is account-wide, not per hub (15 tickets, latest Mar 2026). If they need one hub only, look at the trigger's test data. If it carries the hub, add a Zapier **Filter** step; if not, say it can't be scoped and suggest tagging members per hub in build A instead.
- **Stripe-billed members:** our recommended workflow is Stripe > Zapier > CRM, with membership.io handling only hub access (help: "Recommended CRM and email automation workflow").

### D. Tags

**Add Audience Tag** and **Remove Audience Tag**, or tags inside Add or Update Audience. Tags are for grouping contacts; attributes are profile data (help: "Contact Tags vs Contact/Member Attributes").

### E. Logic before tagging (quiz scores, placement levels, "if X then tag Y")

Most customers asking this aren't technical. **Offer the no-code build first**; Code by Zapier only if they're comfortable with JavaScript and on a paid Zapier plan.

- **Google Forms quiz (tested 2026-09-30, Zap 381970071):** do the logic in the form's linked **responses sheet**, not in Zapier.
  1. Add one column (e.g. **Placement**) and put the formula in its **header cell** as `={"Placement";ARRAYFORMULA(IF(A2:A="","", …))}`. A formula typed in row 2 won't reach new responses, because Forms inserts fresh rows. Compare answers with `TO_TEXT(E2:E)<>"4"` (answers can arrive as numbers).
  2. Zap: Google Sheets **New Spreadsheet Row** → Membership.io **Add or Update Audience**, with Name and Email from the row and **Tags** = the Placement column.
  That's 2 steps, which Zapier's free plan can run (new rows are checked every 15 minutes). If they edit the quiz later, the formula's column letters need a re-check.
- **Simpler conditions** (tag only if a field matches): a **Filter** step, or **Formatter** > Lookup Table to turn a value into a tag. Either one adds a step, so the Zap needs a paid plan.
- Write out their exact rule back to them (e.g. "2 or more wrong in a level = start at that level") and build the formula from it. Don't guess the rule.

## Broken Zap playbook (34% of Zapier tickets)

Ask for the three screenshots from "Resolve Zap issues": the **error**, the **Test trigger**, and the action's **Configure** tab. Then check these in order:

1. **Wrong action**, e.g. Add Hub Access or Find Audience (sometimes it even tries to create a hub): switch to **Add or Update Audience**. This is the most common fix.
2. **Member added but no welcome or login email** (33 tickets): set **Email Hub Login?** to Yes and send a name. A 2023 reply confirmed no email goes out when the Zap sends an email without a name.
3. **Zapier says success but nothing landed** (45 tickets): check the member in membership.io first (how they got added). Zapier logged an issue on 2026-01-19 where Add or Update Audience returned "unauthenticated" but Zapier showed the step as a success, so reconnect the Membership.io connection (App connections) and re-test. If it still shows success with no data, escalate with the Zap history and the member's email.
4. **"Unauthenticated" or "auth has expired"** (23 tickets): reconnect the Membership.io connection. Waves came from Zapier's Nov 2023 app-version notices and the Sept 4, 2024 Searchie to membership.io rebrand.
5. **Timeouts, "did not respond in time" or server errors** (18 tickets): replay the run from Zap history. If it repeats, or several customers hit it at once, escalate as ours.
6. **Duplicates, wrong hub, or it fired for people who didn't pay** (16 tickets): check the trigger is the successful-purchase event (not checkout started), plus the Hubs field and the email mapping.

## Known gaps: don't promise these

- A trigger limited to one hub (see build C).
- Onboarding answers or profile fields in trigger data. Hub Onboarding Completed data is missing the answers (Zapier issue, Jun 2026); New Attribute exists, so test its data before relying on it.
- A purchase or tier trigger from membership.io, and a cancellation trigger (those come from the cart).
- Course completion. New Achievement and New Audience Activity exist, but customers have asked for more (for example, email on New Audience Activity, Zapier issue Mar 2026). Test the payload before promising.
- **Customers who want to avoid Zapier's per-task cost** (28 tickets): webhooks on Scale (Step 1), or Make.com listening to those webhooks. Don't promise an API or a native integration that doesn't exist.

## Testing with the Zapier MCP

- **It runs actions, not Zaps.** It can sample a trigger's data (`inspect_zapier_actions` lists each app's read action that samples a trigger; `include_output_schema: true` shows what it sends) and run an action. It can't create, publish or fire a Zap. A person builds the Zap from your steps.
- **Connections:** Membership.io is the production **test** account (team+scraper, team 86888 "Brandon test", hub "GameDev Hacks Hub"). Stripe is fkw's **test-mode** Stripe (team+testing). There's no ThriveCart connection yet: stand in with made-up purchase data (name, email).
- **Writes:** `execute_zapier_write_action` is only available on runs a person asked for in Slack, after the code confirmed the test account is on team 86888. If it's missing, this run is read-only (an automatic ticket draft, or the check failed): say so, and never claim you tested something you didn't run.
- **Connections are pinned for you.** A safety relay sends every Membership.io call to the test account's connection; don't pass `connection_id`. The same Zapier account also holds Brandon's real accounts, so if a call is refused by the relay, report it: never retry it with another connection. Google Forms and Google Sheets are pinned to team@membership.io and limited to the DA's test form and its responses sheet ("Test Sheet for Support Agent (Do not delete)"); any other form or sheet is refused. Other apps without a pinned test connection are refused; say which app you'd need.
- **Need a second hub for the test** (e.g. a router "start" hub)? Create it, don't borrow one:
  `node src/testHub.js create --title "<name>" --i-am-authorized` (private, test team 86888 only; reuses a hub with
  the same title). Never substitute an existing hub for one the requester asked you to create.
- **To test a recipe:**
  1. Inspect the trigger's sample data or output schema to confirm the fields it sends (for example, whether New Audience includes the hub).
  2. Run the Membership.io action with those fields and a throwaway email such as `team+zaptest-<ticket id>@membership.io` (any hub login email goes there).
  3. Read the result back (Find Audience) and report exactly what happened.
  Leave test contacts on the test team.
- **Free Zapier plan:** our account can't switch on a Zap with 3 or more steps, but every step can be tested in the editor. Verify a multi-step recipe step by step; tell the customer that running a Zap with 3 or more steps needs a paid Zapier plan. When a 2-step design exists (see build E), prefer it.
- **Native Payments can't be tested this way** (the production test team and fkw's Stripe don't connect). Test Payments on fkw.
- **Never** use the MCP on a customer's data, and never try to change the MCP's apps, connections or skills (those tools are blocked).

## Building the Zap in the editor (zapBrowser)

The MCP can't build Zaps; `zapBrowser` can. It drives Zapier's editor headless with Brandon's saved login. Use it when someone asks you to build, test or prove a Zap. It needs a write-enabled run (see Writes above).

```bash
cd ~/mio-da-server
node src/zapBrowser.js start                       # "browser ready, signed in" (or: login expired, tell Brandon)
node src/zapBrowser.js new "Karen placement quiz"  # one Zap per session
node src/zapBrowser.js plan /tmp/zb-step1.txt      # several moves, one per line; stops at the first failure
node src/zapBrowser.js do map "Tags" "Placement"   # one move
node src/zapBrowser.js shot "Step 1: trigger test" # evidence only; prints a ZAP_SHOT line
node src/zapBrowser.js finish                      # names it "DA test: <name>", prints its link
node src/zapBrowser.js stop                        # ALWAYS, even after an error
```

**Moves** (`do <move>` or one per line in a `plan` file; quote anything with spaces). Each one checks its own result and prints it:

| Move | What it does |
|---|---|
| `app "<App>" "<Event>"` | choose the app and event on the empty step (the trigger after `new`, the next step after `use-record`) |
| `account "<email>"` | pick the connection named exactly that (refuses Brandon's real accounts) |
| `continue` | the step's Continue button |
| `choose "<Field>" "<value>"` | pick a dropdown value (Spreadsheet, Worksheet, Hubs, a tag that exists) |
| `map "<Field>" "<data label>"` | insert a previous step's data; dropdowns like Tags are switched to Custom for you |
| `fields` | what the step's fields are set to now |
| `test` | Test trigger (prints the sample records and the first one's data: those labels are what `map` takes) or Test step (prints the Data out) |
| `record <letter>` / `use-record` | select a trigger sample (e.g. `record B`) / Continue with selected record |
| `find-new` | trigger: pull records added since the last test (a new response gets the next letter) |
| `retest <letter>` | re-run the last step with trigger record `<letter>` |
| `open <n>` | open step n |

The Sheets build from build E, as run in the dry run (about 2 minutes of browser time for everything below):

```
# /tmp/zb-step1.txt
app "Google Sheets" "New Spreadsheet Row"
account "team@membership.io"
continue
choose "Spreadsheet" "Test Sheet for Support Agent (Do not delete)"
choose "Worksheet" "Form responses 1"
test

# /tmp/zb-step2.txt
use-record
app "Membership.io" "Add or Update Audience"
account "team+scraper@membership.io"
continue
map "Name" "Name"
map "Email" "Email address"
map "Tags" "Placement"
fields
test
```

- **Plan a whole step at once**, then read the results. A failed move stops the plan and prints the screen (`onScreen`): fix that one move with `do`, then run the rest.
- **`run <file.js>`** (Playwright code with `page`) is only for what the moves don't cover, such as a Yes/No field. No `evaluate`, `route`, `fetch` or `require`; `goto` only to the Zap editor or a Google Form.
- **Screenshots are evidence, not a way to look around.** Take one of each step's fields and one of each test result, after the move that produced it. `shot` refuses after 12. To see what's on the page, use `do fields`, the move results and `onScreen`.
- **Accounts:** every Membership.io step must use **team+scraper@membership.io**. If a result says `VIOLATION`, fix the account before anything else. For Google apps use the team@membership.io account, never a personal one. Stripe must be the test-mode account.
- **Test every step** and never publish or switch on anything (those buttons are removed). The free plan can't switch on a Zap with 3 or more steps. One test per outcome is enough (e.g. `retest B` for a second placement) unless someone asks for more.
- **Confirm the Membership.io result** through the MCP afterwards (Find Audience on the test contact) and say what it showed.
- **Missing pieces:** if the trigger app has no test data (for example, no Google Form in the account), stop at that step, screenshot it, and say what's needed. Don't fake a sample.
- **In your answer:** the Zap link from `finish`, the form link if any, one `ZAP_SHOT:` line per screenshot (copy them exactly as printed; they're uploaded to the thread and removed from the text), and a short table: each step, what you tested, and the result.

## How to write the answer

- Numbered steps using the exact Zapier names above (trigger, action, field names).
- One line on why, if they picked the wrong tool (for example, Stripe users should use Payments).
- Link the matching help article:
  - https://help.membership.io/connecting-to-zapier
  - https://help.membership.io/connect-your-external-shopping-cart-with-zapier
  - https://help.membership.io/resolve-zap-issues
  - https://help.membership.io/recommended-crm-and-email-automation-workflow
  - https://help.membership.io/use-webhooks-to-notify-third-party-apps-of-events-in-your-account
- For a broken Zap, ask for the three screenshots if you don't have them.

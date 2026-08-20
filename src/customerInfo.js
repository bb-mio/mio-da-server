// Builds the "Customer Information" modal from a Chargebee lookup result.
// Always includes a search box (customer ID or email) so the agent can
// disambiguate when the sender email matched 0 or many customers.

function money(n, cur = "USD") {
  const v = Number(n || 0);
  const s = v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return cur === "USD" ? `$${s}` : `${s} ${cur}`;
}
function unixDate(u) {
  if (!u) return "—";
  const d = new Date(Number(u) * 1000);
  if (isNaN(d)) return "—";
  return d.toLocaleDateString("en-US", { timeZone: "America/New_York", year: "numeric", month: "short", day: "numeric" });
}
// Tenure hint next to the created date, rounded to the two largest units:
// "(3 years, 3 months ago)" ≥1yr, "(5 months, 12 days ago)" ≥1mo, else "(10 days ago)".
function tenure(u) {
  if (!u) return "";
  const created = new Date(Number(u) * 1000);
  const now = new Date();
  if (isNaN(created)) return "";
  let months = (now.getFullYear() - created.getFullYear()) * 12 + (now.getMonth() - created.getMonth());
  let days = now.getDate() - created.getDate();
  if (days < 0) { months -= 1; days += new Date(now.getFullYear(), now.getMonth(), 0).getDate(); }
  if (months < 0) return "";
  const years = Math.floor(months / 12);
  const remMonths = months % 12;
  const unit = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  let parts;
  if (years > 0) { parts = [unit(years, "year")]; if (remMonths > 0) parts.push(unit(remMonths, "month")); }
  else if (months > 0) { parts = [unit(months, "month")]; if (days > 0) parts.push(unit(days, "day")); }
  else parts = [unit(days, "day")];
  return ` (${parts.join(", ")} ago)`;
}
function statusEmoji(s) {
  return ({ active: "🟢", in_trial: "🔵", non_renewing: "🟠", paused: "⏸️", cancelled: "🔴" }[s] || "⚪");
}

// Compact two-column field grid. Open-in-Chargebee lives in the modal's bottom
// controls row (see customerModalView), not here.
function oneCustomerBlocks(r) {
  const c = r.customer, sub = r.subscription, b = r.billing;
  const blocks = [
    { type: "section", text: { type: "mrkdwn", text: `👤 *${c.name}*` } },
  ];
  if (c.company) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `🏢 ${c.company}` }] });
  blocks.push({ type: "section", fields: [
    { type: "mrkdwn", text: `*Email*\n${c.email || "—"}` },
    { type: "mrkdwn", text: `*Customer ID*\n\`${c.id}\`` },
    { type: "mrkdwn", text: `*Created*\n${unixDate(c.createdAt)}${tenure(c.createdAt)}` },
    { type: "mrkdwn", text: `*💰 Total spend*\n${money(b.totalSpend, b.currency)}` },
  ] });
  blocks.push({ type: "divider" });
  if (sub) {
    const fields = [
      { type: "mrkdwn", text: `*Subscription*\n${statusEmoji(sub.status)} ${sub.status}` },
      { type: "mrkdwn", text: `*Plan*\n${sub.plan ? `${sub.plan.name} (${money(sub.plan.amount, b.currency)})` : "—"}` },
      { type: "mrkdwn", text: `*MRR*\n${money(sub.mrr, b.currency)}/mo` },
      { type: "mrkdwn", text: `*Next billing*\n${unixDate(sub.nextBillingAt)}` },
    ];
    if (sub.addons.length) fields.push({ type: "mrkdwn", text: `*Add-ons*\n${sub.addons.map((a) => `${a.name} ×${a.quantity}`).join(", ")}` });
    if (sub.totalDues > 0) fields.push({ type: "mrkdwn", text: `*Outstanding dues*\n:warning: ${money(sub.totalDues, b.currency)}` });
    blocks.push({ type: "section", fields });
    if (sub.count > 1) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `+${sub.count - 1} more subscription(s) — see Chargebee` }] });
  } else {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: "_No subscriptions on file._" } });
  }
  return blocks;
}

function resultBlocks(result) {
  switch (result.kind) {
    case "loading":
      return [{ type: "section", text: { type: "mrkdwn", text: "⏳ Looking up Chargebee…" } }];
    case "empty":
      return [{ type: "section", text: { type: "mrkdwn", text: "Enter a Chargebee customer ID or email above and press *Search*." } }];
    case "error":
      return [{ type: "section", text: { type: "mrkdwn", text: `:warning: Lookup failed: ${result.message || "unknown error"}` } }];
    case "notfound":
      return [{ type: "section", text: { type: "mrkdwn", text: `:mag: No Chargebee customer found for *${result.query}*.\nTry the customer ID (\`cus_…\`) or a different email — the sender may be a team member or billed under another address.` } }];
    case "many": {
      const blocks = [{ type: "section", text: { type: "mrkdwn", text: `:mag: *${result.customers.length} customers* match *${result.query}*. Click *View* to open one:` } }];
      for (const c of result.customers) {
        blocks.push({
          type: "section",
          text: { type: "mrkdwn", text: `<${c.url}|${c.name}> · ${c.email}\n\`${c.id}\`` },
          accessory: { type: "button", text: { type: "plain_text", text: "View", emoji: true }, action_id: "cb_view", value: c.id },
        });
      }
      return blocks;
    }
    case "one":
      return oneCustomerBlocks(result);
    default:
      return [{ type: "section", text: { type: "mrkdwn", text: "No data." } }];
  }
}

// Two modes:
//  - "view" (default): display only — NO input block / submit, so closing never
//    triggers Slack's "Are you sure you want to leave?" prompt. Has a 🔎 button
//    to switch to search mode.
//  - "search": an input + Search submit, shown only when the agent chooses to
//    search a different customer ID / email.
function customerModalView({ result, ticketId, query, mode } = {}) {
  mode = mode || "view";
  result = result || { kind: "empty" };
  const blocks = [];
  if (mode === "search") {
    blocks.push({
      type: "input", block_id: "q", optional: true,
      label: { type: "plain_text", text: "Chargebee customer ID or email" },
      element: { type: "plain_text_input", action_id: "q", initial_value: query || "", placeholder: { type: "plain_text", text: "cus_… or name@email.com" } },
    });
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "Enter a `cus_…` ID or email, then press *Search*." }] });
    blocks.push({ type: "divider" });
    blocks.push(...resultBlocks(result));
  } else {
    blocks.push(...resultBlocks(result));
    // Bottom controls row: Open in Chargebee + Search, sitting just above the
    // footer Close so all three read as one control bar.
    const elements = [];
    if (result.kind === "one" && result.customer && result.customer.url) {
      elements.push({ type: "button", text: { type: "plain_text", text: "🔗 Open in Chargebee", emoji: true }, url: result.customer.url, style: "primary" });
    }
    elements.push({ type: "button", text: { type: "plain_text", text: "🔎 Search other ID / email", emoji: true }, action_id: "cb_search_open", value: query || "" });
    blocks.push({ type: "divider" }, { type: "actions", elements });
  }
  const view = {
    type: "modal", callback_id: "customer_info_search",
    private_metadata: String(ticketId || ""),
    title: { type: "plain_text", text: "Customer Information" },
    close: { type: "plain_text", text: "Close" },
    blocks: blocks.slice(0, 100),
  };
  if (mode === "search") view.submit = { type: "plain_text", text: "Search" };
  return view;
}

module.exports = { customerModalView, resultBlocks, money, unixDate };

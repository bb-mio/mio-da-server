// dataq — READ-ONLY data query gateway for the DA's reasoning path.
//
// One CLI, many sources. The model composes the query itself instead of us
// pre-building a wrapper per question, which is the whole point: it can answer
// things we did not anticipate. Self-contained (same pattern as sentry.js) so it
// can be shelled out to from a headless claude run.
//
//   node src/dataq.js --help
//   node src/dataq.js chargebee subscriptions "status[is]=in_trial" --limit=50
//   node src/dataq.js chargebee subscriptions "status[is]=in_trial" --count
//   node src/dataq.js sentry issues "is:unresolved" --period=14d
//
// SAFETY: issues GET requests only, against an allowlisted set of read
// endpoints. The Chargebee key is itself read-only, so "cannot write" is
// enforced by the credential, not by instructions to the model.

require("./env");
const axios = require("axios");

const CB_SITE = process.env.CHARGEBEE_SITE || "searchie.chargebee.com";
const CB_KEY = process.env.CHARGEBEE_API_KEY;
const SENTRY_TOKEN = process.env.SENTRY_AUTH_TOKEN;
const SENTRY_ORG = process.env.SENTRY_ORG || "searchie-inc";

// Allowlisted read resources. Anything not listed is refused, so a stray query
// can never wander into administrative or write-adjacent endpoints.
const CB_RESOURCES = {
  subscriptions: ["subscription.id", "customer.email", "subscription.status", "subscription.plan_amount", "subscription.created_at", "subscription.trial_end"],
  customers: ["customer.id", "customer.email", "customer.company", "customer.created_at"],
  invoices: ["invoice.id", "invoice.customer_id", "invoice.status", "invoice.total", "invoice.date"],
  transactions: ["transaction.id", "transaction.customer_id", "transaction.status", "transaction.amount", "transaction.date"],
  items: ["item.id", "item.name", "item.type", "item.status"],
  item_prices: ["item_price.id", "item_price.name", "item_price.price", "item_price.period_unit"],
  credit_notes: ["credit_note.id", "credit_note.customer_id", "credit_note.status", "credit_note.total"],
};

const MAX_LIMIT = 500;
const MAX_PAGES = 25;

const HELP = `dataq — read-only data queries (GET only)

USAGE
  node src/dataq.js <source> <resource> [filter ...] [--flags]

FLAGS
  --limit=N        rows to return (default 20, max ${MAX_LIMIT})
  --fields=a,b     dot-path projection, e.g. customer.email,subscription.status
  --count          return only the total number of matches (paginates)
  --group=path     count rows per distinct value of that dot-path (top 30)
                   derived: --group=@emaildomain buckets rows by email domain
  --json           emit raw JSON rows instead of the aligned table

SOURCE: chargebee     (filters use Chargebee operator syntax)
  resources: ${Object.keys(CB_RESOURCES).join(", ")}
  operators: [is] [is_not] [starts_with] [in] [not_in] [gt] [gte] [lt] [lte]
             [after] [before] [between] [on]   (dates are UNIX seconds)
  examples:
    dataq chargebee subscriptions "status[is]=in_trial" --count
    dataq chargebee subscriptions "status[is]=in_trial" --fields=customer.email --limit=500
    dataq chargebee subscriptions "created_at[after]=1753315200" --group=subscription.status
    dataq chargebee customers "email[is]=someone@example.com"
  note: each subscriptions row also carries the joined customer, so
        customer.email is available without a second lookup.

SOURCE: sentry        (filters use Sentry search syntax, as one quoted string)
  resources: issues
  examples:
    dataq sentry issues "is:unresolved" --period=14d --limit=10
    dataq sentry issues "is:unresolved release:2f8957f"
  flags: --period=24h|14d|90d (default 14d), --sort=freq|date|new

Use plain node src/sentry.js <trace-id|SEARCHIE-INC-XXX> for a single issue's
stack trace and culprit; dataq is for searching and counting across many.`;

// --- helpers ---------------------------------------------------------------

function dig(obj, path) {
  // Derived fields: @emaildomain pulls the domain off whichever email the row
  // carries. Signup-abuse questions are almost always "free mail vs corporate",
  // so this saves pulling hundreds of raw addresses into the model's context.
  if (path === "@emaildomain") {
    const e = dig(obj, "customer.email") || dig(obj, "email") || "";
    return String(e).split("@")[1] || "(none)";
  }
  return path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);
}

function parseArgs(argv) {
  const flags = {}, rest = [];
  for (const a of argv) {
    const m = a.match(/^--([a-z]+)(?:=(.*))?$/);
    if (m) flags[m[1]] = m[2] === undefined ? true : m[2];
    else rest.push(a);
  }
  return { flags, rest };
}

function render(rows, fields, flags) {
  if (!rows.length) return "no rows matched.";
  if (flags.json) return rows.map((r) => JSON.stringify(Object.fromEntries(fields.map((f) => [f, dig(r, f)])))).join("\n");
  // Aligned table, values truncated so a wide result cannot swamp the context.
  const cells = rows.map((r) => fields.map((f) => String(dig(r, f) ?? "").slice(0, 48)));
  const w = fields.map((f, i) => Math.min(48, Math.max(f.length, ...cells.map((c) => c[i].length))));
  const line = (c) => c.map((v, i) => v.padEnd(w[i])).join("  ").trimEnd();
  return [line(fields), line(w.map((n) => "-".repeat(n))), ...cells.map(line)].join("\n");
}

function groupCount(rows, path) {
  const counts = new Map();
  for (const r of rows) {
    const v = String(dig(r, path) ?? "(none)");
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
  const w = Math.max(...sorted.map(([k]) => k.length), 5);
  return [`${"value".padEnd(w)}  count`, `${"-".repeat(w)}  -----`,
    ...sorted.map(([k, n]) => `${k.padEnd(w)}  ${n}`)].join("\n") + `\n\n(${counts.size} distinct value(s), ${rows.length} row(s))`;
}

// --- chargebee -------------------------------------------------------------

async function cbPage(resource, params) {
  const vault = require("./billingVault");
  const r = await axios.get(vault.on() ? `${vault.chargebeeBase()}/${resource}` : `https://${CB_SITE}/api/v2/${resource}`, {
    ...(vault.on() ? {} : { auth: { username: CB_KEY, password: "" } }), params, timeout: 20000,
  });
  return r.data;
}

async function chargebee(resource, filters, flags) {
  if (!CB_KEY && !require("./billingVault").on()) throw new Error("CHARGEBEE_API_KEY not set on this server");
  if (!CB_RESOURCES[resource]) throw new Error(`resource "${resource}" is not allowed. Allowed: ${Object.keys(CB_RESOURCES).join(", ")}`);

  const params = {};
  for (const f of filters) {
    const i = f.indexOf("=");
    if (i < 0) throw new Error(`bad filter "${f}" — expected key[op]=value`);
    params[f.slice(0, i)] = f.slice(i + 1);
  }

  const wantAll = flags.count || flags.group;
  const limit = Math.min(Number(flags.limit) || (wantAll ? MAX_LIMIT : 20), MAX_LIMIT);
  const rows = [];
  let offset, pages = 0;
  do {
    const d = await cbPage(resource, { ...params, limit: Math.min(100, wantAll ? 100 : limit), offset });
    // Each list entry is {subscription:{...}, customer:{...}} etc. Keep the whole
    // entry so joined objects (customer on a subscription) stay addressable.
    rows.push(...(d.list || []));
    offset = d.next_offset;
    pages++;
  } while (offset && pages < MAX_PAGES && (wantAll || rows.length < limit));

  if (flags.count) return `${rows.length}${offset ? "+ (stopped at page cap)" : ""} row(s) matched ${resource} ${filters.join(" ")}`;
  if (flags.group) return groupCount(rows, String(flags.group));
  const fields = flags.fields ? String(flags.fields).split(",") : CB_RESOURCES[resource];
  return render(rows.slice(0, limit), fields, flags) + `\n\n(${rows.length} row(s) fetched${offset ? ", more available" : ""})`;
}

// --- sentry ----------------------------------------------------------------

async function sentry(resource, filters, flags) {
  if (!SENTRY_TOKEN) throw new Error("SENTRY_AUTH_TOKEN not set on this server");
  if (resource !== "issues") throw new Error('sentry resource must be "issues"');
  const limit = Math.min(Number(flags.limit) || 20, 100);
  const r = await axios.get(`https://sentry.io/api/0/organizations/${SENTRY_ORG}/issues/`, {
    headers: { Authorization: `Bearer ${SENTRY_TOKEN}` },
    params: { query: filters.join(" ") || "is:unresolved", statsPeriod: flags.period || "14d", sort: flags.sort || "freq", limit },
    timeout: 20000,
  });
  const rows = (r.data || []).map((i) => ({
    shortId: i.shortId, title: String(i.title || "").slice(0, 70), culprit: String(i.culprit || "").slice(0, 40),
    level: i.level, count: i.count, users: i.userCount,
    firstSeen: String(i.firstSeen || "").slice(0, 10), lastSeen: String(i.lastSeen || "").slice(0, 10),
    permalink: i.permalink,
  }));
  if (flags.count) return `${rows.length} issue(s) matched`;
  if (flags.group) return groupCount(rows, String(flags.group));
  const fields = flags.fields ? String(flags.fields).split(",") : ["shortId", "count", "users", "level", "lastSeen", "title"];
  return render(rows, fields, flags) + `\n\n(${rows.length} issue(s), period ${flags.period || "14d"})`;
}

// --- main ------------------------------------------------------------------

(async () => {
  const { flags, rest } = parseArgs(process.argv.slice(2));
  if (flags.help || !rest.length) { console.log(HELP); process.exit(rest.length ? 0 : 1); }
  const [source, resource, ...filters] = rest;
  const run = { chargebee, sentry }[source];
  if (!run) { console.error(`unknown source "${source}". Use: chargebee | sentry (see --help)`); process.exit(1); }
  if (!resource) { console.error(`missing resource for ${source} (see --help)`); process.exit(1); }
  console.log(await run(resource, filters, flags));
})().catch((e) => {
  const d = e.response && e.response.data;
  console.error("dataq error: " + e.message + (d ? " | " + JSON.stringify(d).slice(0, 300) : ""));
  process.exit(1);
});

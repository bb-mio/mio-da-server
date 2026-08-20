#!/usr/bin/env python3
"""Build a sample FAQ page in the Test Environment sandbox (KrplbarR18)."""
import json, os, sys, urllib.request, urllib.error, ssl

# ── Token ──────────────────────────────────────────────────────────────────
env_path = os.path.expanduser("~/Documents/Projects/KibanaToolUI/.env")
MIO_TOKEN = None
try:
    for line in open(env_path):
        if line.startswith("MIO_BEARER_TOKEN="):
            MIO_TOKEN = line[len("MIO_BEARER_TOKEN="):].strip()
            break
except Exception:
    pass
if not MIO_TOKEN:
    MIO_TOKEN = (
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
        "REMOVED-SECRET"
    )

HUB  = "KrplbarR18"
BASE = "https://app.membership.io"
ctx  = ssl.create_default_context()

def api(method, path, body=None):
    url  = f"{BASE}{path}"
    data = json.dumps(body).encode() if body is not None else None
    hdrs = {"Authorization": f"Bearer {MIO_TOKEN}", "accept": "application/json"}
    if data:
        hdrs["content-type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, context=ctx) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return json.loads(raw)
        except Exception:
            return {"_error": e.code, "_raw": raw.decode()[:300]}
    except Exception as ex:
        return {"_exception": str(ex)}

def para(text):
    return {"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]}

# ── 1. Current pages ───────────────────────────────────────────────────────
pages_r = api("GET", f"/api/internal/v2/hubs/{HUB}/pages")
pages   = pages_r.get("data", [])
orig_ids = {p.get("id") for p in pages}
print(f"Pages before build ({len(pages)}):")
for p in pages:
    print(f"  hash={p.get('hash')} id={p.get('id')} {p.get('title')!r} [{p.get('type')}]")

# ── 2. Create or reuse FAQ page ────────────────────────────────────────────
existing = next((p for p in pages if p.get("title","").strip().lower() == "faq"), None)
if existing:
    faq_hash = existing["hash"]
    faq_id   = existing["id"]
    print(f"\nReusing existing FAQ page: hash={faq_hash} id={faq_id}")
else:
    print("\nCreating FAQ page…")
    cr = api("POST", f"/api/v2/hubs/{HUB}/pages", {"title": "FAQ"})
    print(f"  create response: {str(cr)[:100]}")
    pages_r2 = api("GET", f"/api/internal/v2/hubs/{HUB}/pages")
    pages2   = pages_r2.get("data", [])
    new_p = next((p for p in pages2 if p.get("id") not in orig_ids), None)
    if not new_p:
        new_p = next((p for p in pages2 if p.get("title","").strip().lower() == "faq"), None)
    if not new_p:
        sys.exit("ERROR: cannot locate newly created FAQ page — aborting")
    faq_hash = new_p["hash"]
    faq_id   = new_p["id"]
    print(f"  created: hash={faq_hash} id={faq_id}")

pid = faq_id

# ── 3. FAQ content ─────────────────────────────────────────────────────────
FAQ_ITEMS = [
    ("How do I add a new member to my hub?",
     "Go to Members → Contacts, click Add Member, and enter their email address. "
     "Choose whether to send them a welcome notification — they'll be added at the free tier immediately."),

    ("Can I show different content to different members?",
     "Yes, using Segments (available on Grow and above). Create a Segment based on tags, audience "
     "attributes, or content completion, then set Visibility on any hub section to restrict it to "
     "members in that segment. Members outside the segment won't see the section at all."),

    ("How do I lock content behind a payment?",
     "Set up a Price in Payments → Pricing, then create a Segment with a Plans condition targeting "
     "that price. Apply the segment to the section's Visibility. Members who subscribe to that "
     "price automatically unlock the gated section — no extra steps needed."),

    ("What features are included on each plan?",
     "All plans include hubs, community discussions, content uploads, and all AI tools "
     "(Wisdom chat, Copilot, AI suggestions). Grow adds segmentation, audience attributes, "
     "achievements, the Hub Switcher, and broadcasts. Scale adds custom CSS and webhooks. "
     "AI is not an upgrade gate — it's available on every plan from Start."),

    ("How do I customize the look of my hub?",
     "Open Customize → Theme to set colors, fonts, background image, and dark mode. "
     "Per-section background colors and text themes are available on all plans. "
     "On the Scale plan you also get Custom CSS for full design control."),
]

# ── 4. Build section objects ───────────────────────────────────────────────
sections = []

# Hero
sections.append({
    "type":"row","label":"FAQ Hero","page_id":pid,"position":0,
    "settings":{"columns":1,"background":{"type":"custom-color","color":"#0F172A"},"textTheme":"light"},
    "blocks":[{
        "type":"column","label":"Column","page_id":pid,"settings":{"size":100},
        "blocks":[
            {"type":"headline","label":"FAQ Title","page_id":pid,
             "title": json.dumps(para("Frequently Asked Questions"))},
            {"type":"text","label":"FAQ Subtitle","page_id":pid,
             "settings":{"value": json.dumps(para("Everything you need to know about your membership hub."))}}
        ]
    }]
})

# Q&A rows — alternating white / light slate
ALT_BG = ["#FFFFFF","#F1F5F9"]
for i,(q,a) in enumerate(FAQ_ITEMS):
    sections.append({
        "type":"row","label":f"FAQ {i+1}","page_id":pid,"position":i+1,
        "settings":{"columns":1,"background":{"type":"custom-color","color":ALT_BG[i%2]},"textTheme":"dark"},
        "blocks":[{
            "type":"column","label":"Column","page_id":pid,"settings":{"size":100},
            "blocks":[
                {"type":"headline","label":"Question","page_id":pid,
                 "title": json.dumps(para(f"Q: {q}"))},
                {"type":"text","label":"Answer","page_id":pid,
                 "settings":{"value": json.dumps(para(a))}}
            ]
        }]
    })

# ── 5. PUT sections + slug ─────────────────────────────────────────────────
print(f"\nPutting {len(sections)} sections to page {faq_hash}…")
put_r = api("PUT",
            f"/api/internal/v2/hubs/{HUB}/pages/{faq_hash}",
            {"slug":"faq","sections":sections})
print(f"  PUT status: {str(put_r)[:150]}")

# ── 6. Verify ──────────────────────────────────────────────────────────────
print("\nVerifying…")
vr = api("GET", f"/api/internal/v2/hubs/{HUB}/pages/{faq_hash}?include[]=sections")
got_sections = vr.get("sections", [])
print(f"  Sections on page: {len(got_sections)}")
for s in got_sections:
    print(f"  ✓ [{s.get('type')}] {s.get('label')!r}  id={s.get('id')}")

# ── 7. Header menu ─────────────────────────────────────────────────────────
print("\nUpdating header menu…")
hub_r  = api("GET", f"/api/internal/v2/hubs/{HUB}?include[]=menuItems")
hub_d  = hub_r.get("data", hub_r)
mi     = hub_d.get("menu_items") or {}
header = mi.get("header") or []
footer = mi.get("footer") or []

if any(item.get("model_id") == faq_id for item in header):
    print("  FAQ already in header menu — skipping")
else:
    clean_h = []
    for item in header:
        ci = dict(item)
        ci["model_type"] = "App\\Page"   # hardcoded literal, never round-tripped
        clean_h.append(ci)
    clean_h.append({
        "menu":"header","type":"page","title":"FAQ",
        "model_type":"App\\Page","model_id":faq_id,
        "position":len(clean_h)+1
    })
    mu = api("PUT", f"/api/internal/v2/hubs/{HUB}",
             {"menu_items":{"header":clean_h,"footer":footer}})
    print(f"  menu PUT: {str(mu)[:80]}")
    # Verify
    vm  = api("GET", f"/api/internal/v2/hubs/{HUB}?include[]=menuItems")
    vmd = vm.get("data", vm)
    vh  = (vmd.get("menu_items") or {}).get("header", [])
    print(f"  Header menu now: {[x.get('title') for x in vh]}")

# ── 8. Summary ─────────────────────────────────────────────────────────────
print(f"\n{'='*55}")
print(f"FAQ page hash : {faq_hash}   id : {faq_id}")
print(f"Editor  : https://app.membership.io/hubs/{HUB}/editor/pages/{faq_hash}")
print(f"Preview : https://hub-4yw4l182x7.membership.io/faq")
print(f"Hub nav : https://hub-4yw4l182x7.membership.io")

#!/usr/bin/env python3
"""
jira_pull.py — pull + enrich + desk-triage-score all open SRCH tickets.

Dependency-free: uses /usr/bin/curl as the HTTP transport (no `requests`) and reads
creds from ENV first, then a .env file (no `python-dotenv`). Portable across the
laptop and the MacBook Air DA server.

Usage:
    python3 jira_pull.py [--jql "project = SRCH AND statusCategory != Done"] [--out srch_triage.csv]

Creds resolution order:
  1. Env vars: JIRA_BASE_URL, JIRA_EMAIL, JIRA_TOKEN or JIRA_API_TOKEN
     (on the DA server these flow from ~/mio-da-server/.env into the agent's shell)
  2. A .env file: --env PATH, else first of ~/Documents/Projects/JiraReader/.env,
     ~/mio-da-server/.env
  JIRA_BASE_URL defaults to northresults.atlassian.net if unset.

The /rest/api/3/search/jql endpoint is used (the old /search is 410 GONE).
Verdicts here are PROVISIONAL (Stage 1). Always verify CLOSE candidates against
git history (verify_github.sh) and live-replicate anything ambiguous — a comment
that says "resolved" is often a mio-smith bot ANALYSIS, not a merged fix.
"""
import argparse, csv, json, os, re, subprocess, sys
from collections import Counter
from datetime import datetime, timezone

INTERNAL = {"Jake Arabski","Claudiu Nicula","Will McArthur","Jamal Naqvi",
            "Milan","Marcus Cohoon","Alkein V"}  # known internal QA reporters — extend as needed
EMAIL   = re.compile(r'[\w.+-]+@[\w-]+\.[\w.-]+')
RESOLVED= re.compile(r'\b(fixed|resolved|deployed|released|no longer (occurs|happens|reproduc)|works now|already (done|fixed|implemented))\b', re.I)
NOREPRO = re.compile(r"(can'?t|cannot|unable to|couldn'?t) reproduc|not reproduc|no longer reproduc", re.I)
DUPE    = re.compile(r'\b(duplicate|dupe of|same as)\b', re.I)
WORKA   = re.compile(r'\bworkaround\b', re.I)

def load_env_file(path):
    out = {}
    try:
        for line in open(path):
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line: continue
            k, v = line.split('=', 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return out

def resolve_creds(env_path):
    base = os.environ.get('JIRA_BASE_URL'); email = os.environ.get('JIRA_EMAIL')
    token = os.environ.get('JIRA_TOKEN') or os.environ.get('JIRA_API_TOKEN')
    cloud = os.environ.get('JIRA_CLOUD_ID')
    if not (email and token):
        candidates = [env_path] if env_path else []
        candidates += [os.path.expanduser("~/Documents/Projects/JiraReader/.env"),
                       os.path.expanduser("~/mio-da-server/.env")]
        for p in candidates:
            if p and os.path.exists(p):
                e = load_env_file(p)
                base  = base  or e.get('JIRA_BASE_URL')
                email = email or e.get('JIRA_EMAIL')
                token = token or e.get('JIRA_TOKEN') or e.get('JIRA_API_TOKEN')
                cloud = cloud or e.get('JIRA_CLOUD_ID')
                if email and token: break
    base = (base or "northresults.atlassian.net").replace("https://","").replace("http://","").rstrip('/')
    # A scoped Atlassian token only works through the cloud gateway; on the site
    # host it answers 404 "does not exist". JIRA_CLOUD_ID switches to the gateway.
    if cloud:
        base = f"api.atlassian.com/ex/jira/{cloud.strip()}"
    if not (email and token):
        sys.exit("Jira creds not found (need JIRA_EMAIL + JIRA_TOKEN/JIRA_API_TOKEN in env or a .env)")
    return base, email, token

def curl_json(method, url, email, token, body=None):
    args = ["/usr/bin/curl","-s","-X",method,url,"-u",f"{email}:{token}","-H","Accept: application/json"]
    if body is not None:
        args += ["-H","Content-Type: application/json","-d",json.dumps(body)]
    out = subprocess.run(args, capture_output=True, text=True).stdout
    try: return json.loads(out)
    except Exception: return {"_raw": out[:300]}

def adf(n):
    if not isinstance(n, dict): return ""
    t = n.get('text','')
    for ch in n.get('content',[]) or []: t += " " + adf(ch)
    return t

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--jql", default="project = SRCH AND statusCategory != Done ORDER BY created ASC")
    ap.add_argument("--env", default=None)
    ap.add_argument("--out", default="srch_triage.csv")
    ap.add_argument("--json", dest="json_out", default=None, help="also write rows as JSON to this path")
    ap.add_argument("--now", default=None)
    a = ap.parse_args()

    base, email, token = resolve_creds(a.env)
    url = f"https://{base}/rest/api/3/search/jql"
    NOW = datetime.fromisoformat(a.now).replace(tzinfo=timezone.utc) if a.now else datetime.now(timezone.utc)
    def dt(s):
        # Jira returns e.g. 2023-01-04T14:54:21.670-0500 (offset w/o colon) — older
        # python fromisoformat rejects it; strptime %z handles it. Keep a fallback.
        try:
            return datetime.strptime(s, "%Y-%m-%dT%H:%M:%S.%f%z")
        except ValueError:
            return datetime.fromisoformat(re.sub(r'([+-]\d{2})(\d{2})$', r'\1:\2', s.replace('Z','+00:00')))

    fields = ['summary','description','status','created','updated','reporter','priority',
              'issuelinks','watches','comment','issuetype']
    issues, tok = [], None
    while True:
        body = {'jql': a.jql, 'fields': fields, 'maxResults': 100}
        if tok: body['nextPageToken'] = tok
        j = curl_json("POST", url, email, token, body)
        issues += j.get('issues', []); tok = j.get('nextPageToken')
        if not tok: break
    print(f"pulled {len(issues)} tickets", file=sys.stderr)

    rows = []
    for i in issues:
        f = i['fields']
        d = adf(f.get('description') or {})
        coms = (f.get('comment') or {}).get('comments', [])
        ct = " ".join(adf(x['body']) for x in coms)
        age = (NOW - dt(f['created'])).days; stale = (NOW - dt(f['updated'])).days
        pri = (f.get('priority') or {}).get('name','?'); typ = f['issuetype']['name']; st = f['status']['name']
        emails = set(EMAIL.findall(d + " " + ct))
        cust = [e for e in emails if not e.endswith(('@searchie.io','@membership.io'))]
        res = ('RESOLVED' if RESOLVED.search(ct) else 'NO-REPRO' if NOREPRO.search(ct)
               else 'DUPLICATE' if DUPE.search(ct) else 'WORKAROUND' if WORKA.search(ct) else '')
        reporter = (f.get('reporter') or {}).get('displayName')
        watch = f['watches']['watchCount']; links = len(f.get('issuelinks', []))
        if st in ("In Progress","Review","Concept Design","Final Design"):
            v, conf = "KEEP (active)", "auto"
        elif res in ("RESOLVED","NO-REPRO","DUPLICATE"):
            v, conf = f"CLOSE ({res.lower()})", "verify-github"   # MUST verify — likely a bot analysis
        elif cust:
            v, conf = "NEEDS-HUMAN (named customer)", "med"
        elif pri in ("High","Highest"):
            v, conf = "NEEDS-REPRO (high pri)", "med"
        elif age > 60 and pri in ("Low","Medium","?") and watch <= 1 and not links:
            v, conf = "CLOSE (stale, low-signal)", "med"
        else:
            v, conf = "NEEDS-REPRO", "low"
        rows.append(dict(key=i['key'], typ=typ, st=st, pri=pri, age=age, stale=stale,
                         rep="INT" if reporter in INTERNAL else "EXT", watch=watch, links=links,
                         coms=len(coms), cust=";".join(cust)[:60], res=res,
                         verdict=v, conf=conf, summary=f['summary'][:80]))

    cols = ['key','typ','st','pri','age','stale','rep','watch','links','coms','cust','res','verdict','conf','summary']
    with open(a.out, 'w', newline='') as fh:
        w = csv.DictWriter(fh, fieldnames=cols); w.writeheader(); w.writerows(rows)
    print(f"wrote {a.out} ({len(rows)} rows)", file=sys.stderr)
    if a.json_out:
        with open(a.json_out, 'w') as fh:
            json.dump(rows, fh)
        print(f"wrote {a.json_out}", file=sys.stderr)
    buck = Counter(r['verdict'].split(' (')[0] for r in rows)
    print("\n=== provisional buckets (Stage 1 — verify before trusting) ===")
    for k, n in buck.most_common(): print(f"  {n:3}  {k}")

if __name__ == "__main__":
    main()

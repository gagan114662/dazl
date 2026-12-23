"""Replay of the fast company read (branch spike/fast-company-read, ops/spikes/fast_company_read.py) on an accuracy set's saved pages.

    python3 ops/fast_read_replay.py <fast_company_read.py> <set-dir> <rows.jsonl> [batch] [parallel]

The spike's own code runs unchanged, model call and on-page check included. Only its network is swapped: the company list is the set's
companies with a page read, and every page comes from the saved answers (web/scripts/read-accuracy.mts save). The spike asks for
http:// as listed; the saved answers are the product's https reads, so http:// is read as https://. A page that was never saved reads as
a failed fetch and is counted. One JSON line a company: company_id, people [{name, title, email}], emails (the inbox and the people's
addresses). The rows hold names and addresses: keep them on the search host."""
import asyncio, gzip, json, os, sys, tempfile, types
# The spike imports hermes_bootstrap, which starts the running script again under Hermes's own Python with the same arguments. Imported
# here first, it restarts this replay; imported first by the spike under the spike's arguments, it would start the live spike instead.
sys.path.insert(0, os.path.expanduser('~/.hermes/hermes-agent'))
import hermes_bootstrap  # noqa: E402,F401

spike, set_dir, out_path = sys.argv[1], sys.argv[2], os.path.abspath(sys.argv[3])
batch, parallel = (sys.argv[4:6] + ['8', '8'])[:2]
saved = []
for f in sorted(f for f in os.listdir(os.path.join(set_dir, 'companies')) if f.endswith('.json.gz')):
    c = json.loads(gzip.decompress(open(os.path.join(set_dir, 'companies', f), 'rb').read()))
    if any(r and r['status'] == 200 and r['body'] and not u.endswith('/robots.txt') for u, r in c['responses'].items()):
        saved.append(c)
responses = {u: r for c in saved for u, r in c['responses'].items()}
# The spike's rows name a company only by its website.
by_site = {}
for c in saved: by_site.setdefault(c['website'], []).append(c['company_id'])
assert all(len(v) == 1 for v in by_site.values()), 'two companies share a website'
missed = []

class Body:
    def __init__(self, text): self.raw = text.encode('utf-8')
    async def read(self, n): return self.raw[:n]

class Answer:
    def __init__(self, r):
        self.status, self.url, self.charset, self.content = r['status'], r['finalUrl'], 'utf-8', Body(r['body'])
        # The product's fetch keeps a body only for an HTML or text answer, which is what the spike's content-type test asks.
        self.headers = {'content-type': 'text/html' if r['body'] else ''}
    async def __aenter__(self): return self
    async def __aexit__(self, *exc): return False

class Session:
    def __init__(self, *a, **k): pass
    async def __aenter__(self): return self
    async def __aexit__(self, *exc): return False
    def get(self, url, **k):
        url = 'https://' + url[len('http://'):] if url.startswith('http://') else url
        if url not in responses: missed.append(url); raise OSError('not saved')
        if responses[url] is None: raise OSError('fetch failed when saved')
        return Answer(responses[url])

sys.argv = [spike, str(len(saved)), batch, parallel]
mod = types.ModuleType('fast_company_read')
src = open(spike).read()
assert src.rstrip().endswith('asyncio.run(main())')
exec(compile(src.rstrip()[:-len('asyncio.run(main())')], spike, 'exec'), mod.__dict__)
mod.aiohttp = types.SimpleNamespace(TCPConnector=lambda **k: None, ClientTimeout=lambda **k: None, ClientSession=Session)
async def from_set(_session):
    return [{'id': c['company_id'], 'name': c['name'], 'website': c['website']} for c in saved], {'total': len(saved), 'with_website': len(saved), 'with_email': None}
mod.companies = from_set
assert mod.main.__globals__['companies'] is from_set and mod.main.__globals__['aiohttp'] is mod.aiohttp
# The spike writes rows.json, with names and addresses, in the folder it runs in.
work = tempfile.mkdtemp(prefix='fast-read-')
os.chdir(work)
try:
    asyncio.run(mod.main())
    rows = json.load(open('rows.json'))
finally:
    if os.path.exists('rows.json'): os.remove('rows.json')
    os.chdir('/'); os.rmdir(work)
with os.fdopen(os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as fh:
    for r in rows:
        people = [{'name': p.get('name'), 'title': p.get('title'), 'email': p.get('email')} for p in r['people']]
        emails = [e for e in [r.get('inbox')] + [p['email'] for p in people] if e]
        fh.write(json.dumps({'company_id': by_site[r['site']][0], 'people': people, 'emails': emails}, ensure_ascii=False) + '\n')
os.chmod(out_path, 0o600)
print(json.dumps({'rows': len(rows), 'asked_but_not_saved': len(missed)}))

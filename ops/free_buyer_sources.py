"""Bounded free-source retrieval; no inference, credentials or paid API calls."""
import asyncio
import html
import re
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from urllib.parse import urlsplit, parse_qs
SOURCES = ('searxng', 'bing-rss', 'duckduckgo')


def clean(rows):
    out = []
    for r in rows if isinstance(rows, list) else []:
        if not isinstance(r, dict): continue
        title, url, snippet = r.get('title'), r.get('url'), r.get('snippet')
        if not all(isinstance(v, str) for v in [title,url,snippet]): continue
        u = urlsplit(url)
        if u.scheme not in ['http','https'] or not u.hostname or u.username or u.password: continue
        out.append({'title': title[:300], 'url': url, 'snippet': snippet[:1000]})
        if len(out) == 12: break
    return out


async def search_queries(queries, fetcher):
    async def one(query):
        answered = False
        for source in SOURCES:
            try:
                rows = await fetcher(source, query)
                if not isinstance(rows, list): raise ValueError('invalid_source_response')
                answered = True
                valid = clean(rows)
                if valid: return query, valid, source, False
            except Exception:
                continue
        return query, [], None, not answered
    rows = await asyncio.gather(*(one(q) for q in queries))
    return {'results': {q:r for q,r,_,_ in rows}, 'sources': {q:s for q,_,s,_ in rows}, 'all_unavailable': bool(rows) and all(failed for _,_,_,failed in rows)}


class ResultLinks(HTMLParser):
    def __init__(self):
        super().__init__(); self.rows=[]; self.capture=None; self.parts=[]
    def handle_starttag(self, tag, attrs):
        a=dict(attrs)
        if tag=='a' and 'result__a' in a.get('class','').split():
            target=a.get('href',''); parsed=urlsplit(target)
            if parsed.hostname and parsed.hostname.endswith('duckduckgo.com'): target=parse_qs(parsed.query).get('uddg',[target])[0]
            self.capture=target;self.parts=[]
    def handle_data(self,data):
        if self.capture is not None:self.parts.append(data)
    def handle_endtag(self,tag):
        if tag=='a' and self.capture is not None:
            title=''.join(self.parts).strip();self.rows.append({'title':title,'url':self.capture,'snippet':title});self.capture=None


async def fetch_source(client, source, query, upstream):
    if source=='searxng': url=upstream+'/search';params={'q':query,'format':'json','engines':'brave,yahoo'}
    elif source=='bing-rss': url='https://www.bing.com/search';params={'q':query,'format':'rss'}
    else: url='https://html.duckduckgo.com/html/';params={'q':query}
    async with client.get(url, params=params) as response:
        if response.status != 200: raise ValueError('source_unavailable')
        data=bytearray()
        async for chunk in response.content.iter_chunked(65536):
            data.extend(chunk)
            if len(data)>1048576: raise ValueError('source_response_too_large')
    if source=='searxng':
        import json
        result=json.loads(data)
        failed={row[0] for row in result.get('unresponsive_engines',[]) if isinstance(row,list) and row and isinstance(row[0],str)}
        if not result.get('results') and {'brave','yahoo'}.issubset(failed): raise ValueError('source_unavailable')
        return [{'title':r.get('title',''),'url':r.get('url',''),'snippet':r.get('content','')} for r in result.get('results',[])[:12]]
    if source=='bing-rss':
        root=ET.fromstring(data)
        if root.tag!='rss':raise ValueError('invalid_feed')
        return [{'title':r.findtext('title',''),'url':r.findtext('link',''),'snippet':html.unescape(re.sub('<[^>]*>','',r.findtext('description','')))} for r in root.findall('./channel/item')[:12]]
    parser=ResultLinks();parser.feed(data.decode('utf-8',errors='replace'))
    if not parser.rows:raise ValueError('source_returned_no_parseable_results')
    return parser.rows

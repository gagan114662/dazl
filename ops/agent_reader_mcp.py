#!/usr/bin/python3
"""Stage 2 (ops/agent_worker.py): a stdio MCP server with one tool, read_page. GET only, public http(s) only, verbatim text.

The address check here is a first refusal; the wall is the worker sandbox, which denies private networks to the whole run."""
import gzip, html, ipaddress, json, re, socket, sys, time, urllib.parse, urllib.request, zlib
from html.parser import HTMLParser

START = time.time()
MAX_BYTES, MAX_CHARS = 3_000_000, 14_000
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36"


def public(url):
    p = urllib.parse.urlsplit(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        raise ValueError("only public http(s) URLs")
    for ai in socket.getaddrinfo(p.hostname, p.port or 443):
        if not ipaddress.ip_address(ai[4][0]).is_global:
            raise ValueError("non-public address refused")


class Guard(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        public(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def cfdecode(h):
    b = bytes.fromhex(h)
    return "".join(chr(c ^ b[0]) for c in b[1:])


class Text(HTMLParser):
    def __init__(self, base):
        super().__init__()
        self.base, self.out, self.links, self.skip, self.meta, self.ld = base, [], [], 0, [], False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "script" and a.get("type") == "application/ld+json":
            self.ld = True
        elif tag in ("script", "style", "noscript", "svg"):
            self.skip += 1
        if tag == "a" and a.get("href"):
            h = a["href"]
            if "/cdn-cgi/l/email-protection#" in h:
                h = "mailto:" + cfdecode(h.split("#")[1])
            self.links.append(urllib.parse.urljoin(self.base, h))
        if a.get("data-cfemail"):
            self.out.append(cfdecode(a["data-cfemail"]))
        if tag == "meta" and re.search("date|time|published|modified", str(a.get("property") or a.get("name") or ""), re.I):
            self.meta.append(f"{a.get('property') or a.get('name')}={a.get('content')}")
        if tag == "time" and a.get("datetime"):
            self.meta.append("time=" + a["datetime"])
        if tag in ("p", "div", "li", "br", "tr", "h1", "h2", "h3", "h4", "section"):
            self.out.append("\n")

    def handle_endtag(self, tag):
        if tag == "script" and self.ld:
            self.ld = False
        elif tag in ("script", "style", "noscript", "svg"):
            self.skip = max(0, self.skip - 1)

    def handle_data(self, d):
        if self.ld:
            self.meta += [f"{k}={v}" for k, v in re.findall(r'"(datePosted|datePublished|dateModified|validThrough)"\s*:\s*"([^"]+)"', d)]
        elif not self.skip and "[email\xa0protected]" not in d:
            self.out.append(d)


def read_page(url, offset=0):
    public(url)
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html,*/*", "Accept-Encoding": "gzip, deflate", "Accept-Language": "en"})
    with urllib.request.build_opener(Guard).open(req, timeout=20) as r:
        raw, final, ctype = r.read(MAX_BYTES), r.geturl(), r.headers.get("content-type", "")
        enc = r.headers.get("content-encoding")
        if enc == "gzip":
            raw = gzip.decompress(raw)
        elif enc == "deflate":
            raw = zlib.decompress(raw)
        charset = r.headers.get_content_charset() or "utf-8"
    if not re.search("text|html|json|xml", ctype):
        raise ValueError("not a text page: " + ctype)
    doc = raw.decode(charset, "replace")
    p = Text(final)
    if "html" in ctype:
        p.feed(doc)
    else:
        p.out = [doc]
    text = re.sub(r"[ \t\xa0]+", " ", "".join(p.out))
    text = re.sub(r"\n\s*\n+", "\n", text).strip()
    links = list(dict.fromkeys(p.links))
    mails = [html.unescape(x) for x in links if x.startswith("mailto:")]
    head = f"URL: {final}\nDATES IN PAGE MARKUP: {'; '.join(dict.fromkeys(p.meta)) or 'none'}\nMAILTO LINKS: {' '.join(mails) or 'none'}\n"
    body = text[offset:offset + MAX_CHARS]
    more = f"\n[{len(text) - offset - MAX_CHARS} more chars; call with offset={offset + MAX_CHARS}]" if len(text) > offset + MAX_CHARS else ""
    nav = [x for x in links if x.startswith("http")][:120]
    return head + "TEXT:\n" + body + more + ("\nLINKS:\n" + "\n".join(nav) if not offset else "")


TOOL = {"name": "read_page", "description": "Fetch a public web page. Returns its exact text, mailto links, markup dates and links. Use offset for long pages.",
        "inputSchema": {"type": "object", "properties": {"url": {"type": "string"}, "offset": {"type": "integer"}}, "required": ["url"]}}

def main():
    for line in sys.stdin:
        m = json.loads(line)
        if "id" not in m:
            continue
        method, res = m.get("method"), {}
        if method == "initialize":
            res = {"protocolVersion": m["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "reader", "version": "1"}}
        elif method == "tools/list":
            res = {"tools": [TOOL]}
        elif method == "tools/call":
            a = m["params"]["arguments"]
            try:
                out, err = read_page(a["url"], int(a.get("offset") or 0)), False
            except Exception as e:
                out, err = f"could not read: {type(e).__name__}: {e}"[:300], True
            out = f"[{int(time.time() - START)}s of 600s used]\n" + out
            res = {"content": [{"type": "text", "text": out}], "isError": err}
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": res}), flush=True)


if __name__ == '__main__':
    main()

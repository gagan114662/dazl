"""dazl's contact crawler (#2550 design step 2): the contacts each company's own website publishes - email addresses, phone numbers,
and named people with a leading role - each with the page it came from and the time it was read.

It reads pages and fetches none: ops/company_pages.py reads each site politely (its rules are there) and keeps its pages whole in a
page cache, and this reads that cache. No model, no key, no paid call. Nothing is guessed or built from a pattern: an address is kept
only as the page shows it to a visitor (a Cloudflare-protected or bracketed address is shown to every visitor, so it is read too).

The cache and the contacts file hold people's names and addresses, so they never leave the search host.

  python contact_crawler.py contacts --cache PATH --out FILE   each address at a company's own domain, one JSON line each, as
                                                               web/scripts/email-quality.mts reads a contacts file
  python contact_crawler.py report --cache PATH                its counts as JSON, never a name or an address
"""
import argparse
import json
import os
import re
import time
import unicodedata
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

import company_base
import company_pages
from company_pages import registrable, same_owner


# ---- what a page shows --------------------------------------------------------------------------------------------------------

BLOCKS = {'address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2',
          'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'section', 'table', 'td', 'th', 'tr', 'ul'}
HIDDEN = {'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'title', 'select', 'textarea', 'object'}


class Reader(HTMLParser):
    """One pass over a page: its visible text as lines, its links, mailto and tel targets, Cloudflare-protected addresses and JSON-LD."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.lines, self.line, self.links, self.mailto, self.tel, self.protected, self.ld = [], [], [], [], [], [], []
        self.hidden, self.anchor, self.script = 0, None, None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        for value in (attrs.get('data-cfemail'), (attrs.get('href') or '').partition('/cdn-cgi/l/email-protection#')[2]):
            if value and not self.hidden:
                self.protected.append(value)
        if tag == 'script' and not self.hidden and (attrs.get('type') or '').strip().lower() == 'application/ld+json':
            self.script = []
        if tag in HIDDEN:
            self.hidden += 1
        elif tag in BLOCKS:
            self.newline()
        else:
            self.gap()
        if tag == 'a':
            href = (attrs.get('href') or '').strip()
            if self.hidden:
                pass
            elif href.lower().startswith('mailto:'):
                self.mailto.append(href[7:])
            elif href.lower().startswith('tel:'):
                self.tel.append(href[4:])
            self.anchor = [href, []]

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag in HIDDEN:
            self.hidden -= 1

    def handle_endtag(self, tag):
        if tag in HIDDEN:
            self.hidden = max(0, self.hidden - 1)
            if tag == 'script' and self.script is not None:
                self.ld.append(''.join(self.script))
                self.script = None
        elif tag in BLOCKS:
            self.newline()
        else:
            self.gap()
        if tag == 'a' and self.anchor:
            self.links.append((self.anchor[0], ' '.join(''.join(self.anchor[1]).split())))
            self.anchor = None

    def handle_data(self, data):
        if self.script is not None:
            self.script.append(data)
        elif not self.hidden:
            self.line.append(data)
            if self.anchor:
                self.anchor[1].append(data)

    def gap(self):
        # Two elements side by side are two texts: "(403) 555-0022" and "office@x" must not read as one "0022office@x".
        if not self.hidden:
            self.line.append(' ')
            if self.anchor:
                self.anchor[1].append(' ')

    def newline(self):
        text = ' '.join(''.join(self.line).split())
        if text:
            self.lines.append(text)
        self.line = []

    def close(self):
        super().close()
        self.newline()


def parse(html):
    reader = Reader()
    try:
        reader.feed(html[:company_pages.PAGE_BYTES])
        reader.close()
    except (AssertionError, ValueError):  # html.parser gives up on a few broken declarations; what it read so far is kept
        reader.newline()
    return reader


# ---- email addresses ---------------------------------------------------------------------------------------------------------

ADDRESS = re.compile(r'[a-z0-9][a-z0-9._%+-]{0,63}@(?:[a-z0-9](?:[a-z0-9-]{0,62})?\.){1,8}[a-z]{2,24}', re.I)
# An address in running text is taken whole or not at all: never the tail of a longer local part, or of a name with a letter or an
# apostrophe the pattern does not take, which would be an address nobody printed. Other scripts' letters may touch it ("邮箱info@").
INSIDE = r'a-z0-9_%+\u00c0-\u024f'
FOUND = re.compile(rf'(?<![{INSIDE}])(?<![{INSIDE}][.\'\u2019-])' + ADDRESS.pattern + r'(?![a-z0-9-])', re.I)
MOST_PER_PAGE = 200     # one page's addresses and numbers kept; comparing thousands of numbers with each other takes minutes
MOST_PER_ROW = 20       # what one company's row carries of each (web/lib/search/company-base.ts keeps no more)
FILE = re.compile(r'\.(?:png|jpe?g|gif|webp|svg|css|js)$', re.I)
AT = r'\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\{\s*at\s*\})\s*'
DOT = r'\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\{\s*dot\s*\})\s*'
BRACKETED = re.compile(rf'(?<![\w.%+\'\u2019-])([a-z0-9][a-z0-9._%+-]{{0,63}}){AT}([a-z0-9][a-z0-9-]{{0,62}}(?:(?:\.|{DOT})[a-z0-9-]{{1,63}}){{1,8}})(?![\w-])', re.I)


# Names reserved for examples (RFC 2606): a form's "name@example.com" hint is not an address. (The .example names in the tests are
# the same reservation's other half, kept usable so the tests need no real company's domain.)
PLACEHOLDER = re.compile(r'@(?:example\.(?:com|net|org)|[\w.-]+\.(?:test|invalid|localhost))$')


def address(raw):
    value = unquote(raw).strip().strip('.,;:').lower()
    return value if ADDRESS.fullmatch(value) and not FILE.search(value) and not PLACEHOLDER.search(value) else None


def unprotect(hexed):
    """Cloudflare's email protection: hex pairs, the first is a key XORed with every following byte. Every visitor's browser decodes it."""
    if not re.fullmatch(r'(?:[0-9a-f]{2}){3,300}', hexed, re.I):
        return None
    key = int(hexed[:2], 16)
    try:
        text = bytes(int(hexed[i:i + 2], 16) ^ key for i in range(2, len(hexed), 2)).decode('utf-8')
    except UnicodeDecodeError:
        return None
    return address(text.split('?')[0])


def emails(reader):
    found = []
    for target in reader.mailto:
        found += [address(part) for part in re.split(r'[,;]', target.split('?')[0])]
    found += [unprotect(h) for h in reader.protected]
    for line in reader.lines:
        found += [address(m.group(0)) for m in FOUND.finditer(line)]
        found += [address(m.group(1) + '@' + re.sub(DOT, '.', m.group(2), flags=re.I)) for m in BRACKETED.finditer(line)]
    return list(dict.fromkeys(a for a in found if a))


# ---- phone numbers -----------------------------------------------------------------------------------------------------------

NUMBER = r'\+?\(?\d[\d\s()./\u2013-]{5,24}\d'
LABELLED = re.compile(r'(?<!\w)(?:tel|tél|telefon|telephone|téléphone|teléfono|telefone|telefono|phone|fon)(?!\w)\.?\s*:?\s*(' + NUMBER + ')', re.I)


def phone(raw):
    number = ' '.join(unquote(str(raw)).split(';')[0].split(',')[0].split())
    digits = re.sub(r'\D', '', number)
    if not 7 <= len(digits) <= 15 or not re.fullmatch(r'\+?[\d\s().\/\u2013-]+', number):
        return None
    return {'number': number, 'dial': ('+' if number.startswith('+') else '') + digits}


# ---- named people ------------------------------------------------------------------------------------------------------------

# Leading, ownership and management titles in the languages of the first countries read; no industry's own titles. A page names
# its own people this way; any other line next to a name (a trade, a department, a profession) does not make a lead's buyer.
ROLE = re.compile(r'(?<![\w-])(?:' + '|'.join((
    r'owner', r'co-?owner', r'co-?founder', r'founder', r'ceo', r'coo', r'cfo', r'cto', r'cmo', r'cio', r'chief(?: \w+){1,2} officer',
    r'president', r'vice[- ]president', r'chair(?:man|woman|person)?', r'managing director', r'director', r'partner', r'principal',
    r'proprietor', r'manager', r'head of', r'board member',
    r'geschäftsführ\w*', r'inhaber\w*', r'mitinhaber\w*', r'gründer\w*', r'mitgründer\w*', r'vorstand\w*', r'vorsitzend\w*',
    r'prokurist\w*', r'leiter\w*', r'leitung', r'betriebsleit\w*',
    r'gérant\w*', r'co-?fondat\w*', r'fondat\w*', r'président\w*', r'directeur\w*', r'directrice\w*', r'associé\w*', r'propriétaire',
    r'responsable', r'fundador\w*', r'cofundador\w*', r'director\w*', r'diretor\w*', r'gerente', r'socio\w*', r'sócio\w*', r'propietari\w*',
    r'proprietári\w*', r'dueñ\w*', r'presidente', r'titolare', r'fondatore', r'amministrator\w*', r'eigenaar', r'oprichter',
    r'bedrijfsleider', r'zaakvoerder', r'مؤسس', r'المؤسس', r'مدير', r'المدير', r'الرئيس', r'شريك', r'مالك')) + r')(?!\w)', re.I)
# "Represented by": the legal notice's own word for whoever runs the company.
REPRESENTS = re.compile(r'(?<!\w)(?:vertreten durch|vertretungsberechtigt\w*|represented by|représentée? par|representad[oa] por)(?!\w)', re.I)
# Words of menus and headings that a capitalised two-word line ("Contact Us", "Unser Team") shares with a name.
NOT_NAME = set('''about us our team teams contact contacts read more meet the get in touch home menu services service opening hours call now book
online view all news blog careers jobs privacy policy terms legal notice welcome learn see find follow sign log request quote free office
customer support sales management leadership staff people board directors partners company group street road avenue suite floor
über uber ueber uns unser unsere kontakt aufnehmen start impressum datenschutz leistungen karriere aktuell geschichte ansprechpartner
standort anfahrt team nous notre équipe equipe contactez accueil mentions légales nosotros nuestro nuestra equipo contacto contato sobre
quienes somos inicio chi siamo your my his her their its we you'''.split())
# A legal notice's own titles, written before the name with no colon ("Inhaberin A B"). English titles are left out: "Director
# Business Development" puts a capitalised department where these put a name.
TITLE_FIRST = re.compile(r'(?:inhaber\w*|mitinhaber\w*|geschäftsführ\w*|gérant\w*|propriétaire|titolare|eigenaar|zaakvoerder)', re.I)
# A section heading's own words ("CEO Message", "Grußwort des Vorstands") beside a title.
HEADING = re.compile(r'(?<!\w)(?:messages?|grußwort|grusswort|nachricht|mot|mensaje|messaggio)(?!\w)', re.I)
# A title naming where its holder works ("President at A B"): another firm's person when that firm is not the site's own.
EMPLOYER = re.compile(r'(?<!\w)(?:at|à|bei|chez)\s+([A-ZÀ-Þ][\w&.-]*)')
PARTICLES = {'van', 'von', 'der', 'den', 'de', 'da', 'di', 'du', 'del', 'della', 'la', 'le', 'al', 'el', 'bin', 'ibn', 'ten', 'ter', 'zu'}
HONORIFIC = re.compile(r'^(?:(?:dr|prof|dipl|ing|mag|mr|mrs|ms|sir|dame)\.?(?:-\w+\.?)?\s+)+', re.I)


def capitalised(word):
    parts = re.split(r"[-'\u2019]", re.sub(r'^Ma?c(?=[A-Z][a-z])', '', word))
    return all(len(part) >= 2 and part[0].isupper() and part[1:].isalpha() and part[1:].islower() for part in parts)


def person_name(text):
    """The text when the whole of it is a person's name as people write it (two to four capitalised words), else None."""
    text = ' '.join(str(text or '').split())
    words = HONORIFIC.sub('', text).split()
    if not 3 <= len(text) <= 60 or not 2 <= len(words) <= 4 or ROLE.search(text) or any(w.lower() in NOT_NAME for w in words):
        return None
    for i, w in enumerate(words):
        if not (capitalised(w) or (0 < i < len(words) - 1 and (w in PARTICLES or re.fullmatch(r'[A-Z]\.', w)))):
            return None
    return text


SENTENCE = re.compile(r"(?<!\w)(?:a|an|the|your|our)(?!\w)|['\u2019]s(?!\w)", re.I)
DASH = re.compile(r'\s+[\u2013\u2014|-]\s+|,\s+')


def letters(text):
    return re.sub(r'[^a-z0-9]', '', folded(text))


def titled(text):
    """(title, name) when the text is a legal notice's title and then a name with nothing between them ("Inhaberin A B"), else None."""
    title, _, rest = ' '.join(text.split()).partition(' ')
    return (title, rest) if TITLE_FIRST.fullmatch(title) and person_name(rest) else None


def role_line(text, links=(), site=''):
    """The text when it is a title: short, naming a leading role, and not a menu item, a sentence ("Become a member-owner"), a
    possessive ("Chairman's message"), a heading ("CEO message"), another person's own line ("A B - Office Manager", "Inhaberin A B"),
    a title cut off at a comma whose next line names the holder's firm, or a title at another firm than the site's own."""
    if len(text) > 60 or len(text.split()) > 8 or re.search(r'[:@]|https?://|www\.', text) or not ROLE.search(text) or person_name(text) or text in links \
            or SENTENCE.search(text) or person_name(DASH.split(text)[0]) or HEADING.search(text) or titled(text) \
            or re.search(r'(?:[,&]|\s(?:and|und|et|y))$', text.strip()):
        return None
    label = letters(registrable(site).split('.')[0]) if site else ''
    if any(letters(m.group(1)) not in label for m in EMPLOYER.finditer(text)):
        return None
    return text


def capitalised_runs(line):
    """Whole runs of capitalised words, as a name is written in running text: "Inner Strength Physical Therapy" is one run, so its
    "Inner Strength" is not taken for a name. A particle or an initial may sit inside a run; punctuation ends one."""
    run = []
    for raw in line.split() + ['']:
        word = raw.strip('.,;:()|"\u201c\u201d')
        if word and (capitalised(word) or (run and (word in PARTICLES or re.fullmatch(r'[A-Z]\.', raw)))):
            run.append(raw if re.fullmatch(r'[A-Z]\.', raw) else word)
            if raw != word and raw[-1] in '.,;:)|' and not re.fullmatch(r'[A-Z]\.|(?:Dr|Prof|Mr|Mrs|Ms)\.', raw):
                yield ' '.join(run)
                run = []
            continue
        if run:
            yield ' '.join(run)
        run = []


FOREIGN = re.compile(r'(?:https?://|www\.)([\w.-]+\.[a-z]{2,24})|@([\w-]+(?:\.[\w-]+)*\.[a-z]{2,24})', re.I)


def mailbox_names(name):
    words = [unicodedata.normalize('NFKD', w).encode('ascii', 'ignore').decode().lower() for w in HONORIFIC.sub('', name).split()]
    words = [re.sub(r'[^a-z]', '', w) for w in words if w not in PARTICLES]
    if len(words) < 2:
        return set()
    first, last = words[0], words[-1]
    return {first + last, last + first, first[0] + last, first + last[0], last + first[0]} if len(first) >= 2 and len(last) >= 2 and first != last else set()


def people(reader, site, own):
    """Named people with a leading role, from the page's structured data, its legal notice lines ("Geschäftsführer: A B"), its team
    cards (a name, then its role on one of the next two lines) and its named mailboxes (a.b@ the company's own domain beside "A B")."""
    found = []

    site_name = letters(registrable(site).split('.')[0])

    def add(name, role, email=None):
        name = person_name(name)
        # A card or credit for the company itself ("A B Dental Care" on abdentalcare.com). Two words are kept: a one-person firm's
        # site is often its owner's name.
        if name and not (len(name.split()) >= 3 and letters(name) == site_name):
            found.append({'name': name, 'role': role, 'email': email})

    for block in reader.ld:
        try:
            data = json.loads(block, strict=False)
        except (ValueError, RecursionError):  # not JSON, or nested past what can be parsed
            continue
        for item in walk(data):
            if 'Person' in str(item.get('@type')) and ROLE.search(str(item.get('jobTitle') or '')):
                add(item.get('name'), str(item['jobTitle']).strip())
            for founder in listed(item.get('founder')):
                if isinstance(founder, dict) and 'Person' in str(founder.get('@type')) and not ROLE.search(str(founder.get('jobTitle') or '')):
                    add(founder.get('name'), 'founder')
    lines = reader.lines
    links = {text for _, text in reader.links}
    foreign = False
    for i, line in enumerate(lines):
        # A legal notice names the company's people first; a line with another firm's website starts that firm's credit (a designer's owner).
        foreign = foreign or any(registrable((m.group(1) or m.group(2)).lower().removeprefix('www.')) != registrable(site) for m in FOREIGN.finditer(line))
        label, colon, rest = line.partition(':')
        if colon and not foreign and len(label) <= 40 and len(label.split()) <= 5 and (ROLE.search(label) or REPRESENTS.search(label)) \
                and not person_name(label):
            names = rest.strip() or (lines[i + 1] if i + 1 < len(lines) else '')
            for part in re.split(r',|;| und | and | et | y | & ', names):
                add(part.strip(), label.strip())
        parts = DASH.split(line, maxsplit=1)
        if not foreign and (pair := titled(line)):
            add(pair[1], pair[0])
        elif len(parts) == 2 and person_name(parts[0]) and role_line(parts[1], links, site):
            add(parts[0], parts[1])
        elif person_name(line):
            for after in lines[i + 1:i + 3]:
                if person_name(after) or person_name(DASH.split(after)[0]) or titled(after):
                    break
                if role_line(after, links, site):
                    add(line, after)
                    break
    runs = [name for line in lines for run in capitalised_runs(line) if (name := person_name(run))]
    for email in own:
        key = re.sub(r'[._-]', '', email.split('@')[0])
        for name in runs:
            if key in mailbox_names(name):
                add(name, None, email)
    out = {}
    for p in found:
        key = folded(HONORIFIC.sub('', p['name']))
        if key in out:
            out[key]['role'] = out[key]['role'] or p['role']
            out[key]['email'] = out[key]['email'] or p['email']
        else:
            out[key] = p
    return list(out.values())


def walk(data):
    stack = [data]
    while stack:
        item = stack.pop()
        if isinstance(item, dict):
            yield item
            stack.extend(item.values())
        elif isinstance(item, list):
            stack.extend(item)


def listed(value):
    return value if isinstance(value, list) else [value] if value else []


def folded(text):
    return company_base.folded(text)


def read_page(html, url, site, also=(), named=True):
    """The contacts one page shows. site: the company's listed website host (also: another host of the same company, where its home
    page moved); an address on another domain is kept but not as the company's own. named=False reads no people: they take a third
    of the time."""
    reader = parse(html)
    found = emails(reader)
    numbers = [phone(t) for t in reader.tel]
    for block in reader.ld:
        try:
            data = json.loads(block, strict=False)
        except (ValueError, RecursionError):  # not JSON, or nested past what can be parsed
            continue
        for item in walk(data):
            numbers += [phone(t) for t in listed(item.get('telephone')) if isinstance(t, (str, int))]
            found += [address(str(e).removeprefix('mailto:')) for e in listed(item.get('email')) if isinstance(e, str)]
    for line in reader.lines:
        numbers += [phone(m.group(1)) for m in LABELLED.finditer(line)]
    found = list(dict.fromkeys(a for a in found if a))
    domains = {registrable(h) for h in (site, *also)}
    found.sort(key=lambda a: registrable(a.split('@')[1]) not in domains)  # the company's own are kept first
    found = found[:MOST_PER_PAGE]
    own = [a for a in found if registrable(a.split('@')[1]) in domains]
    phones = []
    for n in numbers:
        if n and len(phones) < MOST_PER_PAGE and not any(same_number(n['dial'], p['dial']) for p in phones):
            phones.append({**n, 'page': url})
    return {'emails': [{'address': a, 'own': a in own, 'page': url} for a in found], 'phones': phones,
            'people': [{**p, 'page': url} for p in people(reader, site, own)] if named else []}


def same_number(a, b):
    """One line written two ways: 01803 555225, +44 1803 555225 and +44 (0)1803 555225 end in the same national number."""
    a, b = a.lstrip('+').lstrip('0'), b.lstrip('+').lstrip('0')
    short, long = sorted((a, b), key=len)
    return len(short) >= 7 and long.endswith(short)


def merge(into, more):
    """Another page's contacts added to a site's. A person already found is found again unless this page gives a role or a mailbox
    the earlier record lacks: that record is kept too, with its own page."""
    for kind, same in (('emails', lambda a, b: a['address'] == b['address']), ('phones', lambda a, b: same_number(a['dial'], b['dial'])),
                       ('people', lambda a, b: folded(HONORIFIC.sub('', a['name'])) == folded(HONORIFIC.sub('', b['name']))
                        and not (a['role'] and not b['role']) and not (a['email'] and not b['email']))):
        for c in more[kind]:
            if not any(same(c, have) for have in into[kind]):
                into[kind].append(c)
    return into


# ---- a site's cached pages --------------------------------------------------------------------------------------------------

def read_cached(host, pages, named=True):
    """What a company's own cached pages ([{url, html}]) publish. host: its listed website's host. A page on another owner's site
    (a home page that moved to a domain market) says nothing about this company."""
    found = {'emails': [], 'phones': [], 'people': []}
    for page in pages:
        landed = (urlsplit(page['url']).hostname or '').removeprefix('www.')
        if landed == host or same_owner(host, landed):
            merge(found, read_page(page['html'], page['url'], host, also=(landed,), named=named))
    return found


def site_contacts(host, pages):
    """What a company's own pages publish, for its row in a search's list: the addresses on its own domain and its phones, each with
    the page that shows it, and the day its newest page was read. pages: the page cache's raw HTML for the company ({url, html,
    read_at}). None when none of its pages is cached."""
    if not pages:
        return None
    found = read_cached(host, pages, named=False)
    return {'emails': [{'address': e['address'], 'page': e['page']} for e in found['emails'] if e['own']][:MOST_PER_ROW],
            'phones': [{'number': n['number'], 'page': n['page']} for n in found['phones']][:MOST_PER_ROW],
            'read': time.strftime('%Y-%m-%d', time.gmtime(max(int(page['read_at']) for page in pages)))}


def published(cache):
    """Each address at a company's own domain that its pages publish, as web/scripts/email-quality.mts reads a contacts file: email,
    website (where its home page was read), person (whose named mailbox it is, else None), source (the page that shows it) and
    seen_at (when that page was read, Unix seconds). Another firm's address on its pages is not the company's, so it is left out."""
    for host, site in cache.sites():
        if site['status'] != 'read':
            continue
        found = read_cached(host, site['pages'])
        owners = {p['email']: p['name'] for p in found['people'] if p.get('email')}
        for e in found['emails']:
            if e['own']:
                yield {'email': e['address'], 'website': site['url'], 'person': owners.get(e['address']), 'source': e['page'],
                       'seen_at': site['read_at']}


def report(cache):
    """Counts only, never a name or an address: of the sites in a page cache, how many were read and what their pages publish."""
    out = {'sites': 0, 'read': 0, 'with_own_email': 0, 'with_any_email': 0, 'with_person': 0, 'with_person_email': 0, 'with_phone': 0}
    statuses = {}
    for host, site in cache.sites():
        out['sites'] += 1
        statuses[site['status']] = statuses.get(site['status'], 0) + 1
        if site['status'] != 'read':
            continue
        out['read'] += 1
        c = read_cached(host, site['pages'])
        out['with_own_email'] += any(e['own'] for e in c['emails'])
        out['with_any_email'] += bool(c['emails'])
        out['with_person'] += bool(c['people'])
        out['with_person_email'] += any(p.get('email') for p in c['people'])
        out['with_phone'] += bool(c['phones'])
    size = cache.path.stat().st_size
    return {**out, 'statuses': statuses, 'bytes': size, 'bytes_per_million': round(size / out['sites'] * 1_000_000) if out['sites'] else None}


def main(argv=None):
    parser = argparse.ArgumentParser(description="dazl contact crawler: the contacts a page cache of companies' websites publishes")
    sub = parser.add_subparsers(dest='command', required=True)
    contacts = sub.add_parser('contacts', help='each address at a company\'s own domain, one JSON line each, for web/scripts/email-quality.mts')
    contacts.add_argument('--cache', required=True)
    contacts.add_argument('--out', required=True)
    shown = sub.add_parser('report', help='the counts of a page cache')
    shown.add_argument('--cache', required=True)
    args = parser.parse_args(argv)
    if not Path(args.cache).is_file():
        parser.error(f'no page cache at {args.cache}')
    cache = company_pages.Cache(args.cache)
    if args.command == 'report':
        print(json.dumps(report(cache), indent=1))
        return
    # The file holds people's names and addresses: readable by this account only.
    with os.fdopen(os.open(args.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w', encoding='utf-8') as out:
        os.fchmod(out.fileno(), 0o600)  # a file that was already there keeps its mode otherwise
        for line in published(cache):
            out.write(json.dumps(line, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()

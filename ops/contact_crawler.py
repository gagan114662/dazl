"""dazl's contact crawler (#2550 design step 2): read each company's own website once, ahead of any search, and keep the contacts it
publishes - email addresses, phone numbers, and named people with a leading role - each with the page it came from and the time it
was read.

No model, no key, no paid call. It runs on the search host beside the company base (ops/company_base.py), whose copy of Overture
Maps places gives the websites. Its rules are those of the search's own contact crawl (web/lib/connectors/sitecrawl.ts), so the two
can be compared: https only; robots.txt obeyed (one that cannot be read, or answers with a server error, means the site is not read;
a missing one means no rule); one request every 2 s to a site, longer when its robots.txt asks; at most 5 pages a site; public
internet addresses only. Nothing is guessed or built from a pattern: an address is kept only as the page shows it to a visitor (a
Cloudflare-protected or bracketed address is shown to every visitor, so it is read too).

A store is one SQLite file on the search host; it holds people's names and addresses, so it never leaves that host. A site's row is
written whole once the site is read, so a stopped crawl goes on where it stopped and reads no site twice. A crawl does not start, and
stops, when the disk is under the room the company base's own refresh needs.

  python contact_crawler.py proof --countries US,GB,CA,DE,AE --per-country 2000 --db PATH   the first proof (#2550)
  python contact_crawler.py report --db PATH                                                its counts as JSON
"""
import argparse
import asyncio
import ipaddress
import json
import random
import re
import shutil
import socket
import sqlite3
import sys
import time
import unicodedata
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit

import company_base
from company_base import domain

UA = 'dazl-contact-check/1.0 (+https://dazl.ai/bot)'
TOKENS = ('dazl-contact-check', 'dazl')  # the robots.txt groups obeyed, as the search's own crawl does
GAP = 2.0                # seconds between two requests to one site
MAX_PAGES = 5            # the home page and up to four of its own contact, legal, team and about pages
MAX_BYTES = 1_000_000    # read of one page; a longer page is read up to here
MAX_ROBOTS = 500_000     # RFC 9309 asks a crawler to read at least 500 KiB of a robots.txt
MAX_DELAY = 60           # a robots.txt asking for more seconds than this between requests is taken as asking not to be read
REDIRECTS = 5
CONCURRENCY = 64
FREE_FLOOR = company_base.COPY_FREE_BYTES  # the crawl never takes the room the company base needs to copy its next release
TEXT_TYPES = ('', 'text/html', 'application/xhtml+xml', 'text/plain')


class FetchError(Exception):
    """A page could not be asked for or answered: kind is one fixed word, stored as the site's status."""

    def __init__(self, kind):
        super().__init__(kind)
        self.kind = kind


class DiskLow(RuntimeError):
    pass


class Stop(Exception):
    def __init__(self, status):
        super().__init__(status)
        self.status = status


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
            if value:
                self.protected.append(value)
        if tag == 'script' and (attrs.get('type') or '').strip().lower() == 'application/ld+json':
            self.script = []
        if tag in HIDDEN:
            self.hidden += 1
        elif tag in BLOCKS:
            self.newline()
        else:
            self.gap()
        if tag == 'a':
            href = (attrs.get('href') or '').strip()
            if href.lower().startswith('mailto:'):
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
        reader.feed(html[:MAX_BYTES])
        reader.close()
    except (AssertionError, ValueError):  # html.parser gives up on a few broken declarations; what it read so far is kept
        reader.newline()
    return reader


# ---- email addresses ---------------------------------------------------------------------------------------------------------

ADDRESS = re.compile(r'[a-z0-9][a-z0-9._%+-]{0,63}@(?:[a-z0-9](?:[a-z0-9-]{0,62})?\.){1,8}[a-z]{2,24}', re.I)
FILE = re.compile(r'\.(?:png|jpe?g|gif|webp|svg|css|js)$', re.I)
AT = r'\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\{\s*at\s*\})\s*'
DOT = r'\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\{\s*dot\s*\})\s*'
BRACKETED = re.compile(rf'(?<![\w.%+-])([a-z0-9][a-z0-9._%+-]{{0,63}}){AT}([a-z0-9][a-z0-9-]{{0,62}}(?:(?:\.|{DOT})[a-z0-9-]{{1,63}}){{1,8}})(?![\w-])', re.I)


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
        found += [address(m.group(0)) for m in ADDRESS.finditer(line)]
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
    label = letters(domain(site).split('.')[0]) if site else ''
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

    site_name = letters(domain(site).split('.')[0])

    def add(name, role, email=None):
        name = person_name(name)
        # A card or credit for the company itself ("A B Dental Care" on abdentalcare.com). Two words are kept: a one-person firm's
        # site is often its owner's name.
        if name and not (len(name.split()) >= 3 and letters(name) == site_name):
            found.append({'name': name, 'role': role, 'email': email})

    for block in reader.ld:
        try:
            data = json.loads(block, strict=False)
        except ValueError:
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
        foreign = foreign or any(domain((m.group(1) or m.group(2)).lower().removeprefix('www.')) != domain(site) for m in FOREIGN.finditer(line))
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
        except ValueError:
            continue
        for item in walk(data):
            numbers += [phone(t) for t in listed(item.get('telephone')) if isinstance(t, (str, int))]
            found += [address(str(e).removeprefix('mailto:')) for e in listed(item.get('email')) if isinstance(e, str)]
    for line in reader.lines:
        numbers += [phone(m.group(1)) for m in LABELLED.finditer(line)]
    found = list(dict.fromkeys(a for a in found if a))
    domains = {domain(h) for h in (site, *also)}
    own = [a for a in found if domain(a.split('@')[1]) in domains]
    phones = []
    for n in numbers:
        if n and not any(same_number(n['dial'], p['dial']) for p in phones):
            phones.append({**n, 'page': url})
    return {'emails': [{'address': a, 'own': a in own, 'page': url} for a in found], 'phones': phones,
            'people': [{**p, 'page': url} for p in people(reader, site, own)] if named else []}


def same_number(a, b):
    """One line written two ways: 01803 555225, +44 1803 555225 and +44 (0)1803 555225 end in the same national number."""
    a, b = a.lstrip('+').lstrip('0'), b.lstrip('+').lstrip('0')
    short, long = sorted((a, b), key=len)
    return len(short) >= 7 and long.endswith(short)


def merge(into, more):
    for kind, same in (('emails', lambda a, b: a['address'] == b['address']), ('phones', lambda a, b: same_number(a['dial'], b['dial'])),
                       ('people', lambda a, b: folded(HONORIFIC.sub('', a['name'])) == folded(HONORIFIC.sub('', b['name'])))):
        for c in more[kind]:
            if not any(same(c, have) for have in into[kind]):
                into[kind].append(c)
    return into


# ---- which pages ------------------------------------------------------------------------------------------------------------

KINDS = [re.compile(p, re.I) for p in (
    r'(?<![a-z])(?:impressum|imprint|legal notice|mentions l[eé]gales|aviso legal|note legali|colofon)',
    r'(?<![a-z])(?:contact|kontakt|contacto|contato|contatti|get in touch)|تواصل|اتصل',
    r'(?<![a-z])(?:team|people|staff|leadership|management|equipe|équipe|equipo|ansprechpartner|mitarbeiter|who we are)|فريق',
    r'(?<![a-z])(?:about|[uü]ber uns|ueber uns|qui sommes nous|chi siamo|quienes somos|quem somos|sobre|over ons)|من نحن')]
PAGE_EXT = {'html', 'htm', 'php', 'asp', 'aspx', 'jsp'}


def choose_pages(html, url, reader=None):
    """The site's own legal notice, contact, team and about pages linked from this page, one of each kind, in that order."""
    reader = reader or parse(html)
    here = urlsplit(url)
    site = (here.hostname or '').removeprefix('www.')
    best = {}
    for href, text in reader.links:
        if not href or re.match(r'(?i)(?:mailto|tel|javascript|data):', href):
            continue
        try:
            link = urlsplit(urljoin(url, href))
            host = (link.hostname or '').removeprefix('www.')
        except ValueError:
            continue
        segments = [s for s in link.path.split('/') if s]
        last = segments[-1] if segments else ''
        if link.scheme not in ('http', 'https') or host != site or link.query or len(segments) > 3 \
                or ('.' in last and last.rsplit('.', 1)[1].lower() not in PAGE_EXT):
            continue
        target = f'https://{here.netloc}{link.path or "/"}'
        if target.rstrip('/') == f'https://{here.netloc}{here.path}'.rstrip('/'):
            continue
        words = re.sub(r'[-_/.]+', ' ', unquote(link.path) + ' ' + text).lower()
        for kind, pattern in enumerate(KINDS):
            if kind not in best and pattern.search(words) and target not in best.values():
                best[kind] = target
                break
    return [best[k] for k in sorted(best)][:MAX_PAGES - 1]


# ---- robots.txt (RFC 9309) ----------------------------------------------------------------------------------------------------

class Robots:
    """The rules of the groups for our tokens, else of "*". The longest matching rule wins and allow wins a tie (RFC 9309, 2.2.2)."""

    def __init__(self, text):
        groups, group, rules_started = [], None, True
        for raw in str(text)[:MAX_ROBOTS].splitlines():
            key, colon, value = raw.split('#', 1)[0].partition(':')
            key, value = key.strip().lower(), value.strip()
            if not colon:
                continue
            if key == 'user-agent':
                if rules_started:
                    group = {'agents': set(), 'rules': [], 'delay': None}
                    groups.append(group)
                    rules_started = False
                group['agents'].add(value.split('/')[0].strip().lower())
            elif group is not None and key in ('allow', 'disallow', 'crawl-delay'):
                rules_started = True
                if key == 'crawl-delay':
                    try:
                        group['delay'] = max(group['delay'] or 0, float(value))
                    except ValueError:
                        pass
                elif value:
                    group['rules'].append((key == 'allow', len(value), pattern(value)))
        mine = [g for g in groups if g['agents'] & set(TOKENS)] or [g for g in groups if '*' in g['agents']]
        self.rules = [r for g in mine for r in g['rules']]
        self.delay = max((g['delay'] for g in mine if g['delay'] is not None), default=0)

    def allows(self, path):
        best = None
        for allow, length, rule in self.rules:
            if rule.match(path) and (best is None or length > best[1] or (length == best[1] and allow)):
                best = (allow, length)
        return best is None or best[0]


def pattern(value):
    anchored = value.endswith('$')
    body = ''.join('.*' if c == '*' else re.escape(c) for c in (value[:-1] if anchored else value))
    return re.compile(body + ('$' if anchored else ''))


def path_of(url):
    parts = urlsplit(url)
    return (parts.path or '/') + ('?' + parts.query if parts.query else '')


# ---- one site ---------------------------------------------------------------------------------------------------------------

def same_owner(listed, landed):
    """Whether a home page that moved stayed with its company: the same name under another ending (example.co.uk to example.com).
    Anything else (a domain market, a parked page, a web agency, a new owner) says nothing about the company listed."""
    return domain(listed).split('.')[0] == domain(landed).split('.')[0]


def html_page(page):
    return page is not None and 200 <= page.status < 300 and page.type in TEXT_TYPES[:3]


async def read_site(host, website, fetch, sleep=asyncio.sleep):
    """Read one company's website: robots.txt, the home page, then up to four of its own contact pages, one request every GAP seconds.
    host: the listed website's host without www (the store's key). Returns its status, pages read, where the home page landed when it
    is another website, and the contacts (None when nothing was read)."""
    listed_url = urlsplit(website if '://' in website else 'https://' + website)
    name = (listed_url.hostname or host).lower().rstrip('.')
    state = {'asked': False, 'gap': GAP, 'pages': 0}

    async def ask(url):
        if state['asked']:
            await sleep(state['gap'])
        state['asked'] = True
        return await fetch(url)

    async def robots_of(netloc):
        url = f'https://{netloc}/robots.txt'
        for _ in range(REDIRECTS + 1):
            try:
                page = await ask(url)
            except FetchError as error:
                raise Stop(error.kind) from None
            if page.status in (301, 302, 303, 307, 308) and page.location:
                url = urljoin(url, page.location)
                if urlsplit(url).scheme != 'https':
                    raise Stop('robots_error')
                continue
            # A robots.txt sent as another type has an unread body: it is not taken for one without rules.
            if page.status >= 500 or page.status < 200 or 300 <= page.status < 400 or (page.status < 400 and page.type not in TEXT_TYPES):
                raise Stop('robots_error')
            robots = Robots('' if page.status >= 400 else page.body)
            if robots.delay > MAX_DELAY:
                raise Stop('robots_delay')
            state['gap'] = max(state['gap'], robots.delay)
            return robots
        raise Stop('robots_error')

    final_host = None
    try:
        url, netloc = f'https://{name}/', name
        robots = await robots_of(netloc)
        for _ in range(REDIRECTS + 1):
            target = urlsplit(url)
            landed = (target.hostname or '').removeprefix('www.')
            if landed != host.removeprefix('www.'):
                final_host = landed
                if not same_owner(host, landed):  # a domain market, a parked page, a new owner: nothing there is the company's
                    raise Stop('moved')
            if target.scheme != 'https':
                raise Stop('not_https')
            if target.netloc != netloc:
                netloc = target.netloc
                robots = await robots_of(netloc)
            if not robots.allows(path_of(url)):
                raise Stop('robots_disallow')
            try:
                home = await ask(url)
            except FetchError as error:
                raise Stop(error.kind) from None
            if home.status in (301, 302, 303, 307, 308) and home.location:
                url = urljoin(url, home.location)
                continue
            break
        else:
            raise Stop('redirects')
        if not html_page(home):
            raise Stop('not_html' if 200 <= home.status < 300 else 'http_error')
        also = (final_host,) if final_host else ()
        reader = parse(home.body)
        contacts = read_page(home.body, url, host, also)
        state['pages'] = 1
        for link in choose_pages(home.body, url, reader):
            page, at = None, link
            for _ in range(REDIRECTS + 1):
                if urlsplit(at).scheme != 'https' or urlsplit(at).netloc != netloc or not robots.allows(path_of(at)):
                    page = None
                    break
                try:
                    page = await ask(at)
                except FetchError:
                    page = None
                    break
                if page.status in (301, 302, 303, 307, 308) and page.location:
                    at = urljoin(at, page.location)
                    continue
                break
            if html_page(page):
                merge(contacts, read_page(page.body, at, host, also))
                state['pages'] += 1
    except Stop as stop:
        return {'status': stop.status, 'pages': state['pages'], 'final_host': final_host, 'contacts': None}
    return {'status': 'read', 'pages': state['pages'], 'final_host': final_host, 'contacts': contacts}


def site_contacts(host, pages):
    """What a company's own pages publish, for its row in a search's list: the addresses on its own domain and its phones, each with
    the page that shows it, and the day its newest page was read. pages: the page cache's raw HTML for the company ({url, html,
    read_at}). None when none of its pages is cached."""
    if not pages:
        return None
    found = {'emails': [], 'phones': [], 'people': []}
    for page in pages:
        landed = (urlsplit(page['url']).hostname or '').removeprefix('www.')
        if landed == host or same_owner(host, landed):  # a page on another owner's site says nothing about this company
            merge(found, read_page(page['html'], page['url'], host, also=(landed,), named=False))
    return {'emails': [{'address': e['address'], 'page': e['page']} for e in found['emails'] if e['own']],
            'phones': [{'number': n['number'], 'page': n['page']} for n in found['phones']],
            'read': time.strftime('%Y-%m-%d', time.gmtime(max(int(page['read_at']) for page in pages)))}


# ---- the internet, public addresses only --------------------------------------------------------------------------------------

class NotPublic(OSError):
    pass


class Page:
    def __init__(self, status, body, type, location):
        self.status, self.body, self.type, self.location = status, body, type, location


class Web:
    """Pages from the internet. Every connection goes to a public address: this host runs private services on its own addresses."""

    def __init__(self, concurrency=CONCURRENCY):
        self.concurrency = concurrency

    async def __aenter__(self):
        import aiohttp
        from aiohttp.abc import AbstractResolver

        class PublicResolver(AbstractResolver):
            def __init__(self):
                self.inner = aiohttp.ThreadedResolver()

            async def resolve(self, host, port=0, family=socket.AF_INET):
                found = [a for a in await self.inner.resolve(host, port, family) if ipaddress.ip_address(a['host']).is_global]
                if not found:
                    raise NotPublic(f'{host} has no public address')
                return found

            async def close(self):
                await self.inner.close()

        self.aiohttp = aiohttp
        self.session = aiohttp.ClientSession(
            connector=aiohttp.TCPConnector(resolver=PublicResolver(), limit=self.concurrency * 2, ttl_dns_cache=300),
            timeout=aiohttp.ClientTimeout(total=30, connect=10, sock_read=15),
            headers={'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.8'})
        return self

    async def __aexit__(self, *exc):
        await self.session.close()

    async def fetch(self, url):
        aiohttp = self.aiohttp
        parts = urlsplit(url)
        if parts.scheme != 'https':
            raise FetchError('not_https')
        try:
            literal = ipaddress.ip_address(parts.hostname or '')
        except ValueError:
            literal = None
        if literal is not None and not literal.is_global:  # aiohttp connects to a literal address without asking the resolver
            raise FetchError('not_public')
        try:
            async with self.session.get(url, allow_redirects=False) as answer:
                type = answer.headers.get('content-type', '').split(';')[0].strip().lower()
                body = b''
                if 200 <= answer.status < 300 and type in TEXT_TYPES:
                    chunks, size = [], 0
                    async for chunk in answer.content.iter_chunked(65536):
                        chunks.append(chunk)
                        size += len(chunk)
                        if size >= MAX_BYTES:
                            break
                    body = b''.join(chunks)[:MAX_BYTES]
                try:
                    text = body.decode(answer.charset or 'utf-8', errors='replace')
                except LookupError:
                    text = body.decode('utf-8', errors='replace')
                location = answer.headers.get('location')
                return Page(answer.status, text, type, urljoin(url, location) if location else None)
        except aiohttp.ClientConnectorError as error:
            if isinstance(getattr(error, 'os_error', None), NotPublic):
                raise FetchError('not_public') from None
            if isinstance(error, (aiohttp.ClientConnectorCertificateError, aiohttp.ClientConnectorSSLError)):
                raise FetchError('tls_error') from None
            raise FetchError('unreachable') from None
        except (aiohttp.ClientSSLError, aiohttp.ServerFingerprintMismatch):
            raise FetchError('tls_error') from None
        except (asyncio.TimeoutError, aiohttp.ServerTimeoutError):
            raise FetchError('timeout') from None
        except (aiohttp.ClientError, UnicodeError, ValueError):
            raise FetchError('unreachable') from None


# ---- the store ----------------------------------------------------------------------------------------------------------------

SCHEMA = """
create table if not exists sites (host text primary key, status text not null, checked_at integer not null, final_host text,
  pages integer not null, contacts text) without rowid;
create table if not exists sample (host text primary key, website text not null, country text not null, listed_email integer not null) without rowid;
create table if not exists runs (started integer not null, ended integer not null, sites integer not null, concurrency integer not null);
"""


class Store:
    """sites: one row a website, its contacts as JSON {"emails": [{address, own, page}], "phones": [{number, dial, page}],
    "people": [{name, role, email, page}]}, all read at checked_at (Unix seconds). sample: the companies a proof reads."""

    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.path)
        self.db.executescript(SCHEMA)

    def done(self):
        return {host for (host,) in self.db.execute('select host from sites')}

    def save(self, host, result, checked_at):
        contacts = None if result['contacts'] is None else json.dumps(result['contacts'], ensure_ascii=False, separators=(',', ':'))
        with self.db:
            self.db.execute('insert or replace into sites values (?, ?, ?, ?, ?, ?)',
                            (host, result['status'], checked_at, result['final_host'], result['pages'], contacts))

    def sample(self, rows):
        with self.db:
            self.db.executemany('insert or ignore into sample values (?, ?, ?, ?)', [(h, w, c, int(bool(e))) for h, w, c, e in rows])

    def sampled(self):
        return self.db.execute('select host, website, country, listed_email from sample order by host').fetchall()

    def run(self, started, ended, sites, concurrency):
        with self.db:
            self.db.execute('insert into runs values (?, ?, ?, ?)', (started, ended, sites, concurrency))


async def crawl(sites, store, fetch, concurrency=CONCURRENCY, sleep=asyncio.sleep, floor=FREE_FLOOR, log=None):
    """Read every (host, website) not yet in the store, `concurrency` sites at a time and one site of a domain at a time."""
    def disk_low():
        free = shutil.disk_usage(store.path.parent).free
        return DiskLow(f'{free} bytes free, under the {floor} the company base needs') if free < floor else None

    if error := disk_low():
        raise error
    done, todo, busy = store.done(), iter(sites), {}
    counts, state = {'read': 0, 'skipped': 0}, {'crawled': 0, 'low': None}
    started = int(time.time())

    async def worker():
        for host, website in todo:  # one iterator shared by every worker: each takes the next site
            if state['low']:
                return
            if host in done:
                counts['skipped'] += 1
                continue
            done.add(host)
            key = domain(host)
            entry = busy.setdefault(key, [asyncio.Lock(), 0])
            entry[1] += 1
            try:
                async with entry[0]:
                    try:
                        result = await read_site(host, website, fetch, sleep)
                    except Exception as error:  # a page that breaks the reader is one failed site, written so it is not retried forever
                        print(f'contact_crawler_failed kind={type(error).__name__}', file=sys.stderr, flush=True)
                        result = {'status': 'failed', 'pages': 0, 'final_host': None, 'contacts': None}
            finally:
                entry[1] -= 1
                if not entry[1]:
                    del busy[key]
            store.save(host, result, int(time.time()))
            counts[result['status']] = counts.get(result['status'], 0) + 1
            state['crawled'] += 1
            if state['crawled'] % 100 == 0:
                state['low'] = disk_low()
                if log:
                    log(state['crawled'], counts)

    await asyncio.gather(*(worker() for _ in range(concurrency)))
    store.run(started, int(time.time()), state['crawled'], concurrency)
    if state['low']:
        raise state['low']
    return counts


# ---- the proof ----------------------------------------------------------------------------------------------------------------

def report(store):
    """Counts only, never a name or an address: what share of the sampled companies the crawl reached and with what."""
    rows = store.db.execute('select s.country, s.listed_email, c.status, c.contacts from sample s left join sites c using (host)').fetchall()
    if not rows:
        rows = [(None, 0, status, contacts) for status, contacts in store.db.execute('select status, contacts from sites')]

    def counts(part):
        out = {'companies': len(part), 'crawled': 0, 'read': 0, 'with_own_email': 0, 'with_any_email': 0, 'with_person': 0,
               'with_person_email': 0, 'with_phone': 0, 'with_listed_email': 0}
        for _, listed_email, status, contacts in part:
            out['with_listed_email'] += bool(listed_email)
            if status is None:
                continue
            out['crawled'] += 1
            c = json.loads(contacts) if contacts else None
            if status == 'read':
                out['read'] += 1
            if c:
                out['with_own_email'] += any(e['own'] for e in c['emails'])
                out['with_any_email'] += bool(c['emails'])
                out['with_person'] += bool(c['people'])
                out['with_person_email'] += any(p.get('email') for p in c['people'])
                out['with_phone'] += bool(c['phones'])
        return out

    got = counts(rows)
    statuses = {}
    for _, _, status, _ in rows:
        if status:
            statuses[status] = statuses.get(status, 0) + 1
    runs = store.db.execute('select coalesce(sum(sites), 0), coalesce(sum(ended - started), 0), coalesce(max(concurrency), 0) from runs').fetchone()
    size = store.path.stat().st_size
    countries = sorted({r[0] for r in rows if r[0]})
    return {**got, 'statuses': statuses, 'hours': round(runs[1] / 3600, 2), 'concurrency': runs[2],
            'companies_per_hour': round(runs[0] / (runs[1] / 3600), 1) if runs[1] else None,
            'bytes': size, 'bytes_per_million': round(size / got['crawled'] * 1_000_000) if got['crawled'] else None,
            'countries': {c: counts([r for r in rows if r[0] == c]) for c in countries}}


def sample_base(countries, per_country, seed, folder=None):
    """Companies with a website of their own, at random in each country: (host, website, country, has a listed email).
    A host listed under more than three names (a platform such as a social network) or in more than one country is left out."""
    import duckdb
    folder = Path(folder or company_base.home())
    release = json.loads((folder / 'categories.json').read_text())['release']
    c = duckdb.connect()
    temp = folder / 'tmp-crawler'
    c.execute(f"set memory_limit='1500MB'; set threads=4; set temp_directory='{temp}'")
    try:
        rows = c.execute(f"""
            with listed as (
              select country, name, website, email,
                regexp_replace(regexp_extract(lower(trim(website)), '^(?:[a-z][a-z0-9+.-]*://)?([^/:?#\\s]+)', 1), '^www\\.', '') as host
              from read_parquet('{folder}/places-{release}/*.parquet') where website is not null and country in (select unnest($countries))),
            hosts as (
              select host, min(country) as country, count(distinct country) as countries, count(distinct lower(name)) as names,
                bool_or(email is not null) as listed_email, min(website) as website
              from listed where host like '%.%' group by host)
            select host, website, country, listed_email from (
              select *, row_number() over (partition by country order by hash(host || $seed)) as n from hosts where names <= 3 and countries = 1)
            where n <= $take""", {'countries': list(countries), 'seed': str(seed), 'take': int(per_country * 1.1) + 10}).fetchall()
    finally:
        c.close()
        shutil.rmtree(temp, ignore_errors=True)
    out = {country: [] for country in countries}
    for host, website, country, listed_email in rows:
        url, site = company_base.site_of(website)
        if url and site == host and len(out[country]) < per_country:
            out[country].append((host, url, country, listed_email))
    return [r for country in countries for r in out[country]]


def main(argv=None):
    parser = argparse.ArgumentParser(description='dazl contact crawler')
    sub = parser.add_subparsers(dest='command', required=True)
    proof = sub.add_parser('proof', help='crawl a random sample of companies in each country and report')
    proof.add_argument('--countries', required=True)
    proof.add_argument('--per-country', type=int, required=True)
    proof.add_argument('--db', required=True)
    proof.add_argument('--seed', default='2550')
    proof.add_argument('--concurrency', type=int, default=CONCURRENCY)
    shown = sub.add_parser('report', help='the counts of a store')
    shown.add_argument('--db', required=True)
    args = parser.parse_args(argv)
    store = Store(args.db)
    if args.command == 'proof':
        if not store.sampled():
            store.sample(sample_base([c.strip().upper() for c in args.countries.split(',')], args.per_country, args.seed))
        sites = [(host, website) for host, website, _, _ in store.sampled()]
        random.Random(args.seed).shuffle(sites)  # countries mixed, so the rate measured is the mix's

        def log(n, counts):
            print(f'contact_crawler sites={n} ' + ' '.join(f'{k}={v}' for k, v in sorted(counts.items())), file=sys.stderr, flush=True)

        async def go():
            async with Web(args.concurrency) as web:
                return await crawl(sites, store, web.fetch, args.concurrency, log=log)
        asyncio.run(go())
    print(json.dumps(report(store), indent=1))


if __name__ == '__main__':
    main()

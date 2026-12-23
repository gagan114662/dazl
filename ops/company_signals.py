"""dazl's bulk dated signals (#2550 step 4): public, dated reasons to reach out, read in bulk ahead of any search and joined to the
company base (ops/company_base.py) on the search host. No key, no model, no paid call.

What a signal is: one event a public source records about one company, with the date that source itself states for it and the
public page that shows it, never a crawl or read time. A date the source does not clearly state is left out, never guessed.

What a join is: a signal is given to a company of the base only when both name the same company (legal form and punctuation aside)
AND agree on a second published fact: the same phone number, or the same town with no other company of that name in it. A name
alone never joins, because many companies share a name, and a signal on the wrong company is a false date for it.

The first source is SEC's quarterly Form D data sets (US, free, no key): a company files a Form D within 15 days of the first sale
of an exempt offering, so it is a dated record of money raised ('funding'), of an offering with nothing sold yet ('offering'), or of
shares issued for an acquisition. Investment funds and amendments are left out: a fund is not a buyer, and an amendment re-files an
older offering. The filings made since the newest data set are read day by day from EDGAR's daily index.

  python company_signals.py ingest [quarters]   read the newest Form D data sets not read yet (default 4: about a year), then each
                                                finished day since
  python company_signals.py join                match every signal to the base's current copy
  python company_signals.py report              counts only, no names
"""
import csv
import io
import json
import os
import re
import sqlite3
import sys
import time
import zipfile
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from company_base import folded, home, names_site, site_of

SOURCE = 'sec-form-d'
LISTING = 'https://www.sec.gov/data-research/sec-markets-data/form-d-data-sets'
# SEC asks automated clients to say who they are; this is the name the app's own EDGAR readers already send (web/lib/signals).
USER_AGENT = os.environ.get('SEC_USER_AGENT') or 'dazl/1.0 (contact: support@dazl.ai)'
FIRST_FILING = date(2009, 1, 1)  # Form D has been filed electronically since 2009: an earlier date is a broken field
FUND = 'Pooled Investment Fund'
# Trailing words that only say a company's legal form. "l l c" is how folded() reads "L.L.C.".
LEGAL = re.compile(r'(?: (?:inc|incorporated|llc|l l c|ltd|limited|corp|corporation|co|company|lp|l p|llp|l l p|lllp|pllc|plc|pc|p c|pa|p a))+$')


# ---- one source: SEC Form D --------------------------------------------------------------------------------------------------

def quarters_listed(html):
    """(quarter, address) of every data set on SEC's page, newest first. SEC moved newer files to another folder, so the page decides."""
    found = {m.group(2): 'https://www.sec.gov' + m.group(1) for m in re.finditer(r'href="(/files/[\w/-]*form-d-data-sets/((?:19|20)\d\dq[1-4])_d\.zip)"', html)}
    return sorted(found.items(), reverse=True)


def sec_day(text):
    """A filing date as SEC writes it (30-SEP-2026), or None when it is not a real day."""
    try:
        return datetime.strptime(text.strip(), '%d-%b-%Y').date()
    except (ValueError, AttributeError):
        return None


def iso_day(text):
    try:
        return date.fromisoformat(text.strip()) if re.fullmatch(r'\d{4}-\d\d-\d\d', text.strip()) else None
    except (ValueError, AttributeError):
        return None


def dollars(text):
    text = (text or '').strip()
    return int(text) if re.fullmatch(r'\d{1,15}', text) else None  # "Indefinite" is a real answer on the form: no amount


def us_phone(text):
    """The ten digits of a US number, or '' when there are none or they cannot be one (an area code or exchange starting with 0 or 1,
    or a stand-in such as 5555555555). An extension is dropped."""
    head = re.split(r'(?i)\s*(?:ext|x|#)\.?\s*\d+\s*$', str(text or ''))[0]
    digits = re.sub(r'\D', '', head)
    if len(digits) == 11 and digits[0] == '1':
        digits = digits[1:]
    return digits if re.fullmatch(r'[2-9]\d\d[2-9]\d{6}', digits) and len(set(digits)) > 2 else ''


# The columns read. A data set without one of them is refused whole: SEC renaming a column must stop the read, not store a quarter of nothing.
COLUMNS = {'FORMDSUBMISSION': {'ACCESSIONNUMBER', 'FILING_DATE', 'SUBMISSIONTYPE', 'TESTORLIVE'},
           'ISSUERS': {'ACCESSIONNUMBER', 'IS_PRIMARYISSUER_FLAG', 'CIK', 'ENTITYNAME', 'CITY', 'STATEORCOUNTRY', 'ISSUERPHONENUMBER'},
           'OFFERING': {'ACCESSIONNUMBER', 'INDUSTRYGROUPTYPE', 'SALE_DATE', 'YETTOOCCUR', 'ISBUSINESSCOMBINATIONTRANS', 'TOTALOFFERINGAMOUNT', 'TOTALAMOUNTSOLD'}}


class Unreadable(ValueError):
    """A source answered with something this reader does not know: nothing of it is stored."""


def tables(zip_bytes):
    """Each table of a data set as a list of dicts. SEC puts the files in one folder inside the zip."""
    out = {}
    csv.field_size_limit(10_000_000)
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as z:
        for member in z.namelist():
            name = Path(member).stem.upper()
            if name in ('FORMDSUBMISSION', 'ISSUERS', 'OFFERING'):
                text = z.read(member).decode('utf-8', errors='replace')
                reader = csv.DictReader(io.StringIO(text), delimiter='\t', quoting=csv.QUOTE_NONE)
                if not COLUMNS[name] <= set(reader.fieldnames or ()):
                    raise Unreadable('form_d_columns_missing')
                out[name] = list(reader)
    if set(out) != set(COLUMNS):
        raise Unreadable('form_d_tables_missing')
    return out


def form_d_signals(zip_bytes, today):
    """The signals of one quarter's data set: one per original Form D a company (not a fund) filed, dated by SEC's filing date."""
    t = tables(zip_bytes)
    issuers = {r['ACCESSIONNUMBER']: r for r in t['ISSUERS'] if r.get('IS_PRIMARYISSUER_FLAG') == 'YES'}
    offerings = {r['ACCESSIONNUMBER']: r for r in t['OFFERING']}
    out = []
    for s in t['FORMDSUBMISSION']:
        accession = s.get('ACCESSIONNUMBER', '')
        issuer, offering = issuers.get(accession), offerings.get(accession)
        if issuer and offering and s.get('TESTORLIVE') == 'LIVE' and s.get('SUBMISSIONTYPE') == 'D':
            found = signal_of(accession, sec_day(s.get('FILING_DATE')), issuer, offering, today)
            if found:
                out.append(found)
    return out


def signal_of(accession, filed, issuer, offering, today):
    """One original Form D as a signal, from its issuer and offering under the data sets' column names, or None when it is a fund's
    or its filing date, number, filer or name is missing or not a real one."""
    cik = issuer.get('CIK', '').strip()
    if offering.get('INDUSTRYGROUPTYPE') == FUND or not filed or not FIRST_FILING <= filed <= today or not re.fullmatch(r'\d{10}-\d\d-\d{6}', accession) \
            or not re.fullmatch(r'\d{1,10}', cik):
        return None
    first_sale = iso_day(offering.get('SALE_DATE') or '')
    if offering.get('YETTOOCCUR') == 'true' or not first_sale or not FIRST_FILING <= first_sale <= filed:
        first_sale = None  # Form D is due within 15 days AFTER the first sale: a later one is a typing error, not a date
    code = issuer.get('STATEORCOUNTRY', '').strip()
    us = bool(re.fullmatch('[A-Z]{2}', code))  # EDGAR writes US states as two letters and every other country with a digit
    name = issuer.get('ENTITYNAME', '').strip()[:200]
    if not name:
        return None
    sold = dollars(offering.get('TOTALAMOUNTSOLD'))
    kind = 'acquisition' if offering.get('ISBUSINESSCOMBINATIONTRANS') == 'true' else 'funding' if sold else 'offering'
    return {'source': SOURCE, 'id': accession, 'kind': kind, 'date': filed.isoformat(), 'first_sale': first_sale and first_sale.isoformat(), 'amount_sold': sold,
            'amount_offered': dollars(offering.get('TOTALOFFERINGAMOUNT')), 'industry': offering.get('INDUSTRYGROUPTYPE') or None, 'name': name,
            'city': issuer.get('CITY', '').strip()[:100] or None, 'region': f'US-{code}' if us else None, 'country': 'US' if us else None,
            'phone': us_phone(issuer.get('ISSUERPHONENUMBER')) if us else '',
            'url': f'https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace("-", "")}/{accession}-index.htm'}


def ingest_form_d(store, fetch, today, quarters=4):
    """Read the newest data sets not read yet. A quarter is stored whole or not at all, so a broken-off run goes on where it stopped."""
    done = {}
    listed = quarters_listed(fetch(LISTING).decode('utf-8', errors='replace'))
    if not listed:
        raise Unreadable('form_d_listing_changed')  # SEC's page lists every quarter since 2008: none found is a changed page, not "up to date"
    for quarter, url in listed[:quarters]:
        if not store.has(SOURCE, quarter):
            found = form_d_signals(fetch(url), today)
            if not found:
                raise Unreadable('form_d_quarter_empty')  # thousands of companies file each quarter: none kept means the reader is wrong
            store.put(SOURCE, quarter, found)
            done[quarter] = len(found)
    return done


# ---- the same source, day by day -------------------------------------------------------------------------------------------------
# SEC publishes a quarter's data set weeks after the quarter ends, so the newest filings are read one by one from EDGAR's daily index:
# each day's list of filings, then each original Form D's own document, which holds the same fields as the data set's rows.

DAILY = 'https://www.sec.gov/Archives/edgar/daily-index/{year}/QTR{quarter}/'


def daily_filings(text):
    """(cik, accession, filing day as YYYYMMDD) of every original Form D in one day's form index, once each: a filing made by several
    companies together is listed under each of them."""
    if not re.search(r'(?m)^Form Type +Company Name +CIK\s+Date Filed +File Name\s*\n-{20,}\s*$', text):
        raise Unreadable('form_d_day_index_unreadable')  # an error page or a changed index is not a day without filings
    found = {}
    for m in re.finditer(r'(?m)^D {2,}.+? {2,}(\d{1,10}) +(\d{8}) +edgar/data/\d+/(\d{10}-\d\d-\d{6})\.txt\s*$', text):
        found.setdefault(m.group(3), (m.group(1), m.group(3), m.group(2)))
    return list(found.values())


def form_d_doc(xml_bytes, accession, filed, today):
    """The signal of one filing's own document (primary_doc.xml), dated by the filing day the daily index states for it."""
    import xml.etree.ElementTree as ET
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        raise Unreadable('form_d_document_unreadable') from None
    issuer, offering = root.find('primaryIssuer'), root.find('offeringData')
    if root.tag != 'edgarSubmission' or issuer is None or offering is None:
        raise Unreadable('form_d_document_unreadable')

    def text(at, path):
        return (at.findtext(path) or '').strip()
    if text(root, 'submissionType') != 'D' or text(root, 'testOrLive') != 'LIVE' or text(offering, 'typeOfFiling/newOrAmendment/isAmendment') != 'false':
        return None
    try:
        day = datetime.strptime(filed, '%Y%m%d').date()
    except ValueError:
        return None
    return signal_of(accession, day, {
        'CIK': text(issuer, 'cik'), 'ENTITYNAME': text(issuer, 'entityName'), 'CITY': text(issuer, 'issuerAddress/city'),
        'STATEORCOUNTRY': text(issuer, 'issuerAddress/stateOrCountry'), 'ISSUERPHONENUMBER': text(issuer, 'issuerPhoneNumber')}, {
        'INDUSTRYGROUPTYPE': text(offering, 'industryGroup/industryGroupType'), 'SALE_DATE': text(offering, 'typeOfFiling/dateOfFirstSale/value'),
        'YETTOOCCUR': text(offering, 'typeOfFiling/dateOfFirstSale/yetToOccur'),
        'ISBUSINESSCOMBINATIONTRANS': text(offering, 'businessCombinationTransaction/isBusinessCombinationTransaction'),
        'TOTALOFFERINGAMOUNT': text(offering, 'offeringSalesAmounts/totalOfferingAmount'), 'TOTALAMOUNTSOLD': text(offering, 'offeringSalesAmounts/totalAmountSold')}, today)


def after_quarter(year, quarter):
    """The first day of the quarter after this one."""
    return date(year + quarter // 4, quarter % 4 * 3 + 1, 1)


def ingest_daily(store, fetch, today):
    """Read every finished day after the newest data set read, each day stored whole or not at all. today is the date in New York:
    EDGAR's days are Eastern days, and a day's index is read only once that day is over. Returns {day: signals kept}, None for a day
    left unread to be tried again."""
    import urllib.error
    quarters = [p for p in store.parts(SOURCE) if re.fullmatch(r'\d{4}q[1-4]', p)]
    if not quarters:
        raise Unreadable('form_d_no_data_set')  # the days are read only after a data set: nothing tells where to start otherwise
    start = after_quarter(int(max(quarters)[:4]), int(max(quarters)[5]))
    done = {}
    while start < today:
        folder = DAILY.format(year=start.year, quarter=(start.month - 1) // 3 + 1)
        try:
            listed = json.loads(fetch(folder + 'index.json'))['directory']['item']
        except urllib.error.HTTPError as e:
            if e.code in (403, 404) and (today - start).days < 7:
                break  # SEC makes a quarter's folder with its first day's index, so a quarter's first days have none
            raise
        days = sorted(m.group(1) for m in (re.fullmatch(r'form\.(\d{8})\.idx', i.get('name', '')) for i in listed) if m)
        for day in days:
            if not start.strftime('%Y%m%d') <= day < today.strftime('%Y%m%d') or store.has(SOURCE, day):
                continue
            filings, found, read, missing = daily_filings(fetch(folder + f'form.{day}.idx').decode('latin-1')), [], 0, 0
            for cik, accession, filed in filings:
                try:
                    doc = fetch(f'https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace("-", "")}/primary_doc.xml')
                except urllib.error.HTTPError as e:
                    if e.code == 404:
                        missing += 1
                        continue
                    raise
                read += 1
                signal = form_d_doc(doc, accession, filed, today)  # an unreadable answer stops the run before the day is stored
                if signal:
                    found.append(signal)
            # Left unread for the next run: a day where none could be fetched (SEC may have moved every document), and a day missing a
            # filing that SEC may not have put up yet. A week on, a filing still missing is taken as one SEC took down.
            if filings and not read or missing and (today - datetime.strptime(day, '%Y%m%d').date()).days < 7:
                done[day] = None
                continue
            store.put(SOURCE, day, found)
            done[day] = len(found)
        start = after_quarter(start.year, (start.month - 1) // 3 + 1)
    return done


def sec_fetch(url):
    import urllib.request
    time.sleep(0.2)  # SEC allows 10 requests a second; one request at a time with this pause stays well below it
    request = urllib.request.Request(url, headers={'User-Agent': USER_AGENT, 'Accept-Encoding': 'identity'})
    with urllib.request.urlopen(request, timeout=120) as response:
        return response.read()


# ---- joining a signal to a company ---------------------------------------------------------------------------------------------

def core(name):
    """A company's name without its legal form, a leading "the" or punctuation; '' when nothing is left to tell it apart."""
    text = LEGAL.sub('', ' ' + re.sub(r'^the( |$)', '', folded(name))).strip()
    letters = text.replace(' ', '')
    return text if len(letters) >= 3 and not letters.isdigit() else ''


def name_key(name):
    """The first three letters of core(): what the copy is searched by, so only a few rows reach the name comparison."""
    return core(name).replace(' ', '')[:3]


def town(city, region):
    return (folded(city), region) if folded(city) and region else None


def match(signal, rows):
    """The rows of the base this signal is about, and how they were joined: 'phone', 'town', or why none was ('none', 'ambiguous').
    rows: base rows near the signal, each with id, name, phone, city, region and host (its own website, or None)."""
    name = core(signal['name'])
    same = [r for r in rows if name and core(r['name']) == name]
    phone = signal.get('phone') or ''
    by_phone = [r for r in same if phone and us_phone(r['phone']) == phone]
    if by_phone:
        return by_phone, 'phone'  # one name and one phone are one business, however many times it is listed
    here = town(signal.get('city'), signal.get('region'))
    by_town = [r for r in same if here and town(r['city'], r['region']) == here]
    if not by_town:
        return [], 'none'
    # Rows are one company when they share a website of its own. A website that does not carry the name, such as a page on a site of
    # many businesses, says nothing about who the row is, so each such row counts as its own company.
    if len({r['host'] if r['host'] and names_site(r['name'], r['host']) else r['id'] for r in by_town}) > 1:
        return [], 'ambiguous'  # two companies of that name in one town: either may be the filer
    return by_town, 'town'


SQL_KEY = "left(regexp_replace(regexp_replace(lower(strip_accents({0})), '^the[^a-z0-9]+', ''), '[^a-z0-9]', '', 'g'), 3)"
SQL_TOWN = "regexp_replace(lower(strip_accents({0})), '[^a-z0-9]', '', 'g')"


def candidates(c, table, found):
    """The base rows that could be one of these signals' companies: the same country, the same start of the name, and the same phone
    or town. Broader than match() on purpose (punctuation is dropped, not compared); match() then decides."""
    wanted = [(s['country'], name_key(s['name']), s['phone'] or None, folded(s['city']).replace(' ', '') or None, s['region'])
              for s in found if s.get('country') and name_key(s['name'])]
    if not wanted:
        return []
    c.execute('create or replace temp table wanted (country varchar, key varchar, phone varchar, town varchar, region varchar)')
    c.executemany('insert into wanted values (?, ?, ?, ?, ?)', wanted)
    got = c.execute(f"""
        with near as (select id, name, phone, city, region, website, country, {SQL_KEY.format('name')} as key,
                        right(regexp_replace(regexp_replace(coalesce(phone, ''), '(?i)\\s*(?:ext|x|#)\\.?\\s*\\d+\\s*$', ''), '[^0-9]', '', 'g'), 10) as phone10, {SQL_TOWN.format('city')} as town
                      from {table} where country in (select distinct country from wanted))
        select distinct near.id, near.name, near.phone, near.city, near.region, near.website from near join wanted w
          on w.country = near.country and w.key = near.key and ((w.phone is not null and w.phone = near.phone10) or (w.town = near.town and w.region = near.region))
        """).fetchall()
    return [{'id': r[0], 'name': r[1], 'phone': r[2], 'city': r[3], 'region': r[4], 'host': site_of(r[5])[1]} for r in got]


def join(store, folder=None, connect=None):
    """Match every stored signal to the base's current copy and keep the result for that release. Returns counts by outcome."""
    folder = Path(folder or home())
    release = json.loads((folder / 'categories.json').read_text())['release']
    found = store.all_signals()
    if connect is None:
        import duckdb

        def connect():
            c = duckdb.connect()
            c.execute("set memory_limit='1200MB'; set threads=2")
            return c
    c = connect()
    try:
        rows = candidates(c, f"read_parquet('{folder}/places-{release}/*.parquet')", found)
    finally:
        c.close()
    near = {}
    for r in rows:
        near.setdefault(name_key(r['name']), []).append(r)
    pairs, outcome = [], {'phone': 0, 'town': 0, 'ambiguous': 0, 'none': 0, 'no_country': 0}
    for s in found:
        if not s.get('country'):
            outcome['no_country'] += 1
            continue
        joined, how = match(s, near.get(name_key(s['name']), []))
        outcome[how] += 1
        pairs.extend((r['id'], s['source'], s['id'], how) for r in joined)
    store.set_joins(release, pairs)
    return {'release': release, 'signals': len(found), 'companies': len({p[0] for p in pairs}), **outcome}


# ---- the store -----------------------------------------------------------------------------------------------------------------

class Store:
    """Signals and their joins in one SQLite file beside the base's copy. A signal is kept as the source gave it, under its own id."""

    def __init__(self, path=None):
        self.path = Path(path or home() / 'signals.sqlite')
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.path)
        self.db.executescript("""
            create table if not exists signal (source text, id text, kind text, date text, data text, primary key (source, id));
            create table if not exists part (source text, part text, signals integer, read_at integer, primary key (source, part));
            create table if not exists joined (release text, place text, source text, id text, how text, primary key (release, place, source, id));
        """)

    def has(self, source, part):
        return self.db.execute('select 1 from part where source = ? and part = ?', (source, part)).fetchone() is not None

    def put(self, source, part, found):
        with self.db:
            self.db.executemany('insert or replace into signal values (?, ?, ?, ?, ?)',
                                [(s['source'], s['id'], s['kind'], s['date'], json.dumps(s, ensure_ascii=False)) for s in found])
            self.db.execute('insert or replace into part values (?, ?, ?, ?)', (source, part, len(found), int(time.time())))

    def parts(self, source):
        return [r[0] for r in self.db.execute('select part from part where source = ?', (source,))]

    def all_signals(self):
        return [json.loads(r[0]) for r in self.db.execute('select data from signal order by source, id')]

    def set_joins(self, release, pairs):
        with self.db:
            self.db.execute('delete from joined where release = ?', (release,))
            self.db.executemany('insert or ignore into joined values (?, ?, ?, ?, ?)', [(release, *p) for p in pairs])

    def signals_for(self, release, places):
        """{place id: its signals, newest first} for the companies of one release that have any."""
        out, places = {}, list(dict.fromkeys(places))
        for i in range(0, len(places), 500):
            chunk = places[i:i + 500]
            for place, how, data in self.db.execute(
                    f"""select j.place, j.how, s.data from joined j join signal s on s.source = j.source and s.id = j.id
                        where j.release = ? and j.place in ({','.join('?' * len(chunk))}) order by s.date desc, s.id""", (release, *chunk)):
                out.setdefault(place, []).append({**json.loads(data), 'joined_by': how})
        return out

    def report(self, release, today):
        """Counts for the proof: signals by kind and age, and companies joined by how. No names."""
        def count(sql, *args):
            return self.db.execute(sql, args).fetchall()
        ages = {}
        for d, n in count('select date, count(*) from signal group by date'):
            days = (today - date.fromisoformat(d)).days
            band = 'under_90_days' if days < 90 else 'under_180_days' if days < 180 else 'under_365_days' if days < 365 else 'older'
            ages[band] = ages.get(band, 0) + n
        return {'parts': dict(count("select source || ':' || part, signals from part order by 1")), 'kinds': dict(count('select kind, count(*) from signal group by 1')),
                'ages': ages, 'joined_signals': dict(count('select how, count(distinct source || id) from joined where release = ? group by 1', release)),
                'joined_companies': count('select count(distinct place) from joined where release = ?', release)[0][0],
                'disk_bytes': self.path.stat().st_size}


if __name__ == '__main__':
    store, today = Store(), datetime.now(ZoneInfo('America/New_York')).date()
    if sys.argv[1:2] == ['ingest'] and len(sys.argv) <= 3:
        quarters = ingest_form_d(store, sec_fetch, today, int(sys.argv[2]) if len(sys.argv) == 3 else 4)
        print(json.dumps({'quarters': quarters, 'days': ingest_daily(store, sec_fetch, today)}))
    elif sys.argv[1:] == ['join']:
        print(json.dumps(join(store)))
    elif sys.argv[1:] == ['report']:
        release = json.loads((home() / 'categories.json').read_text())['release']
        print(json.dumps(store.report(release, today)))
    else:
        sys.exit('usage: company_signals.py ingest [quarters] | join | report')

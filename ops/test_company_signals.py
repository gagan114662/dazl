"""Bulk dated signals joined to the company base (#2550 step 4).

The filings are four real rows of SEC's 2026 Q3 Form D data set (one fund, one foreign company, one acquisition, one amendment),
with each phone number replaced by a 555-01xx number. The base rows are the two real Overture rows named like the acquirer, with
the same replacement phone.
"""
import io
import tempfile
import unittest
import zipfile
from datetime import date
from pathlib import Path

import company_signals as signals

TODAY = date(2026, 12, 23)

SUBMISSIONS = [
    ['ACCESSIONNUMBER', 'FILE_NUM', 'FILING_DATE', 'SIC_CODE', 'SCHEMAVERSION', 'SUBMISSIONTYPE', 'TESTORLIVE', 'OVER100PERSONSFLAG', 'OVER100ISSUERFLAG'],
    ['0001104659-26-112421', '021-599503               ', '30-SEP-2026', '', 'X0708', 'D', 'LIVE', '', ''],
    ['0002154860-26-000001', '021-598958               ', '28-SEP-2026', '', 'X0708', 'D', 'LIVE', '', ''],
    ['0001193125-26-298515', '021-590017               ', '08-JUL-2026', '3760', 'X0708', 'D', 'LIVE', '', ''],
    ['0001213900-26-105262', '021-553490               ', '30-SEP-2026', '7371', 'X0708', 'D/A', 'LIVE', '', ''],
]
ISSUERS = [
    ['ACCESSIONNUMBER', 'IS_PRIMARYISSUER_FLAG', 'ISSUER_SEQ_KEY', 'CIK', 'ENTITYNAME', 'STREET1', 'STREET2', 'CITY', 'STATEORCOUNTRY',
     'STATEORCOUNTRYDESCRIPTION', 'ZIPCODE', 'ISSUERPHONENUMBER', 'JURISDICTIONOFINC', 'ISSUER_PREVIOUSNAME_1', 'ISSUER_PREVIOUSNAME_2',
     'ISSUER_PREVIOUSNAME_3', 'EDGAR_PREVIOUSNAME_1', 'EDGAR_PREVIOUSNAME_2', 'EDGAR_PREVIOUSNAME_3', 'ENTITYTYPE', 'ENTITYTYPEOTHERDESC',
     'YEAROFINC_TIMESPAN_CHOICE', 'YEAROFINC_VALUE_ENTERED'],
    ['0001104659-26-112421', 'YES', '101', '0002122354', 'Third Point Private Capital Income Fund', '55 HUDSON YARDS', '51ST FLOOR', 'NEW YORK', 'NY',
     'NEW YORK', '10001', '212-555-0110', 'DELAWARE', '', '', '', '', '', '', 'Other', 'Other - Statutory Trust', 'withinFiveYears', '2025'],
    ['0002154860-26-000001', 'YES', '101', '0002154860', 'CSignum Ltd.', 'UNIT 9B PYRAMIDS BUSINESS PARK', 'BATHGATE', 'WEST LOTHIAN', 'X0',
     'UNITED KINGDOM', 'EH48 2XW', '5555555555', 'UNITED KINGDOM', '', '', '', '', '', '', 'Other', 'private company limited by shares', 'overFiveYears', ''],
    ['0001193125-26-298515', 'YES', '101', '0001860160', 'Firefly Aerospace Inc.', '2203 Scottsdale Drive', '', 'Leander', 'TX', 'TEXAS', '78641',
     '512-555-0170', 'DELAWARE', '', '', '', '', '', '', 'Corporation', '', 'overFiveYears', ''],
    ['0001213900-26-105262', 'YES', '101', '0001905438', 'EQUIDEFI LTD.', '1500 E. LAS OLAS BLVD', 'SUITE 200', 'FORT LAUDERDALE', 'FL', 'FLORIDA',
     '33301', '646-555-0143', 'WYOMING', '', '', '', '', '', '', 'Corporation', '', 'overFiveYears', ''],
]
OFFERINGS = [
    ['ACCESSIONNUMBER', 'INDUSTRYGROUPTYPE', 'INVESTMENTFUNDTYPE', 'IS40ACT', 'REVENUERANGE', 'AGGREGATENETASSETVALUERANGE', 'FEDERALEXEMPTIONS_ITEMS_LIST',
     'ISAMENDMENT', 'PREVIOUSACCESSIONNUMBER', 'SALE_DATE', 'YETTOOCCUR', 'MORETHANONEYEAR', 'ISEQUITYTYPE', 'ISDEBTTYPE', 'ISOPTIONTOACQUIRETYPE',
     'ISSECURITYTOBEACQUIREDTYPE', 'ISPOOLEDINVESTMENTFUNDTYPE', 'ISTENANTINCOMMONTYPE', 'ISMINERALPROPERTYTYPE', 'ISOTHERTYPE', 'DESCRIPTIONOFOTHERTYPE',
     'ISBUSINESSCOMBINATIONTRANS', 'BUSCOMBCLARIFICATIONOFRESP', 'MINIMUMINVESTMENTACCEPTED', 'OVER100RECIPIENTFLAG', 'TOTALOFFERINGAMOUNT', 'TOTALAMOUNTSOLD',
     'TOTALREMAINING', 'SALESAMTCLARIFICATIONOFRESP', 'HASNONACCREDITEDINVESTORS', 'NUMBERNONACCREDITEDINVESTORS', 'TOTALNUMBERALREADYINVESTED',
     'SALESCOMM_DOLLARAMOUNT', 'SALESCOMM_ISESTIMATE', 'FINDERSFEE_DOLLARAMOUNT', 'FINDERSFEE_ISESTIMATE', 'FINDERFEECLARIFICATIONOFRESP',
     'GROSSPROCEEDSUSED_DOLLARAMOUNT', 'GROSSPROCEEDSUSED_ISESTIMATE', 'GROSSPROCEEDSUSED_CLAROFRESP', 'AUTHORIZEDREPRESENTATIVE'],
    ['0001104659-26-112421', 'Pooled Investment Fund', 'Other Investment Fund', 'false', '', 'Decline to Disclose', '06b', 'false', '', '', 'true', 'true', '', '',
     '', '', 'true', '', '', '', '', 'false', '', '10000', '', 'Indefinite', '0', 'Indefinite',
     'Item 11: Capital commitments of lesser amounts may be accepted at the sole discretion of the Issuer.', 'false', '', '0', '0', '', '0', '', '', '0', '', '', 'false'],
    ['0002154860-26-000001', 'Other Technology', '', '', 'Decline to Disclose', '', '06b', 'false', '', '2026-08-24', '', 'false', 'true', '', '', '', '', '', '',
     '', '', 'false', '', '0', '', '760500', '760500', '0', '', 'false', '', '17', '0', '', '0', '', '', '0', '', '', 'false'],
    ['0001193125-26-298515', 'Other Technology', '', '', 'Over $100,000,000', '', '06b', 'false', '', '2026-06-23', '', 'false', 'true', '', '', '', '', '', '',
     '', '', 'true', 'The shares were issued by the issuer in connection with the acquisition of all of the outstanding shares of Space-ng Inc.', '0', '',
     '22000000', '22000000', '0', '', 'true', '6', '18', '0', '', '0', '', '', '0', '',
     'The company will not receive any proceeds as a result of any shares of common stock issued in connection with the contemplated transactions.', 'false'],
    ['0001213900-26-105262', 'Other Technology', '', '', '$1 - $1,000,000', '', '06c', 'true', '0001641172-25-021883', '2025-07-15', '', 'false', 'true', '', '',
     '', '', '', '', '', '', 'false', '', '1000', '', '5000000', '2565855', '2434145', '', 'false', '', '53', '10000', '', '0', '', '', '0', '',
     'Excludes reimbursement of expenses and legal services.', 'false'],
]
# Part of SEC's own page listing the data sets: the newest files sit under another folder than the older ones.
LISTING = '''<a href="/files/datastandardsinnovation/data/form-d-data-sets/2026q3_d.zip" download>2026 Q3</a>
<a href="/files/datastandardsinnovation/data/form-d-data-sets/2026q2_d.zip" download>2026 Q2</a>
<a href="/files/structureddata/data/form-d-data-sets/2026q1_d.zip" download>2026 Q1</a>
<a href="/files/structureddata/data/form-d-data-sets/2025q4_d.zip" download>2025 Q4</a>'''
# The two real Overture rows named like the acquirer: its office (same phone, a neighbouring town) and a listing with no phone elsewhere.
OFFICE = {'id': 'd883aa43-7d9e-4e94-bf15-bbb13798a315', 'name': 'Firefly Aerospace', 'phone': '+15125550170', 'city': 'Cedar Park', 'region': 'US-TX',
          'host': 'fireflyspace.com'}
LISTING_ELSEWHERE = {'id': '1ec8cb1f-1955-417d-a6a1-7eb709b31fd5', 'name': 'Firefly Aerospace', 'phone': None, 'city': 'Bertram', 'region': 'US-TX', 'host': None}


def data_set(change=None):
    """The Q3 data set as SEC ships it: one folder in a zip, one tab-separated file per table. change(table, rows) edits a copy."""
    tables = {'FORMDSUBMISSION': [list(r) for r in SUBMISSIONS], 'ISSUERS': [list(r) for r in ISSUERS], 'OFFERING': [list(r) for r in OFFERINGS]}
    if change:
        change(tables)
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w') as z:
        for name, rows in tables.items():
            z.writestr(f'2026Q3_d/{name}.tsv', '\n'.join('\t'.join(r) for r in rows) + '\n')
    return out.getvalue()


def set_cell(table, accession, column, value):
    def change(tables):
        rows = tables[table]
        rows[[r[0] for r in rows].index(accession)][rows[0].index(column)] = value
    return change


ACQUISITION = '0001193125-26-298515'


class FormD(unittest.TestCase):
    def test_a_company_filing_is_a_signal_with_the_date_sec_states_and_funds_and_amendments_are_not(self):
        got = {s['id']: s for s in signals.form_d_signals(data_set(), TODAY)}
        self.assertEqual(sorted(got), ['0001193125-26-298515', '0002154860-26-000001'])
        self.assertEqual(got[ACQUISITION], {
            'source': 'sec-form-d', 'id': ACQUISITION, 'kind': 'acquisition', 'date': '2026-07-08', 'first_sale': '2026-06-23', 'amount_sold': 22000000,
            'amount_offered': 22000000, 'industry': 'Other Technology', 'name': 'Firefly Aerospace Inc.', 'city': 'Leander', 'region': 'US-TX', 'country': 'US',
            'phone': '5125550170', 'url': 'https://www.sec.gov/Archives/edgar/data/1860160/000119312526298515/0001193125-26-298515-index.htm'})
        foreign = got['0002154860-26-000001']
        self.assertEqual((foreign['kind'], foreign['date'], foreign['amount_sold'], foreign['country'], foreign['region'], foreign['phone']),
                         ('funding', '2026-09-28', 760500, None, None, ''))

    def test_a_date_sec_does_not_really_state_is_never_given(self):
        def kept(change):
            return {s['id']: s for s in signals.form_d_signals(data_set(change), TODAY)}.get(ACQUISITION)
        for impossible in ('31-SEP-2026', '08-JUL-2027', '08-JUL-1999', ''):
            self.assertIsNone(kept(set_cell('FORMDSUBMISSION', ACQUISITION, 'FILING_DATE', impossible)), impossible)
        self.assertIsNone(kept(set_cell('OFFERING', ACQUISITION, 'SALE_DATE', '2026-07-09'))['first_sale'])
        self.assertIsNone(kept(set_cell('OFFERING', ACQUISITION, 'SALE_DATE', '23-JUN-2026'))['first_sale'])
        not_yet = kept(lambda t: (set_cell('OFFERING', ACQUISITION, 'SALE_DATE', '')(t), set_cell('OFFERING', ACQUISITION, 'YETTOOCCUR', 'true')(t)))
        self.assertEqual((not_yet['first_sale'], not_yet['date']), (None, '2026-07-08'))
        self.assertIsNone(kept(set_cell('OFFERING', ACQUISITION, 'TOTALOFFERINGAMOUNT', 'Indefinite'))['amount_offered'])

    def test_an_offering_with_nothing_sold_yet_is_not_called_funding(self):
        unsold = set_cell('OFFERING', '0002154860-26-000001', 'TOTALAMOUNTSOLD', '0')
        self.assertEqual({s['id']: s['kind'] for s in signals.form_d_signals(data_set(unsold), TODAY)}['0002154860-26-000001'], 'offering')

    def test_a_source_that_changed_is_refused_and_nothing_of_it_is_kept(self):
        def renamed(tables):
            tables['FORMDSUBMISSION'][0][2] = 'FILINGDATE'

        def only_funds(tables):
            for r in tables['OFFERING'][1:]:
                r[1] = signals.FUND
        with self.assertRaises(signals.Unreadable):
            signals.form_d_signals(data_set(renamed), TODAY)
        with tempfile.TemporaryDirectory() as folder:
            store = signals.Store(Path(folder) / 'signals.sqlite')
            for listing, quarter in ((LISTING, data_set(renamed)), (LISTING, data_set(only_funds)), ('<p>This page has moved.</p>', None)):
                with self.assertRaises(signals.Unreadable):
                    signals.ingest_form_d(store, lambda url: listing.encode() if url == signals.LISTING else quarter, TODAY, quarters=1)
            self.assertFalse(store.has('sec-form-d', '2026q3'))

    def test_the_newest_data_sets_are_found_on_secs_own_page(self):
        self.assertEqual(signals.quarters_listed(LISTING)[:2], [
            ('2026q3', 'https://www.sec.gov/files/datastandardsinnovation/data/form-d-data-sets/2026q3_d.zip'),
            ('2026q2', 'https://www.sec.gov/files/datastandardsinnovation/data/form-d-data-sets/2026q2_d.zip')])
        self.assertEqual([q for q, _ in signals.quarters_listed(LISTING)], ['2026q3', '2026q2', '2026q1', '2025q4'])


class Join(unittest.TestCase):
    def setUp(self):
        self.filing = {s['id']: s for s in signals.form_d_signals(data_set(), TODAY)}[ACQUISITION]

    def test_the_same_name_and_phone_join_the_company_and_a_namesake_elsewhere_is_left_alone(self):
        self.assertEqual(signals.match(self.filing, [OFFICE, LISTING_ELSEWHERE]), ([OFFICE], 'phone'))

    def test_a_name_alone_never_joins(self):
        elsewhere = {**OFFICE, 'phone': '+15125550199', 'city': 'Austin'}
        self.assertEqual(signals.match(self.filing, [elsewhere, LISTING_ELSEWHERE]), ([], 'none'))
        other_name = {**OFFICE, 'name': 'Firefly Aerospace Services', 'city': 'Leander'}
        self.assertEqual(signals.match(self.filing, [other_name]), ([], 'none'))

    def test_one_company_of_that_name_in_its_town_joins_and_two_join_neither(self):
        in_town = {**OFFICE, 'phone': None, 'city': 'Leander'}
        self.assertEqual(signals.match(self.filing, [in_town, LISTING_ELSEWHERE]), ([in_town], 'town'))
        namesake = {**in_town, 'id': 'other', 'host': 'firefly-aerospace.example'}
        self.assertEqual(signals.match(self.filing, [in_town, namesake]), ([], 'ambiguous'))

    def test_two_pages_on_a_website_many_businesses_share_are_two_companies(self):
        in_town = {**OFFICE, 'phone': None, 'city': 'Leander'}
        pages = [{**in_town, 'id': 'page_a', 'host': 'facebook.com'}, {**in_town, 'id': 'page_b', 'host': 'facebook.com'}]
        self.assertEqual(signals.match(self.filing, pages), ([], 'ambiguous'))
        listed_twice = [in_town, {**in_town, 'id': 'second_listing'}]
        self.assertEqual(signals.match(self.filing, listed_twice), (listed_twice, 'town'))  # one website of its own: one company

    def test_legal_forms_and_punctuation_do_not_make_two_names(self):
        self.assertEqual(signals.core('EQUIDEFI LTD.'), signals.core('Equidefi'))
        self.assertEqual(signals.core('The Harbour Hotel, L.L.C.'), 'harbour hotel')
        self.assertEqual(signals.core('Inc.'), '')
        self.assertEqual(signals.us_phone('+1 (512) 555-0170 ext. 12'), '5125550170')
        self.assertEqual(signals.us_phone('5555555555'), '')
        self.assertEqual(signals.us_phone('1234567890'), '')
        self.assertEqual(signals.core('The Company'), '')


class Store(unittest.TestCase):
    def test_a_quarter_is_read_once_and_a_company_gets_its_signals_newest_first(self):
        fetched = []

        def fetch(url):
            fetched.append(url)
            return LISTING.encode() if url == signals.LISTING else data_set()
        with tempfile.TemporaryDirectory() as folder:
            store = signals.Store(Path(folder) / 'signals.sqlite')
            self.assertEqual(signals.ingest_form_d(store, fetch, TODAY, quarters=1), {'2026q3': 2})
            self.assertEqual(signals.ingest_form_d(store, fetch, TODAY, quarters=1), {})
            self.assertEqual(fetched, [signals.LISTING, 'https://www.sec.gov/files/datastandardsinnovation/data/form-d-data-sets/2026q3_d.zip', signals.LISTING])
            store.set_joins('2026-12-16.0', [(OFFICE['id'], 'sec-form-d', ACQUISITION, 'phone'), (OFFICE['id'], 'sec-form-d', '0002154860-26-000001', 'town')])
            got = store.signals_for('2026-12-16.0', [OFFICE['id'], LISTING_ELSEWHERE['id']])
            self.assertEqual(list(got), [OFFICE['id']])
            self.assertEqual([(s['date'], s['joined_by']) for s in got[OFFICE['id']]], [('2026-09-28', 'town'), ('2026-07-08', 'phone')])
            self.assertEqual(store.signals_for('2026-11-12.0', [OFFICE['id']]), {})


def duckdb_here():
    try:
        import duckdb  # noqa: F401
        return True
    except ImportError:
        return False


@unittest.skipUnless(duckdb_here(), 'needs duckdb')
class BaseCopy(unittest.TestCase):
    def test_only_rows_sharing_a_phone_or_a_town_and_the_start_of_the_name_are_read_from_the_copy(self):
        import duckdb
        c = duckdb.connect()
        c.execute("""create table places as select * from (values
          ('office', 'Firefly Aerospace', '+15125550170', 'Cedar Park', 'US-TX', 'US', 'https://www.fireflyspace.com'),
          ('elsewhere', 'Firefly Aerospace', null, 'Bertram', 'US-TX', 'US', null),
          ('in_town', 'FIREFLY AEROSPACE LLC', null, 'leander', 'US-TX', 'US', null),
          ('other_name', 'Leander Dental', '+15125550170', 'Leander', 'US-TX', 'US', null),
          ('abroad', 'Firefly Aerospace', '+15125550170', 'Leander', 'GB-ENG', 'GB', null),
          ('extension', 'Firefly Aerospace', '+1 512-555-0170 ext. 12', 'Austin', 'US-TX', 'US', null)
          ) t(id, name, phone, city, region, country, website)""")
        filing = {s['id']: s for s in signals.form_d_signals(data_set(), TODAY)}[ACQUISITION]
        got = signals.candidates(c, 'places', [filing])
        self.assertEqual(sorted(r['id'] for r in got), ['extension', 'in_town', 'office'])
        self.assertEqual(next(r for r in got if r['id'] == 'office')['host'], 'fireflyspace.com')


if __name__ == '__main__':
    unittest.main()

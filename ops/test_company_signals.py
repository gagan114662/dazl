"""Bulk dated signals joined to the company base (#2550 step 4).

The filings are four real rows of SEC's 2026 Q3 Form D data set (one fund, one foreign company, one acquisition, one amendment),
with each phone number replaced by a 555-01xx number. The base rows are the two real Overture rows named like the acquirer, with
the same replacement phone. The daily filing is a real Form D from SEC's index of 22 December 2026, its people and signatures
taken out and its phone replaced the same way.
"""
import io
import json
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


# Real lines of SEC's daily index for 2026-12-22: its header, an original Form D by a company, one by a fund, an amendment and another form.
INDEX_HEADER = """Description:           Daily Index of EDGAR Dissemination Feed by Form Type
Last Data Received:    Dec 22, 2026
Comments:              webmaster@sec.gov
Anonymous FTP:         ftp://ftp.sec.gov/edgar/
 
 
 
 
Form Type   Company Name                                                  CIK
      Date Filed  File Name
--------------------------------------------------------------------------------------------------------------------------------------------
"""
DAILY_INDEX = INDEX_HEADER + """10-K             Atmos Energy Kansas Securitization I, LLC                     1967097     20261222    edgar/data/1967097/0001967097-26-000007.txt
D                1860 LLC                                                      2170568     20261222    edgar/data/2170568/0002170568-26-000001.txt
D                3i North American Infrastructure Fund II A LP                 2169639     20261222    edgar/data/2169639/0002169639-26-000002.txt
D/A              2W Capital Fund, LP                                           2101497     20261222    edgar/data/2101497/0002101497-26-000001.txt
"""
# Real lines of the same day: one filing made by several funds together is listed once under each of them.
CO_ISSUED = """D                AlpInvest Co-Investment Fund (Lux Euro Feeder) X, SCSp        2171168     20261222    edgar/data/2171168/0000904454-26-000667.txt
D                AlpInvest Co-Investment Fund (Lux Euro Master) X, SCSp        2170772     20261222    edgar/data/2170772/0000904454-26-000667.txt
"""
FILING = """<?xml version="1.0"?>
<edgarSubmission>
    <schemaVersion>X0708</schemaVersion>
    <submissionType>D</submissionType>
    <testOrLive>LIVE</testOrLive>
    <primaryIssuer>
        <cik>0002170568</cik>
        <entityName>1860 LLC</entityName>
        <issuerAddress>
            <street1>495 JACKSON STREET</street1>
            <street2>#836</street2>
            <city>OAKLAND</city>
            <stateOrCountry>CA</stateOrCountry>
            <stateOrCountryDescription>CALIFORNIA</stateOrCountryDescription>
            <zipCode>94607</zipCode>
        </issuerAddress>
        <issuerPhoneNumber>9095550186</issuerPhoneNumber>
        <jurisdictionOfInc>CALIFORNIA</jurisdictionOfInc>
        <entityType>Limited Liability Company</entityType>
        <yearOfInc><withinFiveYears>true</withinFiveYears><value>2026</value></yearOfInc>
    </primaryIssuer>
    <offeringData>
        <industryGroup><industryGroupType>Residential</industryGroupType></industryGroup>
        <issuerSize><revenueRange>Decline to Disclose</revenueRange></issuerSize>
        <federalExemptionsExclusions><item>06c</item></federalExemptionsExclusions>
        <typeOfFiling>
            <newOrAmendment><isAmendment>false</isAmendment></newOrAmendment>
            <dateOfFirstSale><value>2026-12-14</value></dateOfFirstSale>
        </typeOfFiling>
        <durationOfOffering><moreThanOneYear>false</moreThanOneYear></durationOfOffering>
        <typesOfSecuritiesOffered><isEquityType>true</isEquityType></typesOfSecuritiesOffered>
        <businessCombinationTransaction>
            <isBusinessCombinationTransaction>false</isBusinessCombinationTransaction>
            <clarificationOfResponse></clarificationOfResponse>
        </businessCombinationTransaction>
        <minimumInvestmentAccepted>50000</minimumInvestmentAccepted>
        <offeringSalesAmounts>
            <totalOfferingAmount>1025000</totalOfferingAmount>
            <totalAmountSold>650000</totalAmountSold>
            <totalRemaining>375000</totalRemaining>
        </offeringSalesAmounts>
    </offeringData>
</edgarSubmission>
"""
DAILY_FOLDER = 'https://www.sec.gov/Archives/edgar/daily-index/2026/QTR4/'
FILING_DOC = 'https://www.sec.gov/Archives/edgar/data/2170568/000217056826000001/primary_doc.xml'
FUND_DOC = 'https://www.sec.gov/Archives/edgar/data/2169639/000216963926000002/primary_doc.xml'


def folder_listing(*days):
    """A quarter's folder as SEC's index.json lists it: each day has a form, company and master index."""
    return json.dumps({'directory': {'item': [{'name': f'{kind}.{day}.idx', 'type': 'file', 'href': f'{kind}.{day}.idx'}
                                              for day in days for kind in ('company', 'form', 'master')]}}).encode()


class Daily(unittest.TestCase):
    def test_only_original_form_d_filings_are_taken_from_the_days_index(self):
        self.assertEqual(signals.daily_filings(DAILY_INDEX + CO_ISSUED), [
            ('2170568', '0002170568-26-000001', '20261222'), ('2169639', '0002169639-26-000002', '20261222'),
            ('2171168', '0000904454-26-000667', '20261222')])

    def test_a_filing_read_on_its_own_is_the_same_signal_as_in_a_data_set(self):
        got = signals.form_d_doc(FILING.encode(), '0002170568-26-000001', '20261222', TODAY)
        self.assertEqual(got, {
            'source': 'sec-form-d', 'id': '0002170568-26-000001', 'kind': 'funding', 'date': '2026-12-22', 'first_sale': '2026-12-14',
            'amount_sold': 650000, 'amount_offered': 1025000, 'industry': 'Residential', 'name': '1860 LLC', 'city': 'OAKLAND',
            'region': 'US-CA', 'country': 'US', 'phone': '9095550186',
            'url': 'https://www.sec.gov/Archives/edgar/data/2170568/000217056826000001/0002170568-26-000001-index.htm'})
        fund = FILING.replace('<industryGroupType>Residential', '<industryGroupType>Pooled Investment Fund')
        amended = FILING.replace('<isAmendment>false', '<isAmendment>true')
        not_yet = FILING.replace('<value>2026-12-14</value>', '<yetToOccur>true</yetToOccur>')
        later = FILING.replace('<value>2026-12-14</value>', '<value>2026-12-23</value>')
        self.assertIsNone(signals.form_d_doc(fund.encode(), '0002170568-26-000001', '20261222', TODAY))
        self.assertIsNone(signals.form_d_doc(amended.encode(), '0002170568-26-000001', '20261222', TODAY))
        self.assertIsNone(signals.form_d_doc(FILING.replace('<testOrLive>LIVE', '<testOrLive>TEST').encode(), '0002170568-26-000001', '20261222', TODAY))
        self.assertIsNone(signals.form_d_doc(FILING.encode(), '0002170568-26-000001', '20261224', TODAY))
        self.assertIsNone(signals.form_d_doc(not_yet.encode(), '0002170568-26-000001', '20261222', TODAY)['first_sale'])
        self.assertIsNone(signals.form_d_doc(later.encode(), '0002170568-26-000001', '20261222', TODAY)['first_sale'])
        with self.assertRaises(signals.Unreadable):
            signals.form_d_doc(b'<!DOCTYPE html><html><head><meta charset="utf-8"><title>Too many requests</title></head></html>',
                               '0002170568-26-000001', '20261222', TODAY)

    def test_the_days_after_the_newest_data_set_are_read_once_each_and_a_failed_day_is_read_again(self):
        fetched, answers = [], {}

        def fetch(url):
            fetched.append(url)
            answer = answers.get(url, LookupError(url))
            if isinstance(answer, Exception):
                raise answer
            return answer
        import urllib.error
        with tempfile.TemporaryDirectory() as folder:
            store = signals.Store(Path(folder) / 'signals.sqlite')
            with self.assertRaises(signals.Unreadable):
                signals.ingest_daily(store, fetch, TODAY)  # no data set read yet: nowhere to start from
            store.put('sec-form-d', '2026q2', [])
            store.put('sec-form-d', '2026q3', [])
            answers.update({DAILY_FOLDER + 'index.json': folder_listing('20261001', '20261222', '20261223'),
                            DAILY_FOLDER + 'form.20261001.idx': DAILY_INDEX.replace('20261222', '20261001').encode(),
                            DAILY_FOLDER + 'form.20261222.idx': DAILY_INDEX.encode(),
                            FILING_DOC: urllib.error.HTTPError(FILING_DOC, 503, 'Service Unavailable', {}, None),
                            FUND_DOC: FILING.replace('<industryGroupType>Residential', '<industryGroupType>Pooled Investment Fund').encode()})
            with self.assertRaises(urllib.error.HTTPError):
                signals.ingest_daily(store, fetch, TODAY)
            self.assertFalse(store.has('sec-form-d', '20261001'))
            answers[FILING_DOC] = FILING.encode()
            self.assertEqual(signals.ingest_daily(store, fetch, TODAY), {'20261001': 1, '20261222': 1})
            self.assertNotIn(DAILY_FOLDER + 'form.20261223.idx', fetched)  # today's index is not finished until the day ends
            fetched.clear()
            self.assertEqual(signals.ingest_daily(store, fetch, TODAY), {})
            self.assertEqual(fetched, [DAILY_FOLDER + 'index.json'])

    def test_the_days_go_on_into_the_next_quarters_folder_until_its_data_set_is_out(self):
        import urllib.error
        new_year = 'https://www.sec.gov/Archives/edgar/daily-index/2027/QTR1/'
        not_made = urllib.error.HTTPError(new_year + 'index.json', 403, 'Forbidden', {}, None)  # how SEC answers for a folder not made yet
        answers = {DAILY_FOLDER + 'index.json': folder_listing('20261222'), DAILY_FOLDER + 'form.20261222.idx': DAILY_INDEX.encode(),
                   new_year + 'index.json': not_made, new_year + 'form.20270104.idx': DAILY_INDEX.replace('20261222', '20270104').encode(),
                   FILING_DOC: FILING.encode(), FUND_DOC: FILING.replace('<industryGroupType>Residential', '<industryGroupType>Pooled Investment Fund').encode()}

        def fetch(url):
            if isinstance(answers[url], Exception):
                raise answers[url]
            return answers[url]
        with tempfile.TemporaryDirectory() as folder:
            store = signals.Store(Path(folder) / 'signals.sqlite')
            store.put('sec-form-d', '2026q3', [])
            self.assertEqual(signals.ingest_daily(store, fetch, date(2027, 1, 3)), {'20261222': 1})  # no filing day in the new quarter yet
            with self.assertRaises(urllib.error.HTTPError):
                signals.ingest_daily(store, fetch, date(2027, 1, 20))  # weeks into a quarter, a missing folder is a changed source
            answers[new_year + 'index.json'] = folder_listing('20270104', '20270105')
            self.assertEqual(signals.ingest_daily(store, fetch, date(2027, 1, 5)), {'20270104': 1})

    def test_a_day_waits_a_week_for_a_missing_filing_and_an_unreadable_answer_stops_the_run(self):
        import urllib.error
        gone = urllib.error.HTTPError(FILING_DOC, 404, 'Not Found', {}, None)
        fund = FILING.replace('<industryGroupType>Residential', '<industryGroupType>Pooled Investment Fund').encode()
        error_page = b'<!DOCTYPE html><html><head><title>Request Rate Threshold Exceeded</title></head><body></body></html>'

        def run(filing, other, today=TODAY, index=DAILY_INDEX.encode()):
            def fetch(url):
                answer = {DAILY_FOLDER + 'index.json': folder_listing('20261222'), DAILY_FOLDER + 'form.20261222.idx': index,
                          FILING_DOC: filing, FUND_DOC: other}[url]
                if isinstance(answer, Exception):
                    raise answer
                return answer
            with tempfile.TemporaryDirectory() as folder:
                store = signals.Store(Path(folder) / 'signals.sqlite')
                store.put('sec-form-d', '2026q3', [])
                return signals.ingest_daily(store, fetch, today), store.has('sec-form-d', '20261222')
        self.assertEqual(run(gone, fund), ({'20261222': None}, False))  # the day after: SEC may not have put the filing up yet
        self.assertEqual(run(gone, fund, date(2026, 12, 30)), ({'20261222': 0}, True))  # still missing a week on: taken as gone
        self.assertEqual(run(gone, gone, date(2026, 12, 30)), ({'20261222': None}, False))  # none fetched: SEC may have moved them all
        self.assertEqual(run(gone, fund, index=INDEX_HEADER.encode()), ({'20261222': 0}, True))  # a day with no Form D at all
        with self.assertRaises(signals.Unreadable):
            run(FILING.encode(), b'<html>moved</html>')  # one unreadable answer: the day is not stored, so the next run reads it again
        with self.assertRaises(signals.Unreadable):
            run(FILING.encode(), fund, index=error_page)  # an error page in place of the day's index is not a day without filings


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

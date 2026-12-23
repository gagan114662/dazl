"""Why company websites were not read in the fast company read (#2550): one search's list of 1,000 companies, fetched as the spike did.

Each page here is the shape a real site sent, with its company's name, address, phone and email replaced by example ones.
"""
import asyncio
import contextlib
import socket
import ssl
import subprocess
import tempfile
import threading
import unittest
from functools import partial
from pathlib import Path

import aiohttp
from aiohttp import web
from aiohttp.base_protocol import BaseProtocol
from aiohttp.test_utils import TestServer

import company_pages as pages

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'company_pages'
TLS = {}


def setUpModule():
    # Sites are read over https only, with their certificates verified: the test servers use a certificate made for this run, and a
    # test's session trusts it (TRUSTED) the way the real one trusts the system's certificate authorities.
    folder = TLS['folder'] = tempfile.TemporaryDirectory()
    cert, key = Path(folder.name) / 'cert.pem', Path(folder.name) / 'key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
                    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', str(key), '-out', str(cert)],
                   check=True, capture_output=True)
    TLS['server'] = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    TLS['server'].load_cert_chain(cert, key)
    TLS['trusted'] = ssl.create_default_context(cafile=str(cert))


def tearDownModule():
    TLS.pop('folder').cleanup()

# How one of those sites (a LiteSpeed server) sent its home page: its first 612 bytes, then the rest.
FIRST = ('<!DOCTYPE html>\n<html lang="en-US" class="stm-site-preloader" prefix="og: https://ogp.me/ns#" class="no-js">\n<head>\n'
         '        <meta charset="UTF-8">\n    <meta name="viewport" content="width=device-width, initial-scale=1">\n'
         '    <link rel="profile" href="http://gmpg.org/xfn/11">\n    <link rel="pingback" href="https://accounting-firm.example/xmlrpc.php">\n'
         '    \n<!-- Search Engine Optimization by Rank Math - https://s.rankmath.com/home -->\n'
         '<title>Best Example Accounting and Tax Services in Toronto | Example Accounting</title>\n'
         '<meta name="description" content="Example Accounting is a professional accounting and tax service in Toronto. We offer expe').encode()
REST = ('rt services to all kind of businesses from bookkeeping to financial planning."/>\n'
        '<link rel="canonical" href="https://accounting-firm.example/" />\n</head>\n<body class="home page-template-default page">\n'
        '<p style="font-size: 18px;">Experienced accounting professional services firm that works with you to translate numbers, so you can '
        'make informed tax planning and business decisions. We do the heavy lifting, so you can focus on what matters most.</p>\n'
        '<p>We offer a full scale of business accounting services to businesses to grow and track their finances in Greater Toronto Area.</p>\n'
        '<a href="/our-team/">Our Team</a> <a href="/contact-us/">Contact Us</a> <a href="/services/">Services</a>\n</body>\n</html>\n').encode()

# A contact page as a physiotherapy clinic's site sent it: structured data, a phone link, a mail link and a Cloudflare-protected
# address (data-cfemail holds info@physio-clinic.example, as Cloudflare writes it).
CONTACT = '''<!DOCTYPE html>
<html lang="en-CA"><head><meta charset="UTF-8"><title>Contact Example Physio | Get in Touch Today</title>
<script type="application/ld+json" class="yoast-schema-graph">{"@context":"https://schema.org","@graph":[{"@type":"WebPage","@id":"https://www.physio-clinic.example/contact-us/","url":"https://www.physio-clinic.example/contact-us/","name":"Contact Example Physio | Get in Touch Today","datePublished":"2016-05-12T12:57:05+00:00","dateModified":"2025-06-03T05:38:54+00:00","inLanguage":"en-CA"},{"@type":"MedicalClinic","name":"Example Physio","telephone":"+1-905-555-0142","email":"info@physio-clinic.example"}]}</script>
</head><body>
<p>Call <a href="tel:9055550142">905-555-0142</a> or write to <a href="mailto:info@physio-clinic.example">info@physio-clinic.example</a>.</p>
<p>Email: <span class="__cf_email__" data-cfemail="7a13141c153a0a120309131557191613141319541f021b170a161f">[email&#160;protected]</span></p>
</body></html>
'''


class WholePages(unittest.TestCase):
    def test_a_page_whose_first_bytes_arrive_alone_is_read_to_its_end(self):
        # The spike asked content.read(600_000), which gives only what has arrived: on 61 of the 1,000 sites that was the page's <head>,
        # and the site was dropped for having no text.
        async def go():
            loop = asyncio.get_running_loop()
            ours, theirs = socket.socketpair()
            transport, protocol = await loop.connect_accepted_socket(lambda: BaseProtocol(loop), ours)
            stream = aiohttp.StreamReader(protocol, 2 ** 16, loop=loop)  # the reader a response's .content is
            stream.feed_data(FIRST)
            loop.call_soon(lambda: (stream.feed_data(REST), stream.feed_eof()))
            try:
                return await pages.body(stream)
            finally:
                transport.close()
                theirs.close()

        self.assertEqual(asyncio.run(go()), FIRST + REST)


def serve(routes, asked=None):
    """A real HTTP server on this computer for the routes {path: (status, html, headers)}; html given as bytes is sent with no charset."""
    async def handler(request):
        if asked is not None:
            asked.append(request.path)
        status, html, headers = routes.get(request.path, (404, '<html><body>Not found</body></html>', {}))
        if isinstance(html, bytes):
            return web.Response(status=status, body=html, headers={'Content-Type': 'text/html', **headers})
        return web.Response(status=status, text=html, content_type='text/html', headers=headers)

    @contextlib.asynccontextmanager
    async def served():
        app = web.Application()
        app.router.add_route('GET', '/{tail:.*}', handler)
        server = TestServer(app, host='127.0.0.1')
        await server.start_server(ssl=TLS['server'])  # TestServer takes its TLS context here, not when made
        try:
            yield server
        finally:
            await server.close()

    return served()


async def no_wait(seconds):
    pass


def read(routes, path, trust=None):
    """read_site through a session with the module's own limits that may reach this computer, which Web's resolver refuses."""
    async def go():
        async with serve(routes) as server:
            async with pages.client(aiohttp.ThreadedResolver(), ssl=trust or TLS['trusted']) as session:
                return await pages.read_site(f'https://localhost:{server.port}{path}', partial(pages.fetch, session), no_wait), server.port

    return asyncio.run(go())


class Sites(unittest.TestCase):
    def test_a_site_that_sends_a_security_policy_longer_than_8_kb_is_read(self):
        # 8 of the 1,000 sites failed before any page was read: aiohttp refuses a header line over 8,190 bytes by default. This is one of
        # those sites' own Content-Security-Policy header, 8,711 bytes.
        policy = (FIXTURES / 'long-security-policy.txt').read_text().strip()
        home = (FIRST + REST).decode()
        result, port = read({'/': (200, home, {'Content-Security-Policy': policy})}, '/')
        self.assertEqual(result['status'], 'read')
        self.assertEqual(result['pages'][0], {'url': f'https://localhost:{port}/', 'html': home})

    def test_a_listed_page_that_is_gone_is_read_from_the_sites_root_with_its_team_and_contact_pages_as_sent(self):
        # 5 of the 1,000 listed websites were a page that no longer exists, such as /services/contactus; the site's root answered on all 5.
        home = (FIRST + REST).decode()
        team = '<html><body><h1>Our Team</h1><p>Our accountants and bookkeepers.</p></body></html>'
        result, port = read({'/': (200, home, {}), '/our-team/': (200, team, {}), '/contact-us/': (200, CONTACT, {})}, '/services/contactus')
        root = f'https://localhost:{port}'
        self.assertEqual(result['status'], 'read')
        self.assertEqual(result['pages'], [{'url': f'{root}/', 'html': home}, {'url': f'{root}/contact-us/', 'html': CONTACT},
                                           {'url': f'{root}/our-team/', 'html': team}])

    def test_a_page_that_names_its_charset_only_in_its_own_markup_keeps_its_accented_letters(self):
        # 6 of the pages read from the 1,000 sites name iso-8859-1 or windows-1252 in a <meta> tag, in this form, and one of those sites
        # names no charset in its answer. Read as UTF-8, a name or address with an accent would lose it.
        home = ('<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"><title>Comptabilité Exemple</title>'
                '</head><body><p>Comptabilité, impôts et paie pour les entreprises de Montréal.</p></body></html>')
        result, _ = read({'/': (200, home.encode('iso-8859-1'), {})}, '/')
        self.assertEqual(result['pages'][0]['html'], home)

    def test_a_site_behind_its_hosts_bot_check_keeps_no_page_and_says_why(self):
        # 68 of the 1,000 sites answered with their host's bot check whatever the request said, like this "Just a moment..." page with
        # status 403. It is not the company's page.
        check = ('<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title><meta http-equiv="Content-Type" '
                 'content="text/html; charset=UTF-8"><meta name="robots" content="noindex,nofollow"></head><body></body></html>')
        result, port = read({'/': (403, check, {})}, '/')
        self.assertEqual(result, {'status': 'http_403', 'url': f'https://localhost:{port}/', 'pages': []})


class Safety(unittest.TestCase):
    def test_a_website_on_this_computers_own_addresses_is_never_asked(self):
        # The search host runs private services on its own addresses: a listed website that is one, or a name that resolves to one,
        # is refused before any request reaches it.
        asked = []

        async def go():
            async with serve({'/': (200, (FIRST + REST).decode(), {})}, asked) as server:
                async with pages.Web() as reader:
                    return [(await pages.read_site(f'http://{host}:{server.port}/', reader.fetch))['status'] for host in ('127.0.0.1', 'localhost')]

        self.assertEqual((asyncio.run(go()), asked), (['not_public', 'not_public'], []))

    def test_a_page_is_asked_over_https_only_and_a_certificate_this_computer_does_not_trust_is_refused(self):
        # A page asked over plain http could be anyone's on the way; a certificate nobody vouches for is no better.
        asked = []

        async def go():
            async with serve({'/': (200, (FIRST + REST).decode(), {})}, asked) as server:
                async with pages.client(aiohttp.ThreadedResolver(), ssl=TLS['trusted']) as session:
                    try:
                        await pages.fetch(session, f'http://localhost:{server.port}/')
                    except pages.FetchError as error:
                        return error.kind

        self.assertEqual((asyncio.run(go()), asked), ('not_https', []))
        result, _ = read({'/': (200, (FIRST + REST).decode(), {})}, '/', trust=ssl.create_default_context())
        self.assertEqual((result['status'], result['pages']), ('tls_error', []))


class Site:
    """A website served from memory, as fetch answers: {url: (status, html, type, location)} or an exception. Records every address
    asked for and the clock time of each ask, the clock moved only by sleep."""

    def __init__(self, answers):
        self.answers, self.asked, self.now = answers, [], 0.0

    async def fetch(self, url):
        self.asked.append((url, self.now))
        answer = self.answers.get(url, (404, '', 'text/html', None))
        if isinstance(answer, Exception):
            raise answer
        status, html, type, location = answer
        return pages.Page(url, status, type, html, location)

    async def sleep(self, seconds):
        self.now += seconds


def ok(html, type='text/html'):
    return 200, html, type, None


def moved(location, status=301):
    return status, '', 'text/html', location


# A German manufacturer's home page: its legal notice and contact page are linked in German, its team page is private by robots.txt.
HOME = '<html><body><a href="/impressum/">Impressum</a><a href="/kontakt/">Kontakt</a><a href="/private/team/">Team</a></body></html>'
IMPRESSUM = '<html><body><h1>Impressum</h1><p>Beispiel Metall GmbH, Werkstraße 5</p><p>E-Mail: info@beispiel-metall.example</p></body></html>'
WRITE = '<p>Schreiben Sie an <a href="mailto:anfrage@beispiel-metall.example">uns</a></p>'
# A dental clinic's menu: one link of each kind it has, in English and German, beside links that are no page of its own.
MENU = """<nav><a href="/site/home">Home</a><a href="/site/clinic-services">Services</a><a href="/site/meet-our-team">Meet Our Team</a>
<a href="/site/contact-us">Contact</a><a href="https://www.clinic.example/site/about-us">About Us</a>
<a href="https://www.clinic.example/site/about-us#history">Our History</a><a href="/site/impressum">Impressum</a>
<a href="https://facebook.example/clinic">Contact us on Facebook</a><a href="http://clinic.example/site/contact-us">Contact</a>
<a href="/blog/2024/05/how-to-keep-your-team-smiling-all-year">Team tips</a><a href="/files/contact-form.pdf">Contact form</a>
<a href="mailto:frontdesk@clinic.example">Email us</a><a href="/site/book?when=today">Book</a></nav>"""


class Politeness(unittest.TestCase):
    def read(self, answers, website='https://beispiel-metall.example/'):
        site = Site(answers)
        return asyncio.run(pages.read_site(website, site.fetch, site.sleep)), site

    def test_a_site_is_read_over_https_two_seconds_apart_with_its_pages_in_any_language_and_robots_txt_keeps_its_private_pages_unread(self):
        root = 'https://www.beispiel-metall.example'
        result, site = self.read({f'{root}/robots.txt': ok('User-agent: *\nDisallow: /private/\n', 'text/plain'), f'{root}/': ok(HOME),
                                  f'{root}/impressum/': ok(IMPRESSUM), f'{root}/kontakt/': moved(f'{root}/kontakt/neu/'),
                                  f'{root}/kontakt/neu/': ok(WRITE)}, website='http://www.beispiel-metall.example/')
        self.assertEqual([url for url, _ in site.asked], [f'{root}/robots.txt', f'{root}/', f'{root}/impressum/', f'{root}/kontakt/', f'{root}/kontakt/neu/'])
        times = [t for _, t in site.asked]
        self.assertEqual([b - a for a, b in zip(times, times[1:])], [pages.GAP] * 4)
        self.assertEqual(result, {'status': 'read', 'url': f'{root}/', 'pages': [
            {'url': f'{root}/', 'html': HOME}, {'url': f'{root}/impressum/', 'html': IMPRESSUM}, {'url': f'{root}/kontakt/neu/', 'html': WRITE}]})

    def test_robots_txt_that_refuses_us_cannot_be_read_or_asks_too_long_a_wait_stops_the_site_and_one_that_is_missing_does_not(self):
        root = 'https://beispiel-metall.example'
        for answer, status in ((ok('User-agent: *\nDisallow: /\n', 'text/plain'), 'robots_disallow'),
                               (ok('User-agent: dazl\nCrawl-delay: 61\n', 'text/plain'), 'robots_delay'),
                               ((503, '', 'text/html', None), 'robots_error'), (pages.FetchError('unreachable'), 'unreachable'),
                               (ok('', 'application/octet-stream'), 'robots_error')):
            result, site = self.read({f'{root}/robots.txt': answer, f'{root}/': ok(HOME)})
            self.assertEqual((result['status'], result['pages'], [u for u, _ in site.asked]), (status, [], [f'{root}/robots.txt']))
        result, _ = self.read({f'{root}/': ok(IMPRESSUM)})
        self.assertEqual((result['status'], result['pages']), ('read', [{'url': f'{root}/', 'html': IMPRESSUM}]))

    def test_a_redirect_to_plain_http_is_not_followed_and_a_robots_delay_is_kept(self):
        root = 'https://beispiel-metall.example'
        result, site = self.read({f'{root}/robots.txt': ok('User-agent: *\nCrawl-delay: 5\n', 'text/plain'), f'{root}/': ok(HOME),
                                  f'{root}/impressum/': moved('http://beispiel-metall.example/impressum/', 302)})
        self.assertNotIn('http://beispiel-metall.example/impressum/', [u for u, _ in site.asked])
        self.assertEqual(site.asked[1][1] - site.asked[0][1], 5)
        self.assertEqual(result['status'], 'read')

    def test_a_home_page_that_moves_to_another_owners_website_is_not_read_and_one_that_moves_to_its_own_is(self):
        root = 'https://beispiel-metall.example'
        landing = 'https://domain-market.example/buy?d=beispiel-metall.example'
        result, site = self.read({f'{root}/': moved(landing), landing: ok('<p>sales@domain-market.example</p>')})
        self.assertEqual((result['status'], result['pages']), ('moved', []))
        self.assertEqual([u for u, _ in site.asked], [f'{root}/robots.txt', f'{root}/'])
        other = 'https://www.beispiel-metall.co.example'
        home = '<p>info@beispiel-metall.co.example, Tel. 0361 555 0100</p>'
        result, site = self.read({f'{root}/': moved(f'{other}/'), f'{other}/': ok(home)})
        self.assertEqual(result, {'status': 'read', 'url': f'{other}/', 'pages': [{'url': f'{other}/', 'html': home}]})
        self.assertEqual([u for u, _ in site.asked], [f'{root}/robots.txt', f'{root}/', f'{other}/robots.txt', f'{other}/'])

    def test_the_pages_read_after_the_home_page_are_its_own_legal_contact_team_and_about_pages(self):
        self.assertEqual(pages.choose_pages(MENU, 'https://www.clinic.example/'), [
            'https://www.clinic.example/site/impressum', 'https://www.clinic.example/site/contact-us',
            'https://www.clinic.example/site/meet-our-team', 'https://www.clinic.example/site/about-us'])

    def test_the_longest_matching_rule_wins_for_our_group_and_its_delay_is_read(self):
        robots = pages.Robots('User-agent: *\nDisallow: /\n\nUser-agent: dazl\nAllow: /\nDisallow: /private\nAllow: /private/contact$\n'
                              'Disallow: /*.pdf$\nCrawl-delay: 7\n')
        self.assertEqual([robots.allows(p) for p in ('/', '/kontakt/', '/private/x', '/private/contact', '/private/contact/x', '/a/b.pdf')],
                         [True, True, False, True, False, False])
        self.assertEqual(robots.delay, 7)
        self.assertFalse(pages.Robots('User-agent: *\nDisallow: /\n').allows('/contact'))
        self.assertTrue(pages.Robots('User-agent: otherbot\nDisallow: /\n').allows('/contact'))


class Keeping(unittest.TestCase):
    def test_the_cache_gives_back_each_page_as_sent_with_its_links_structured_data_and_protected_address(self):
        # On-page email reading needs what a text conversion drops: mailto and tel links, JSON-LD and Cloudflare-protected addresses.
        site = {'status': 'read', 'url': 'https://www.physio-clinic.example/',
                'pages': [{'url': 'https://www.physio-clinic.example/contact-us/', 'html': CONTACT}]}
        with tempfile.TemporaryDirectory() as folder:
            pages.Cache(Path(folder) / 'pages.sqlite').put('physio-clinic.example', site, 1798050000)
            again = pages.Cache(Path(folder) / 'pages.sqlite').get('physio-clinic.example')
        self.assertEqual(again, {**site, 'read_at': 1798050000})

    def test_the_cache_gives_a_sites_pages_with_the_time_they_were_read_and_none_for_a_site_not_read(self):
        # What the company base reads a list row's site contacts from (ops/company_base.py Base(pages=...)).
        site = {'status': 'read', 'url': 'https://www.physio-clinic.example/',
                'pages': [{'url': 'https://www.physio-clinic.example/contact-us/', 'html': CONTACT}]}
        with tempfile.TemporaryDirectory() as folder:
            cache = pages.Cache(Path(folder) / 'pages.sqlite')
            cache.put('physio-clinic.example', site, 1798050000)
            cache.put('closed.example', {'status': 'robots_disallow', 'url': 'https://closed.example/', 'pages': []}, 1798050000)
            got = []  # read on another thread than the one that opened it, as the company base's answering threads do
            reader = threading.Thread(target=lambda: got.extend(cache.pages(h) for h in ('physio-clinic.example', 'closed.example', 'unknown.example')))
            reader.start()
            reader.join()
        self.assertEqual(got, [[{'url': 'https://www.physio-clinic.example/contact-us/', 'html': CONTACT, 'read_at': 1798050000}], [], []])


if __name__ == '__main__':
    unittest.main()

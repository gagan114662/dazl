"""Why company websites were not read in the fast company read (#2550): one search's list of 1,000 companies, fetched as the spike did.

Each page here is the shape a real site sent, with its company's name, address, phone and email replaced by example ones.
"""
import asyncio
import socket
import tempfile
import unittest
from functools import partial
from pathlib import Path

import aiohttp
from aiohttp import web
from aiohttp.base_protocol import BaseProtocol
from aiohttp.test_utils import TestServer

import company_pages as pages

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'company_pages'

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

    app = web.Application()
    app.router.add_route('GET', '/{tail:.*}', handler)
    return TestServer(app, host='127.0.0.1')


def read(routes, path, scheme='http://'):
    """read_site of the website {scheme}localhost:{port}{path}, through a session with the module's own limits that may reach this
    computer, which Web's resolver refuses."""
    async def go():
        async with serve(routes) as server:
            async with pages.client(aiohttp.ThreadedResolver()) as session:
                return await pages.read_site(f'{scheme}localhost:{server.port}{path}', partial(pages.fetch, session)), server.port

    return asyncio.run(go())


class Sites(unittest.TestCase):
    def test_a_site_that_sends_a_security_policy_longer_than_8_kb_is_read(self):
        # 8 of the 1,000 sites failed before any page was read: aiohttp refuses a header line over 8,190 bytes by default. This is one of
        # those sites' own Content-Security-Policy header, 8,711 bytes.
        policy = (FIXTURES / 'long-security-policy.txt').read_text().strip()
        home = (FIRST + REST).decode()
        result, port = read({'/': (200, home, {'Content-Security-Policy': policy})}, '/')
        self.assertEqual(result['status'], 'read')
        self.assertEqual(result['pages'][0], {'url': f'http://localhost:{port}/', 'html': home})

    def test_a_listed_page_that_is_gone_is_read_from_the_sites_root_with_its_team_and_contact_pages_as_sent(self):
        # 5 of the 1,000 listed websites were a page that no longer exists, such as /services/contactus; the site's root answered on all 5.
        home = (FIRST + REST).decode()
        team = '<html><body><h1>Our Team</h1><p>Our accountants and bookkeepers.</p></body></html>'
        result, port = read({'/': (200, home, {}), '/our-team/': (200, team, {}), '/contact-us/': (200, CONTACT, {})}, '/services/contactus')
        root = f'http://localhost:{port}'
        self.assertEqual(result['status'], 'read')
        self.assertEqual(result['pages'], [{'url': f'{root}/', 'html': home}, {'url': f'{root}/our-team/', 'html': team},
                                           {'url': f'{root}/contact-us/', 'html': CONTACT}])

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
        self.assertEqual(result, {'status': 'http_403', 'url': f'http://localhost:{port}/', 'pages': []})


    def test_a_site_that_answers_only_over_http_is_read_over_http(self):
        # A hand check of 30 sites that a 523-site run left unread found 6 that answer only over http. A website listed with no scheme
        # is asked over https first; this server speaks only plain http, so that handshake fails.
        home = (FIRST + REST).decode()
        result, port = read({'/': (200, home, {})}, '/', scheme='')
        root = f'http://localhost:{port}/'
        self.assertEqual(result, {'status': 'read', 'url': root, 'pages': [{'url': root, 'html': home}]})

    def test_a_page_ten_redirects_away_is_read_and_one_eleven_away_is_not(self):
        # The same hand check found 7 live sites behind more than two redirects. Up to ten are followed.
        page = '<html><body><p>Bookkeeping and payroll for small businesses.</p></body></html>'

        def chain(hops):
            moves = {f'/hop/{n}': (302, '', {'Location': f'/hop/{n + 1}'}) for n in range(hops)}
            return {**moves, f'/hop/{hops}': (200, page, {})}

        ten, port = read(chain(10), '/hop/0')
        eleven, port_eleven = read(chain(11), '/hop/0')
        end = f'http://localhost:{port}/hop/10'
        self.assertEqual(ten, {'status': 'read', 'url': end, 'pages': [{'url': end, 'html': page}]})
        self.assertEqual(eleven, {'status': 'redirects', 'url': f'http://localhost:{port_eleven}/hop/0', 'pages': []})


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


class Keeping(unittest.TestCase):
    def test_the_cache_gives_back_each_page_as_sent_with_its_links_structured_data_and_protected_address(self):
        # On-page email reading needs what a text conversion drops: mailto and tel links, JSON-LD and Cloudflare-protected addresses.
        site = {'status': 'read', 'url': 'https://www.physio-clinic.example/',
                'pages': [{'url': 'https://www.physio-clinic.example/contact-us/', 'html': CONTACT}]}
        with tempfile.TemporaryDirectory() as folder:
            pages.Cache(Path(folder) / 'pages.sqlite').put('physio-clinic.example', site, 1798050000)
            again = pages.Cache(Path(folder) / 'pages.sqlite').get('physio-clinic.example')
        self.assertEqual(again, {**site, 'read_at': 1798050000})


if __name__ == '__main__':
    unittest.main()

"""Why company websites were not read in the fast company read (#2550): one search's list of 1,000 companies, fetched as the spike did.

Each page here is the shape a real site sent, with its company's name, address, phone and email replaced by example ones.
"""
import asyncio
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from functools import partial
from pathlib import Path
from unittest import mock

import aiohttp
from aiohttp import web
from aiohttp.abc import AbstractResolver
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

# The bot check 22 of the 1,000 sites answered with, status 202 from one hosting firm's load balancer (x-amzn-waf-action: challenge),
# with its token values cut and its list of the firm's own domains replaced by example ones.
CHALLENGE = '''<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title></title>
    <style>
        body {
            font-family: "Arial";
        }
    </style>
    <script type="text/javascript">
    window.awsWafCookieDomainList = ['site-host.example','practice-sites.example'];
    window.gokuProps = {
"key":"AQIDAHjc",
          "iv":"CgAGJjjj",
          "context":"d84h9FFo"
};
    </script>
    <script src="https://waf-token.example/challenge.js"></script>
</head>
<body>
    <div id="challenge-container"></div>
    <script type="text/javascript">
        AwsWafIntegration.saveReferrer();
        AwsWafIntegration.checkForceRefresh().then((forceRefresh) => {
            if (forceRefresh) {
                AwsWafIntegration.forceRefreshToken().then(() => {
                    window.location.reload(true);
                });
            } else {
                AwsWafIntegration.getToken().then(() => {
                    window.location.reload(true);
                });
            }
        });
    </script>
    <noscript>
        <h1>JavaScript is disabled</h1>
        In order to continue, we need to verify that you're not a robot.
        This requires JavaScript. Enable JavaScript and then reload the page.
    </noscript>
</body>
</html>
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
    """A real HTTP server on this computer for the routes {path or host + path: (status, html, headers)}; html given as bytes is sent
    with the headers' own Content-Type, else text/html with no charset. asked gets each request's host and path as it arrives."""
    async def handler(request):
        if asked is not None:
            asked.append(request.host + request.path)
        status, html, headers = routes.get(request.host + request.path) or routes.get(request.path) or \
            (404, '<html><body>Not found</body></html>', {})
        if isinstance(html, bytes):
            return web.Response(status=status, body=html, headers={'Content-Type': 'text/html', **headers})
        return web.Response(status=status, text=html, content_type='text/html', headers=headers)

    app = web.Application()
    app.router.add_route('GET', '/{tail:.*}', handler)
    return TestServer(app, host='127.0.0.1')


class Everywhere(AbstractResolver):
    """Every name, on any port, is the test server: a test can give its sites real-looking names with no port in their links."""

    def __init__(self, port):
        self.port = port

    async def resolve(self, host, port=0, family=socket.AF_INET):
        return [{'hostname': host, 'host': '127.0.0.1', 'port': self.port, 'family': socket.AF_INET, 'proto': 0,
                 'flags': socket.AI_NUMERICHOST}]

    async def close(self):
        pass


def read(routes, path, scheme='http://', host=None, log=None):
    """read_site of the website {scheme}{host}{path}, through a session with the module's own limits that may reach this computer, which
    Web's resolver refuses. With no host the site is localhost:{port}. log gets each request as it arrives and each wait read_site asks
    for, in seconds; no wait is slept."""
    async def wait(seconds):
        if log is not None:
            log.append(seconds)

    async def go():
        async with serve(routes, log) as server:
            resolver = Everywhere(server.port) if host else aiohttp.ThreadedResolver()
            async with pages.client(resolver) as session:
                site = f'{scheme}{host or f"localhost:{server.port}"}{path}'
                return await pages.read_site(site, partial(pages.fetch, session), sleep=wait), server.port

    return asyncio.run(go())


def text(body):
    """A robots.txt route's answer, sent as text/plain."""
    return (200, body.encode(), {'Content-Type': 'text/plain'})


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

    def test_a_site_whose_host_answers_202_with_its_bot_check_keeps_no_page_and_says_why(self):
        # 22 of those 68 answered 202 (accepted) with this script-only challenge in place of the company's page: a 2xx answer is not
        # always a page.
        result, port = read({'/': (202, CHALLENGE, {'x-amzn-waf-action': 'challenge'})}, '/')
        self.assertEqual(result, {'status': 'http_202', 'url': f'http://localhost:{port}/', 'pages': []})

    def test_only_links_named_as_a_team_about_or_contact_page_are_read(self):
        # A link whose path only contains one of those words (contact lenses, a people-of-the-year post, any our-something page) took
        # one of the three places before a real team, about or contact page.
        links = ['/services/contact-lenses/', '/blog/people-of-the-year/', '/our-services/', '/our-work/', '/aboutus.html',
                 '/meet-the-team/', '/contact/']
        home = '<html><body><p>Eye exams and glasses.</p>' + ''.join(f'<a href="{link}">{link}</a>' for link in links) + '</body></html>'
        page = '<html><body><p>A page of the site.</p></body></html>'
        result, port = read({'/': (200, home, {}), **{link: (200, page, {}) for link in links}}, '/')
        root = f'http://localhost:{port}'
        self.assertEqual([p['url'] for p in result['pages']], [f'{root}/', f'{root}/meet-the-team/', f'{root}/contact/', f'{root}/aboutus.html'])

    def test_a_german_sites_legal_notice_team_and_contact_pages_are_read_before_its_about_page(self):
        # A German, Austrian or Swiss company must publish an Impressum: who runs it, its address, phone and email. Its links name its
        # pages in German, so none of them was read beside the home page.
        links = ['/leistungen/', '/ueber-uns/', '/kontakt/', '/impressum/', '/datenschutz/', '/unser-team/']
        home = '<html><body><p>Steuerberatung seit 1998.</p>' + ''.join(f'<a href="{link}">{link}</a>' for link in links) + '</body></html>'
        page = '<html><body><p>Eine Seite der Kanzlei.</p></body></html>'
        result, port = read({'/': (200, home, {}), **{link: (200, page, {}) for link in links}}, '/')
        root = f'http://localhost:{port}'
        self.assertEqual([p['url'] for p in result['pages']], [f'{root}/', f'{root}/impressum/', f'{root}/unser-team/', f'{root}/kontakt/'])

    def test_legal_notice_team_about_and_contact_pages_are_named_in_the_languages_the_contact_crawler_reads(self):
        site = 'https://firma.example'
        named = ['/imprint/', '/legal-notice/', '/mentions-legales/', '/mentions-l%C3%A9gales/', '/aviso-legal/', '/note-legali/',
                 '/colofon/', '/notre-%C3%A9quipe/', '/l%27equipe/', '/nuestro-equipo/', '/ons-team/', '/ansprechpartner/', '/mitarbeiter/',
                 '/who-we-are/', '/leadership/', '/contactez-nous/', '/contacto/', '/contato/', '/contatti/', '/get-in-touch/',
                 '/%C3%BCber-uns/', '/qui-sommes-nous/', '/quienes-somos/', '/sobre-nosotros/', '/chi-siamo/', '/quem-somos/', '/over-ons/',
                 '/اتصل-بنا/', '/من-نحن/', '/فريقنا/']
        not_named = ['/kontaktlinsen/', '/equipos-deportivos/', '/sobre-ruedas/', '/blog/impressum-fuer-blogger/', '/legal/', '/teamwork/']
        self.assertEqual([path for path in named if pages.team_links(f'<a href="{path}">a</a>', site + '/') != [site + path]], [])
        self.assertEqual([path for path in not_named if pages.team_links(f'<a href="{path}">a</a>', site + '/')], [])

    def test_a_listed_page_that_moved_with_its_company_and_is_gone_there_is_read_from_the_new_sites_root(self):
        # The gone page's root is asked on the site that answered it: the listed host can be an older one of the company's own domain.
        home = (FIRST + REST).decode()
        result, _ = read({'old.accounting-firm.example/services/contactus': (301, '', {'Location': 'http://www.accounting-firm.example/services/contactus'}),
                          'old.accounting-firm.example/': (200, '<html><body><p>This site has moved.</p></body></html>', {}),
                          'www.accounting-firm.example/': (200, home, {})}, '/services/contactus', host='old.accounting-firm.example')
        self.assertEqual((result['status'], result['url'], result['pages'][0]), ('read', 'http://www.accounting-firm.example/',
                                                                                 {'url': 'http://www.accounting-firm.example/', 'html': home}))

    def test_a_site_that_moved_to_another_owners_domain_keeps_no_page_and_says_why(self):
        # 2 of the 3 redirect chains past five on the 1,000 list ended on another owner's spam page; a sold or parked domain lands on a
        # domain market's page. Nothing there is the listed company's, so it is not asked.
        log = []
        result, _ = read({'accounting-firm.ca/': (301, '', {'Location': 'http://domain-market.example/landing?d=accounting-firm.ca'}),
                          'domain-market.example/landing': (200, '<html><body><h1>This domain is for sale</h1></body></html>', {})},
                         '/', host='accounting-firm.ca', log=log)
        self.assertEqual(result, {'status': 'moved', 'url': 'http://accounting-firm.ca/', 'pages': []})
        self.assertEqual(log, ['accounting-firm.ca/robots.txt', pages.GAP, 'accounting-firm.ca/'])

    def test_a_site_that_moved_to_its_name_under_another_ending_keeps_no_page_and_one_that_moved_within_its_own_domain_is_read(self):
        # Review of #2564: a same name under another ending is not the listed company's by that alone; 7 of the 1,000 sites moved so.
        home = (FIRST + REST).decode()
        log = []
        result, _ = read({'accounting-firm.co.uk/': (301, '', {'Location': 'http://accounting-firm.com/'}), 'accounting-firm.com/': (200, home, {})},
                         '/', host='accounting-firm.co.uk', log=log)
        self.assertEqual(result, {'status': 'moved', 'url': 'http://accounting-firm.co.uk/', 'pages': []})
        self.assertEqual(log, ['accounting-firm.co.uk/robots.txt', pages.GAP, 'accounting-firm.co.uk/'])
        result, _ = read({'accounting-firm.example/': (301, '', {'Location': 'http://en.accounting-firm.example/'}),
                          'en.accounting-firm.example/': (200, home, {})}, '/', host='accounting-firm.example')
        self.assertEqual(result, {'status': 'read', 'url': 'http://en.accounting-firm.example/',
                                  'pages': [{'url': 'http://en.accounting-firm.example/', 'html': home}]})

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


class Manners(unittest.TestCase):
    """The contact crawler and the search's own crawl send this user agent and obey robots.txt, a request every 2 s to a site."""

    def test_a_site_whose_robots_txt_turns_dazl_away_is_not_asked_for_a_page(self):
        log = []
        robots = 'User-agent: *\nAllow: /\n\nUser-agent: dazl-contact-check\nDisallow: /\n'
        result, port = read({'/robots.txt': text(robots), '/': (200, (FIRST + REST).decode(), {})}, '/', log=log)
        self.assertEqual(result, {'status': 'robots_disallow', 'url': f'http://localhost:{port}/', 'pages': []})
        self.assertEqual(log, [f'localhost:{port}/robots.txt'])

    def test_a_page_robots_txt_keeps_from_every_reader_is_not_asked_and_the_others_are_read(self):
        log = []
        home = (FIRST + REST).decode()
        routes = {'/robots.txt': text('User-agent: *\nDisallow: /our-team/\n'), '/': (200, home, {}), '/our-team/': (200, home, {}),
                  '/contact-us/': (200, CONTACT, {})}
        result, port = read(routes, '/', log=log)
        root = f'localhost:{port}'
        self.assertEqual([p['url'] for p in result['pages']], [f'http://{root}/', f'http://{root}/contact-us/'])
        self.assertNotIn(f'{root}/our-team/', log)

    def test_a_site_whose_robots_txt_fails_on_its_server_is_not_asked_for_a_page(self):
        # A robots.txt that cannot be read is no permission (RFC 9309, 2.3.1.4); a missing one, as every other test serves, is no rule.
        log = []
        result, port = read({'/robots.txt': (503, '<html><body>Service unavailable</body></html>', {}), '/': (200, (FIRST + REST).decode(), {})},
                            '/', log=log)
        self.assertEqual(result, {'status': 'robots_error', 'url': f'http://localhost:{port}/', 'pages': []})
        self.assertEqual(log, [f'localhost:{port}/robots.txt'])

    def test_one_site_is_asked_one_page_at_a_time_two_seconds_apart_or_as_far_apart_as_its_robots_txt_asks(self):
        home = (FIRST + REST).decode()
        routes = {'/': (200, home, {}), '/our-team/': (200, home, {}), '/contact-us/': (200, CONTACT, {})}
        plain, slow, too_slow = [], [], []
        _, port = read(routes, '/', log=plain)
        _, slow_port = read({**routes, '/robots.txt': text('User-agent: *\nCrawl-delay: 5\n')}, '/', log=slow)
        result, too_slow_port = read({**routes, '/robots.txt': text('User-agent: *\nCrawl-delay: 120\n')}, '/', log=too_slow)
        self.assertEqual(plain, [f'localhost:{port}/robots.txt', 2.0, f'localhost:{port}/', 2.0, f'localhost:{port}/our-team/', 2.0,
                                 f'localhost:{port}/contact-us/'])
        self.assertEqual(slow, [f'localhost:{slow_port}/robots.txt', 5.0, f'localhost:{slow_port}/', 5.0, f'localhost:{slow_port}/our-team/',
                                5.0, f'localhost:{slow_port}/contact-us/'])
        # A site that asks for more than a minute between requests is taken as asking not to be read.
        self.assertEqual((result['status'], too_slow), ('robots_delay', [f'localhost:{too_slow_port}/robots.txt']))

    def test_the_longest_matching_rule_wins_for_our_group_and_its_delay_is_read(self):
        robots = pages.Robots('User-agent: *\nDisallow: /\n\nUser-agent: dazl\nAllow: /\nDisallow: /private\nAllow: /private/contact$\n'
                              'Disallow: /*.pdf$\nCrawl-delay: 7\n')
        self.assertEqual([robots.allows(p) for p in ('/', '/kontakt/', '/private/x', '/private/contact', '/private/contact/x', '/a/b.pdf')],
                         [True, True, False, True, False, False])
        self.assertEqual(robots.delay, 7)
        self.assertFalse(pages.Robots('User-agent: *\nDisallow: /\n').allows('/contact'))
        self.assertTrue(pages.Robots('User-agent: otherbot\nDisallow: /\n').allows('/contact'))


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

    def test_an_own_address_written_in_digits_the_client_reads_as_an_address_is_never_asked(self):
        # Review of #2564: full-width digits are not an address to ipaddress but are 127.0.0.1 to the client, which then connects
        # without asking the resolver; a leading zero makes a part octal (012.0.0.1 is 10.0.0.1).
        asked = []

        async def go():
            async with serve({'/': (200, (FIRST + REST).decode(), {})}, asked) as server:
                async with pages.Web() as reader:
                    return [(await pages.read_site(f'http://{host}:{server.port}/', reader.fetch))['status']
                            for host in ('１２７.0.0.1', '127。0。0。1', '012.0.0.1', '127.1')]

        self.assertEqual((asyncio.run(go()), asked), (['not_public'] * 4, []))


class Owners(unittest.TestCase):
    def test_a_hosts_owner_is_its_registrable_domain_by_the_public_suffix_list_private_suffixes_included(self):
        # Review of #2564: the company base's grouping rule took any name of three letters or fewer for a domain ending, so en.abc and
        # en.xyz read as one owner and abc's own en. and www2. hosts as another's; and two sites on one host's suffix are two owners.
        self.assertEqual([pages.registrable(h) for h in ('en.abc.example', 'www2.abc.example', 'shop.example.co.uk', 'bakery-one.github.io',
                                                          'www.bakery-two.github.io', 'github.io')],
                         ['abc.example', 'abc.example', 'example.co.uk', 'bakery-one.github.io', 'bakery-two.github.io', 'github.io'])
        self.assertEqual([pages.same_owner(a, b) for a, b in (('abc.example', 'en.abc.example'), ('abc.example', 'www2.abc.example'),
                                                              ('en.abc.example', 'en.xyz.example'), ('bakery-one.github.io', 'bakery-two.github.io'),
                                                              ('example.co.uk', 'example.com'))],
                         [True, True, False, False, False])


class Pacing(unittest.TestCase):
    def test_two_sites_of_one_domain_read_at_once_are_asked_one_request_at_a_time_a_gap_apart_and_another_domain_is_not_held(self):
        # Review of #2564: each read_site keeps its own requests GAP apart, but two branches' hosts under one chain's domain, read
        # at once, would reach that domain's server together.
        asked = {}

        async def answer(session, url):
            loop = asyncio.get_running_loop()
            asked[url] = [loop.time()]
            await asyncio.sleep(0.05)
            asked[url].append(loop.time())
            return pages.Page(url, 200, 'text/html', (FIRST + REST).decode(), None)

        async def run():
            with mock.patch.object(pages, 'fetch', answer), mock.patch.object(pages, 'GAP', 0.3):
                async with pages.Web() as web:
                    await asyncio.gather(*(web.fetch(u) for u in ('https://north.chain.example/', 'https://south.chain.example/',
                                                                  'https://other.example/')))
        asyncio.run(run())
        (first, second), other = sorted((asked['https://north.chain.example/'], asked['https://south.chain.example/'])), asked['https://other.example/']
        self.assertGreaterEqual(second[0] - first[1], 0.3 - 0.01)
        self.assertLess(other[0] - first[0], 0.05)


class HostileAndHandWritten(unittest.TestCase):
    def test_a_path_that_spells_a_plain_letter_as_an_escape_is_the_same_path(self):
        # Review of #2564 (RFC 9309 2.2.2): /%63ontact is /contact, in the path and in the rule; %2F is not a slash.
        for rule, path in (('/contact', '/%63ontact'), ('/%63ontact', '/contact')):
            self.assertFalse(pages.Robots(f'User-agent: *\nDisallow: {rule}\n').allows(path), (rule, path))
        self.assertTrue(pages.Robots('User-agent: *\nDisallow: /a/b\n').allows('/a%2Fb'))

    def test_a_robots_txt_saved_with_a_byte_order_mark_is_obeyed(self):
        # Windows editors start a file with one; it hid the first line, so the group it opens was read as no rule at all.
        self.assertFalse(pages.Robots('\ufeffUser-agent: *\nDisallow: /\n').allows('/'))

    def test_a_rule_and_a_path_are_compared_percent_encoded_however_each_is_written(self):
        # RFC 9309, 2.2.2. A German site's /über-uns/ is linked raw and ruled encoded, or the other way round.
        for rule in ('/über-uns/', '/%C3%BCber-uns/', '/%c3%bcber-uns/'):
            robots = pages.Robots(f'User-agent: *\nDisallow: {rule}\n')
            self.assertEqual([robots.allows(p) for p in ('/über-uns/', '/%C3%BCber-uns/', '/%c3%bcber-uns/', '/kontakt/')],
                             [False, False, False, True], rule)

    def test_a_rule_of_many_wildcards_is_answered_at_once(self):
        # As a regular expression it backtracked for minutes, holding every other site's read.
        code = ('import company_pages as p\n'
                'assert p.Robots("User-agent: *\\nDisallow: /" + "*a" * 12 + "*b\\n").allows("/" + "a" * 200)\n')
        subprocess.run([sys.executable, '-c', code], check=True, timeout=10, cwd=Path(__file__).resolve().parent)

    def test_a_site_that_rate_limits_its_robots_txt_is_not_asked_for_a_page(self):
        # 429 is a 4xx that says slow down, not that there is no file.
        log = []
        result, port = read({'/robots.txt': (429, 'Too many requests', {}), '/': (200, (FIRST + REST).decode(), {})}, '/', log=log)
        self.assertEqual((result['status'], log), ('robots_error', [f'localhost:{port}/robots.txt']))

    def test_a_charset_that_is_not_a_web_charset_is_not_used(self):
        # Python decodes punycode in time that grows with the square of the page's length, and idna only strictly.
        raw = 'Bäckerei-abc'.encode()
        self.assertEqual([pages.decode(raw, name) for name in ('punycode', 'idna', 'undefined')], ['Bäckerei-abc'] * 3)

    def test_links_written_without_quotes_with_spaces_or_with_character_references_are_read(self):
        # HTML minifiers drop the quotes; some site builders write an umlaut as a character reference.
        site = 'https://firma.example'
        for tag, path in (('<a href=/impressum/>a</a>', '/impressum/'), ('<a HREF = "/kontakt/">a</a>', '/kontakt/'),
                          ('<a href="/&#252;ber-uns/">a</a>', '/über-uns/'), ("<a href='/contact/#form'>a</a>", '/contact/')):
            self.assertEqual(pages.team_links(tag, site + '/'), [site + path], tag)


    def test_a_listed_website_that_is_no_address_says_so_instead_of_ending_the_run(self):
        # The list's websites are as their sources wrote them; one unclosed bracket raised out of read_site.
        result, _ = read({}, '', scheme='', host='[accounting-firm.example')
        self.assertEqual(result, {'status': 'no_address', 'url': 'https://[accounting-firm.example', 'pages': []})

    def test_a_site_that_says_too_many_requests_is_not_asked_for_another_page(self):
        log = []
        home = (FIRST + REST).decode()
        result, port = read({'/': (200, home, {}), '/our-team/': (429, 'Too many requests', {}), '/contact-us/': (200, CONTACT, {})},
                            '/', log=log)
        self.assertEqual((result['status'], len(result['pages'])), ('read', 1))
        self.assertNotIn(f'localhost:{port}/contact-us/', log)


class Keeping(unittest.TestCase):
    def test_the_cache_gives_back_each_page_as_sent_with_its_links_structured_data_and_protected_address(self):
        # On-page email reading needs what a text conversion drops: mailto and tel links, JSON-LD and Cloudflare-protected addresses.
        site = {'status': 'read', 'url': 'https://www.physio-clinic.example/',
                'pages': [{'url': 'https://www.physio-clinic.example/contact-us/', 'html': CONTACT}]}
        with tempfile.TemporaryDirectory() as folder:
            pages.Cache(Path(folder) / 'pages.sqlite').put('physio-clinic.example', site, 1798050000)
            again = pages.Cache(Path(folder) / 'pages.sqlite').get('physio-clinic.example')
        self.assertEqual(again, {**site, 'read_at': 1798050000})

    def test_the_cache_gives_a_sites_pages_with_the_time_they_were_read_on_any_thread_and_none_for_a_site_it_never_read(self):
        # What the company base reads a list row's site contacts from (ops/company_base.py Base(pages=...)).
        site = {'status': 'read', 'url': 'https://www.physio-clinic.example/',
                'pages': [{'url': 'https://www.physio-clinic.example/contact-us/', 'html': CONTACT}]}
        with tempfile.TemporaryDirectory() as folder:
            cache = pages.Cache(Path(folder) / 'pages.sqlite')
            cache.put('physio-clinic.example', site, 1798050000)
            got = []  # read on another thread than the one that opened it, as the company base's answering threads do
            reader = threading.Thread(target=lambda: got.extend(cache.pages(h) for h in ('physio-clinic.example', 'unknown.example')))
            reader.start()
            reader.join()
        self.assertEqual(got, [[{'url': 'https://www.physio-clinic.example/contact-us/', 'html': CONTACT, 'read_at': 1798050000}], []])

    def test_the_cache_file_is_readable_and_writable_by_its_owner_only_and_one_made_before_is_made_so(self):
        # Review of #2564: its pages name a company's people and their addresses, on a host other services share. A cache made before
        # this rule was readable by every account there.
        umask = os.umask(0o022)
        try:
            with tempfile.TemporaryDirectory() as folder:
                new, old = Path(folder) / 'pages.sqlite', Path(folder) / 'older.sqlite'
                old.touch(0o644)
                for path in (new, old):
                    pages.Cache(path).put('physio-clinic.example', {'status': 'read', 'url': 'https://www.physio-clinic.example/',
                                                                    'pages': [{'url': 'https://www.physio-clinic.example/', 'html': CONTACT}]}, 1798050000)
                self.assertEqual([stat.S_IMODE(path.stat().st_mode) for path in (new, old)], [0o600, 0o600])
        finally:
            os.umask(umask)


if __name__ == '__main__':
    unittest.main()

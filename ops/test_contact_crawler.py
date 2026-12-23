"""The contact crawler (#2550 design step 2): what it keeps from a company's own pages, and how politely and safely it reads them.

The pages below keep the markup of real company pages read on 2026-12-23 (a German manufacturer's Impressum, a German electrician's
team page, a Dubai law firm's team page, an English hotel's contact page behind Cloudflare, a Canadian clinic's home page). Every
company, person, address, email and phone number in them is replaced (the public repo holds no person's details).
"""
import asyncio
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path

import contact_crawler as crawler

# A German manufacturer's Impressum: the company's own part first, then the web designer's credit with its owner.
IMPRESSUM = """<html><head><title>Impressum | Beispiel Metall</title></head><body>
<nav><a href="/">Start</a><a href="/kontakt/">KONTAKT</a></nav>
<div class="et_pb_text_inner"><h1>Impressum</h1>
<p>Angaben gemäß § 5 TMG</p>
<p>Beispiel Metall GmbH<br />Werkstraße 5<br />98000 Musterstadt</p>
<p>Handelsregister: HRB 500000<br />Registergericht: Amtsgericht Musterstadt</p>
<p><strong>Vertreten durch:</strong><br />Bernd Muster</p>
<h2>Kontakt</h2>
<p>Telefon: +49 (0) 3600 / 46 77 – 0<br />Telefax: +49 (0) 3600 / 46 77 – 22<br />E-Mail: info@beispiel-metall.example</p>
<h2>Aufsichtsbehörde</h2><p>Handwerkskammer Musterland<br />http://www.hwk-musterland.example/</p>
<h2>Konzeption, Gestaltung und Realisierung</h2>
<p>Konzeption und Gestaltung<br />Agentur Pixel, Musterstadt, www.agentur-pixel.example<br />Inhaberin: Carla Grafik</p>
</div>
<script>var support = "help@vendor.example";</script>
</body></html>"""

# A German electrician's team page (WordPress with Elementor): a figure per person, name in bold, then trade and role.
TEAM = """<html><body><h2>Unser Team</h2>
<div class="elementor-widget-container"><figure class="wp-caption"><img src="/wp-content/uploads/MG_9446.jpg" alt="" />
<figcaption class="widget-image-caption wp-caption-text"><b>Thomas Beispiel</b> <br>Elektromeister<br>Geschäftsführer seit 1991</figcaption>
</figure></div>
<div class="elementor-widget-container"><figure class="wp-caption"><img src="/wp-content/uploads/MG_9450.jpg" alt="" />
<figcaption class="widget-image-caption wp-caption-text"><b>Heike Beispiel</b> <br>Buchhaltung</figcaption></figure></div>
<div class="elementor-widget-container"><h3>Kontakt Aufnehmen</h3><p>Geschäftsführung</p></div>
</body></html>"""

# A Dubai law firm's team page (WordPress team-member widget): a heading for the name and a description for the role.
LAW_TEAM = """<html><body><h2>Our Team</h2><p>Lawyers &amp; Legal Consultants</p>
<div class="wpr-team-member"><div class="wpr-member-media"><img src="/15.jpg" alt="Sara Example"></div>
<div class="wpr-member-content"><h3 class="wpr-member-name">Sara Example</h3><div class="wpr-member-description">Managing Partner</div>
<div class="wpr-member-btn-wrap"><a class="wpr-member-btn" href="https://lawfirm.example/coming-soon/"><span>Read More</span></a></div></div></div>
<div class="wpr-team-member"><div class="wpr-member-content"><h3 class="wpr-member-name">Omar Sample</h3>
<div class="wpr-member-description">Corporate Lawyer</div></div></div>
<p>Write to <a href="mailto:omar.sample@lawfirm.example">omar.sample@lawfirm.example</a> or <a href="mailto:Office@LawFirm.example?subject=Hi">our office</a>.</p>
<p>Media: press [at] lawfirm [dot] example</p>
</body></html>"""

# An English hotel's contact block: Cloudflare hides the address from scripts, a browser shows it to every visitor.
# The key byte 0x84 encodes "stay@hotel.example" here exactly as Cloudflare's own page script decodes it.
def cloudflare(address, key=0x84):
    return f'{key:02x}' + ''.join(f'{ord(c) ^ key:02x}' for c in address)


HOTEL = f"""<html><body><p><a href="/contact">RESERVATIONS &amp; ENQUIRIES</a></p>
<a class="tel d-block" href="tel:01803 555 225">01803 555 225</a>
<a class="mail" href="/cdn-cgi/l/email-protection#{cloudflare('stay@hotel.example')}"><span class="__cf_email__" data-cfemail="{cloudflare('stay@hotel.example', 0x4c)}">[email&#160;protected]</span></a>
<img src="/img/logo@2x.png" alt="">
<p>Booked through a partner? Write to bookings@partner-agency.example.</p>
</body></html>"""

# A Canadian clinic's home page: its menu and the structured data its site builder writes (the author Person is the web agency).
CLINIC_HOME = """<html><head>
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Person","name":"Pixel Agency","url":"https://clinic.example/author/web/"},
{"@type":"Dentist","name":"Spring Clinic","telephone":"+1 905-555-0199","email":"mailto:frontdesk@clinic.example",
 "founder":{"@type":"Person","name":"Dana Field"},
 "employee":[{"@type":"Person","name":"Lee Hygiene","jobTitle":"Hygienist"},{"@type":"Person","name":"Kim Brook","jobTitle":"Practice Owner"}]}]}</script>
</head><body><nav>
<a href="/site/home">Home</a><a href="/site/clinic-services">Services</a><a href="/site/meet-our-team">Meet Our Team</a>
<a href="/site/contact-us">Contact</a><a href="https://www.clinic.example/site/about-us">About Us</a>
<a href="https://www.clinic.example/site/about-us#history">Our History</a><a href="/site/impressum">Impressum</a>
<a href="https://facebook.example/clinic">Contact us on Facebook</a><a href="http://clinic.example/site/contact-us">Contact</a>
<a href="/blog/2024/05/how-to-keep-your-team-smiling-all-year">Team tips</a><a href="/files/contact-form.pdf">Contact form</a>
<a href="mailto:frontdesk@clinic.example">Email us</a><a href="/site/book?when=today">Book</a>
</nav><footer>Spring Clinic | 12 Main Street</footer></body></html>"""


# What the first 200 real sites read on 2026-12-23 showed (structures kept, names and addresses replaced):
# a contact strip whose phone link and email link touch with no space between their texts (an Alberta contractor's header) ...
STRIP = """<div style="display:flex"><a href="tel:4035550022"><svg aria-hidden="true"><path d="M6.6"></path></svg>(403) 555-0022</a><a
href="mailto:office@erosion.example"><svg aria-hidden="true"><path d="M3 5h18"></path></svg>office@erosion.example</a></div>
<div><h4>Email</h4><a href="mailto:contact@limo.example">contact@limo.example</a><a href="mailto:corporate@limo-group.example">corporate@limo-group.example</a></div>
<form><label>Your email</label><p class="hint">e.g. name@example.com</p></form>"""
# ... a German wholesaler's menu, where a two-word item is followed by a "Partner" item ...
MENU = """<ul class="awb-menu__main-ul"><li id="menu-item-1320" class="menu-item"><a href="https://www.wein.example/bewerbung.html"><span
class="menu-text">Offene Stellen</span></a></li><li id="menu-item-1133" class="menu-item"><a href="https://www.wein.example/partner.html"><span
class="menu-text">Partner</span></a></li></ul>"""
# ... a clinic whose mailbox is named after its practice, printed beside the practice's name ...
PRACTICE = """<header><h1>Inner Strength Physical Therapy</h1></header><footer><p>Inner Strength Physical Therapy | 100 Main Street</p>
<p><a href="mailto:innerstrength@pt.example">innerstrength@pt.example</a></p></footer>"""
# ... and an Irish law firm's staff list, one person a line with the role after a dash.
STAFF = """<div class="staff"><p>Aidan Kelly</p><p>Brenda McExample – Secretarial Manager</p><p>Partner since 2009</p></div>"""
# What the 10,000-company proof showed next: a tax firm's heading broken over two lines, a shipping firm's section headings ...
HEADINGS = """<section><h2>Your Trusted</h2><h3>Tax Partner</h3><p>Year Round</p></section>
<section><h3>Rail Freight</h3><p>Ride the rails to smarter logistics with our cost-effective rail freight solutions, a balance between
speed and savings.</p><h3>CEO Message</h3></section>"""
# ... customers' testimonials on a software firm's and a sign maker's home pages, each signed by someone at the customer's firm ...
TESTIMONIALS = """<blockquote><p>We have relied on their email security for twenty years.</p><p>Peter Sample, CFO, Partner, and Support
Engineer,</p><p>Other Technologies</p></blockquote><div class="temoignage"><p>Michel Exemple</p><p>Président à Autre Enseigne North
America et XYZ</p><p>Du travail très bien fait.</p></div>"""
# ... an event agency's legal notice, its owner's title and name on one line under the agency's name ...
AGENCY = """<h1>Impressum</h1><p>Angaben gemäß § 5 TMG</p><p>Eventagentur Beispielfeier</p><p>Inhaberin Erika Muster</p>
<p>Musterstr. 20</p>"""
# ... a studio whose logo heading breaks its name after two name particles ...
LOGO = """<header><h1>De La<br>Mer Studio</h1></header><footer><a href="mailto:hello@delamer.example">hello@delamer.example</a></footer>"""
# ... and a dental practice's team page that opens with a card for the practice itself.
DENTAL_TEAM = """<div class="team"><h3>Beispiel Dental Care</h3><p>Practice Owner</p></div>
<div class="team"><h3>Angela Sample</h3><p>Practice Manager</p></div>"""


def people(contacts):
    return sorted((p['name'], p.get('role'), p.get('email')) for p in contacts['people'])


class Pages(unittest.TestCase):
    def test_a_legal_notice_gives_its_representative_email_and_phone_but_not_the_designers_owner(self):
        got = crawler.read_page(IMPRESSUM, 'https://beispiel-metall.example/impressum/', 'beispiel-metall.example')
        self.assertEqual(people(got), [('Bernd Muster', 'Vertreten durch', None)])
        self.assertEqual([(e['address'], e['own']) for e in got['emails']], [('info@beispiel-metall.example', True)])
        self.assertEqual([p['number'] for p in got['phones']], ['+49 (0) 3600 / 46 77 – 0'])
        self.assertEqual({c['page'] for c in got['emails'] + got['phones'] + got['people']}, {'https://beispiel-metall.example/impressum/'})

    def test_a_team_card_gives_the_person_whose_role_is_a_leadership_role_only(self):
        got = crawler.read_page(TEAM, 'https://elektro.example/unser-team/', 'elektro.example')
        self.assertEqual(people(got), [('Thomas Beispiel', 'Geschäftsführer seit 1991', None)])

    def test_a_named_mailbox_ties_to_its_person_and_role_inboxes_and_hidden_forms_are_read_as_published(self):
        got = crawler.read_page(LAW_TEAM, 'https://lawfirm.example/our-team/', 'lawfirm.example')
        self.assertEqual(people(got), [('Omar Sample', None, 'omar.sample@lawfirm.example'), ('Sara Example', 'Managing Partner', None)])
        self.assertEqual(sorted((e['address'], e['own']) for e in got['emails']),
                         [('office@lawfirm.example', True), ('omar.sample@lawfirm.example', True), ('press@lawfirm.example', True)])

    def test_a_cloudflare_protected_address_is_read_and_another_firms_address_is_kept_as_not_its_own(self):
        got = crawler.read_page(HOTEL, 'https://hotel.example/contact', 'hotel.example')
        self.assertEqual(sorted((e['address'], e['own']) for e in got['emails']),
                         [('bookings@partner-agency.example', False), ('stay@hotel.example', True)])
        self.assertEqual([(p['number'], p['dial']) for p in got['phones']], [('01803 555 225', '01803555225')])

    def test_texts_that_touch_are_read_as_two_addresses_and_a_placeholder_is_not_an_address(self):
        got = crawler.read_page(STRIP, 'https://www.erosion.example/', 'erosion.example')
        self.assertEqual(sorted((e['address'], e['own']) for e in got['emails']),
                         [('contact@limo.example', False), ('corporate@limo-group.example', False), ('office@erosion.example', True)])
        self.assertEqual([p['dial'] for p in got['phones']], ['4035550022'])

    def test_a_menu_a_practice_name_and_another_persons_line_are_not_taken_for_people(self):
        self.assertEqual(people(crawler.read_page(MENU, 'https://www.wein.example/', 'wein.example')), [])
        self.assertEqual(people(crawler.read_page(PRACTICE, 'https://pt.example/', 'pt.example')), [])
        self.assertEqual(people(crawler.read_page(STAFF, 'https://law.example/staff', 'law.example')), [('Brenda McExample', 'Secretarial Manager', None)])

    def test_headings_testimonials_from_other_firms_and_the_companys_own_name_are_not_taken_for_its_people_but_a_title_before_a_name_is(self):
        self.assertEqual(people(crawler.read_page(HEADINGS, 'https://taxes.example/', 'taxes.example')), [])
        self.assertEqual(people(crawler.read_page(TESTIMONIALS, 'https://mailsecurity.example/', 'mailsecurity.example')), [])
        self.assertEqual(people(crawler.read_page(AGENCY, 'https://beispielfeier.example/impressum', 'beispielfeier.example')),
                         [('Erika Muster', 'Inhaberin', None)])
        self.assertEqual(people(crawler.read_page(DENTAL_TEAM, 'https://beispieldentalcare.example/about/our-team/', 'beispieldentalcare.example')),
                         [('Angela Sample', 'Practice Manager', None)])

    def test_a_line_of_name_particles_alone_is_no_person_and_the_pages_own_email_is_still_read(self):
        got = crawler.read_page(LOGO, 'https://delamer.example/', 'delamer.example')
        self.assertEqual(([(e['address'], e['own']) for e in got['emails']], people(got)), ([('hello@delamer.example', True)], []))

    def test_structured_data_gives_phone_email_and_leaders_but_not_its_author_or_staff_without_a_leading_role(self):
        got = crawler.read_page(CLINIC_HOME, 'https://www.clinic.example/', 'clinic.example')
        self.assertEqual(people(got), [('Dana Field', 'founder', None), ('Kim Brook', 'Practice Owner', None)])
        self.assertEqual([e['address'] for e in got['emails']], ['frontdesk@clinic.example'])
        self.assertEqual([p['dial'] for p in got['phones']], ['+19055550199'])

    def test_the_pages_read_after_the_home_page_are_its_own_legal_contact_team_and_about_pages(self):
        self.assertEqual(crawler.choose_pages(CLINIC_HOME, 'https://www.clinic.example/'), [
            'https://www.clinic.example/site/impressum', 'https://www.clinic.example/site/contact-us',
            'https://www.clinic.example/site/meet-our-team', 'https://www.clinic.example/site/about-us'])


class RobotsRules(unittest.TestCase):
    def test_the_longest_matching_rule_wins_for_our_group_and_its_delay_is_read(self):
        robots = crawler.Robots('User-agent: *\nDisallow: /\n\nUser-agent: dazl\nAllow: /\nDisallow: /private\nAllow: /private/contact$\n'
                                'Disallow: /*.pdf$\nCrawl-delay: 7\n')
        self.assertEqual([robots.allows(p) for p in ('/', '/kontakt/', '/private/x', '/private/contact', '/private/contact/x', '/a/b.pdf')],
                         [True, True, False, True, False, False])
        self.assertEqual(robots.delay, 7)
        self.assertFalse(crawler.Robots('User-agent: *\nDisallow: /\n').allows('/contact'))
        self.assertTrue(crawler.Robots('User-agent: otherbot\nDisallow: /\n').allows('/contact'))


class Response:
    def __init__(self, status, body='', type='text/html', location=None):
        self.status, self.body, self.type, self.location = status, body, type, location


class Site:
    """A website served from memory. Records every address asked for and the clock time of each ask."""

    def __init__(self, pages):
        self.pages, self.asked, self.now = pages, [], 0.0

    async def fetch(self, url):
        self.asked.append((url, self.now))
        answer = self.pages.get(url)
        if isinstance(answer, Exception):
            raise answer
        return answer or Response(404, 'not here')

    async def sleep(self, seconds):
        self.now += seconds


HOME = '<html><body><a href="/impressum/">Impressum</a><a href="/kontakt/">Kontakt</a><a href="/private/team/">Team</a></body></html>'


class Reading(unittest.TestCase):
    def read(self, pages, website='https://beispiel-metall.example/'):
        site = Site(pages)
        result = asyncio.run(crawler.read_site('beispiel-metall.example', website, site.fetch, site.sleep))
        return result, site

    def test_a_site_is_read_over_https_two_seconds_apart_and_robots_txt_keeps_its_private_pages_unread(self):
        root = 'https://www.beispiel-metall.example'
        result, site = self.read({f'{root}/robots.txt': Response(200, 'User-agent: *\nDisallow: /private/\n', 'text/plain'),
                                  f'{root}/': Response(200, HOME), f'{root}/impressum/': Response(200, IMPRESSUM),
                                  f'{root}/kontakt/': Response(301, location=f'{root}/kontakt/neu/'),
                                  f'{root}/kontakt/neu/': Response(200, '<p>Schreiben Sie an <a href="mailto:anfrage@beispiel-metall.example">uns</a></p>')},
                                 website='http://www.beispiel-metall.example/start.html')
        self.assertEqual([url for url, _ in site.asked], [f'{root}/robots.txt', f'{root}/', f'{root}/impressum/', f'{root}/kontakt/', f'{root}/kontakt/neu/'])
        times = [t for _, t in site.asked]
        self.assertTrue(all(b - a >= crawler.GAP for a, b in zip(times, times[1:])), times)
        self.assertEqual((result['status'], result['pages']), ('read', 3))
        self.assertEqual(sorted(e['address'] for e in result['contacts']['emails']), ['anfrage@beispiel-metall.example', 'info@beispiel-metall.example'])
        self.assertEqual(people(result['contacts']), [('Bernd Muster', 'Vertreten durch', None)])

    def test_robots_txt_that_refuses_us_or_cannot_be_read_stops_the_site_and_one_that_is_missing_does_not(self):
        root = 'https://beispiel-metall.example'
        for answer, status in ((Response(200, 'User-agent: *\nDisallow: /\n', 'text/plain'), 'robots_disallow'),
                               (Response(503, 'busy'), 'robots_error'), (crawler.FetchError('unreachable'), 'unreachable'),
                               (Response(200, '', 'application/octet-stream'), 'robots_error')):
            result, site = self.read({f'{root}/robots.txt': answer, f'{root}/': Response(200, HOME)})
            self.assertEqual((result['status'], [u for u, _ in site.asked]), (status, [f'{root}/robots.txt']))
        result, _ = self.read({f'{root}/': Response(200, IMPRESSUM)})
        self.assertEqual(result['status'], 'read')

    def test_a_redirect_to_plain_http_is_not_followed_and_a_robots_delay_is_kept(self):
        root = 'https://beispiel-metall.example'
        result, site = self.read({f'{root}/robots.txt': Response(200, 'User-agent: *\nCrawl-delay: 5\n', 'text/plain'),
                                  f'{root}/': Response(200, HOME), f'{root}/impressum/': Response(302, location='http://beispiel-metall.example/impressum/')})
        self.assertNotIn('http://beispiel-metall.example/impressum/', [u for u, _ in site.asked])
        self.assertEqual(site.asked[1][1] - site.asked[0][1], 5)
        self.assertEqual(result['status'], 'read')

    def test_a_home_page_that_moves_to_another_owners_website_gives_no_contacts_and_one_that_moves_to_its_own_does(self):
        root = 'https://beispiel-metall.example'
        landing = 'https://domain-market.example/buy?d=beispiel-metall.example'
        result, site = self.read({f'{root}/': Response(301, location=landing), 'https://domain-market.example/robots.txt': Response(200, '', 'text/plain'),
                                  landing: Response(200, '<p>sales@domain-market.example</p><a href="/contact">Contact</a>')})
        self.assertEqual((result['status'], result['final_host'], result['contacts']), ('moved', 'domain-market.example', None))
        self.assertEqual([u for u, _ in site.asked], [f'{root}/robots.txt', f'{root}/'])
        result, _ = self.read({f'{root}/': Response(301, location='https://www.beispiel-metall.co.example/'),
                               'https://www.beispiel-metall.co.example/': Response(200, '<p>info@beispiel-metall.co.example, Tel. 0361 555 0100</p>')})
        self.assertEqual((result['status'], result['final_host']), ('read', 'beispiel-metall.co.example'))
        self.assertEqual([(e['address'], e['own']) for e in result['contacts']['emails']], [('info@beispiel-metall.co.example', True)])
        self.assertEqual([p['dial'] for p in result['contacts']['phones']], ['03615550100'])


class Safety(unittest.TestCase):
    def test_a_website_on_this_computers_own_addresses_is_never_asked(self):
        from aiohttp import web
        from aiohttp.test_utils import TestServer

        seen = []

        async def handler(request):
            seen.append(request.path)
            return web.Response(text='<a href="mailto:secret@internal.example">x</a>', content_type='text/html')

        async def go():
            app = web.Application()
            app.router.add_get('/{tail:.*}', handler)
            async with TestServer(app, host='127.0.0.1') as server:
                async with crawler.Web() as web_reader:
                    out = []
                    for website in (f'https://localhost:{server.port}/', f'https://127.0.0.1:{server.port}/', f'http://localhost:{server.port}/'):
                        try:
                            await web_reader.fetch(website)
                            out.append('fetched')
                        except crawler.FetchError as error:
                            out.append(error.kind)
                    return out

        self.assertEqual(asyncio.run(go()), ['not_public', 'not_public', 'not_https'])
        self.assertEqual(seen, [])


class Storing(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.db = Path(self.folder.name) / 'contacts.sqlite'

    def tearDown(self):
        self.folder.cleanup()

    def test_a_crawl_that_stops_goes_on_where_it_stopped_and_reads_no_site_twice(self):
        pages = {f'https://site{i}.example/': Response(200, f'<p>info@site{i}.example</p>') for i in range(4)}
        site = Site(pages)
        sites = [(f'site{i}.example', f'https://site{i}.example/') for i in range(4)]
        first = asyncio.run(crawler.crawl(sites[:2], crawler.Store(self.db), site.fetch, sleep=site.sleep, floor=0))
        second = asyncio.run(crawler.crawl(sites, crawler.Store(self.db), site.fetch, sleep=site.sleep, floor=0))
        self.assertEqual((first['read'], second['read'], second['skipped']), (2, 2, 2))
        homes = [u for u, _ in site.asked if not u.endswith('robots.txt')]
        self.assertEqual(sorted(homes), sorted(pages))
        with sqlite3.connect(self.db) as c:
            stored = dict(c.execute('select host, contacts from sites').fetchall())
        self.assertEqual(json.loads(stored['site3.example'])['emails'][0]['address'], 'info@site3.example')

    def test_a_crawl_does_not_start_when_the_disk_is_below_the_floor_the_company_base_refresh_needs(self):
        site = Site({'https://site0.example/': Response(200, '<p>info@site0.example</p>')})
        free = __import__('shutil').disk_usage(self.folder.name).free
        with self.assertRaises(crawler.DiskLow):
            asyncio.run(crawler.crawl([('site0.example', 'https://site0.example/')], crawler.Store(self.db), site.fetch, sleep=site.sleep, floor=free + 10**12))
        self.assertEqual(site.asked, [])
        self.assertGreaterEqual(crawler.FREE_FLOOR, __import__('company_base').COPY_FREE_BYTES)

    def test_the_report_counts_companies_reached_with_an_own_email_a_named_person_and_disk_per_million(self):
        store = crawler.Store(self.db)
        store.sample([('a.example', 'https://a.example/', 'DE', True), ('b.example', 'https://b.example/', 'DE', False),
                      ('c.example', 'https://c.example/', 'GB', False), ('d.example', 'https://d.example/', 'GB', True)])
        email = {'address': 'info@a.example', 'own': True, 'page': 'https://a.example/'}
        person = {'name': 'Bernd Muster', 'role': 'Inhaber', 'page': 'https://a.example/impressum'}
        store.save('a.example', {'status': 'read', 'pages': 3, 'final_host': None, 'contacts': {'emails': [email], 'phones': [], 'people': [person]}}, 1000)
        store.save('b.example', {'status': 'read', 'pages': 1, 'final_host': None,
                                 'contacts': {'emails': [{**email, 'address': 'x@other.example', 'own': False}], 'phones': [], 'people': []}}, 1100)
        store.save('c.example', {'status': 'robots_error', 'pages': 0, 'final_host': None, 'contacts': None}, 1200)
        store.run(started=1000, ended=1000 + 1800, sites=3, concurrency=8)
        got = crawler.report(store)
        self.assertEqual((got['companies'], got['crawled'], got['read']), (4, 3, 2))
        self.assertEqual((got['with_own_email'], got['with_any_email'], got['with_person'], got['with_listed_email']), (1, 2, 1, 2))
        self.assertEqual(got['companies_per_hour'], 6.0)
        self.assertEqual(got['countries']['DE']['with_own_email'], 1)
        self.assertEqual(got['countries']['GB']['crawled'], 1)
        self.assertEqual(got['statuses'], {'read': 2, 'robots_error': 1})
        self.assertEqual(got['bytes_per_million'], round(os.path.getsize(self.db) / 3 * 1_000_000))


if __name__ == '__main__':
    unittest.main()

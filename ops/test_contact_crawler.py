"""The contact crawler (#2550 design step 2): what it keeps from a company's own pages, read from the page cache of
ops/company_pages.py (which reads the sites, and whose tests own how politely and safely).

The pages below keep the markup of real company pages read on 2026-12-23 (a German manufacturer's Impressum, a German electrician's
team page, a Dubai law firm's team page, an English hotel's contact page behind Cloudflare, a Canadian clinic's home page). Every
company, person, address, email and phone number in them is replaced (the public repo holds no person's details).
"""
import json
import os
import tempfile
import unittest
from unittest import mock
from pathlib import Path

import company_pages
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

# A theme's popup kept in a <template>, which a browser shows only once a script copies it into the page: here it never is.
POPUP = f"""<template id="tmpl-contact-popup"><div class="popup"><a href="mailto:old-desk@clinic.example">Write to us</a>
<a href="tel:+19055550100">Call us</a><span class="__cf_email__" data-cfemail="{cloudflare('old-desk@clinic.example')}">[email&#160;protected]</span>
</div></template><p><a href="mailto:frontdesk@clinic.example">frontdesk@clinic.example</a> <a href="tel:+19055550199">905-555-0199</a></p>"""
# A law firm's contact page, which gives the managing partner's own mailbox that its team page (LAW_TEAM) does not.
LAW_CONTACT = """<div class="contact"><p>Sara Example</p><p><a href="mailto:sara.example@lawfirm.example">sara.example@lawfirm.example</a></p></div>"""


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


class Owners(unittest.TestCase):
    def test_markup_a_visitor_is_never_shown_gives_no_address_or_phone(self):
        # Review of #2564: a link in hidden markup was read as published.
        got = crawler.read_page(POPUP, 'https://clinic.example/contact/', 'clinic.example')
        self.assertEqual(([e['address'] for e in got['emails']], [p['dial'] for p in got['phones']]), (['frontdesk@clinic.example'], ['+19055550199']))

    def test_structured_data_nested_past_what_can_be_parsed_costs_that_block_only(self):
        # Review of #2564: the parser's RecursionError ended the whole run on one hostile or broken page.
        page = '<script type="application/ld+json">' + '[' * 100_000 + ']' * 100_000 + '</script><p>info@clinic.example</p>'
        got = crawler.read_page(page, 'https://clinic.example/', 'clinic.example')
        self.assertEqual([e['address'] for e in got['emails']], ['info@clinic.example'])

    def test_structured_data_inside_markup_a_visitor_is_never_shown_gives_nothing(self):
        # Review of #2564: a script of structured data inside a template was read as published.
        page = ('<template><script type="application/ld+json">{"email":"old@clinic.example","telephone":"+1 905-555-0100"}</script>'
                '</template><p>info@clinic.example</p>')
        got = crawler.read_page(page, 'https://clinic.example/', 'clinic.example')
        self.assertEqual(([e['address'] for e in got['emails']], got['phones']), (['info@clinic.example'], []))

    def test_a_company_whose_website_is_a_language_host_under_a_short_name_owns_the_addresses_at_that_name(self):
        # Review of #2564: a name of three letters or fewer was taken for a domain ending, so en.kmv's own info@kmv was another's.
        got = crawler.read_page(IMPRESSUM.replace('beispiel-metall.example', 'kmv.example'), 'https://en.kmv.example/impressum/', 'en.kmv.example')
        self.assertEqual([(e['address'], e['own']) for e in got['emails']], [('info@kmv.example', True)])

    def test_a_persons_role_and_own_mailbox_on_two_pages_are_both_kept_each_with_the_page_that_shows_it(self):
        # Review of #2564: the second page's record of the same person was dropped, and with it the mailbox only it publishes.
        got = crawler.read_cached('lawfirm.example', [{'url': 'https://lawfirm.example/our-team/', 'html': LAW_TEAM},
                                                      {'url': 'https://lawfirm.example/contact/', 'html': LAW_CONTACT}])
        self.assertEqual([(p['name'], p['role'], p['email'], p['page']) for p in got['people'] if p['name'] == 'Sara Example'],
                         [('Sara Example', 'Managing Partner', None, 'https://lawfirm.example/our-team/'),
                          ('Sara Example', None, 'sara.example@lawfirm.example', 'https://lawfirm.example/contact/')])

    def test_only_an_address_the_page_prints_whole_is_taken_never_the_tail_of_a_longer_or_accented_one(self):
        # Review of #2564: an overlong local part, or one with a letter the pattern does not take, lost its start and the rest was kept.
        page = '<p>' + 'a' * 65 + '@clinic.example</p><p>rené.dupont@clinic.example</p><p>o\'brien@clinic.example</p><p>邮箱info@clinic.example</p>'
        got = crawler.read_page(page, 'https://clinic.example/', 'clinic.example')
        self.assertEqual([e['address'] for e in got['emails']], ['info@clinic.example'])

    def test_a_page_that_prints_thousands_of_contacts_gives_a_companys_row_no_more_than_twenty_of_each(self):
        # Review of #2589: every one was sent for each of up to 400 rows of a list.
        page = ''.join(f'<p><a href="mailto:a{i}@clinic.example">a</a><a href="tel:+1555{i:07d}">t</a></p>' for i in range(3000))
        got = crawler.site_contacts('clinic.example', [{'url': 'https://clinic.example/', 'html': page, 'read_at': 1798050000}])
        self.assertEqual((len(got['emails']), len(got['phones'])), (20, 20))


class Cached(unittest.TestCase):
    """Contacts read from the page cache: each site's pages as company_pages.read_site kept them, with the time they were read."""

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.path = Path(self.folder.name) / 'pages.sqlite'
        cache = company_pages.Cache(self.path)
        cache.put('lawfirm.example', {'status': 'read', 'url': 'https://lawfirm.example/', 'pages': [
            {'url': 'https://lawfirm.example/', 'html': '<p>Lawyers and legal consultants</p>'},
            {'url': 'https://lawfirm.example/our-team/', 'html': LAW_TEAM}]}, 1798050000)
        cache.put('beispiel-metall.example', {'status': 'read', 'url': 'https://www.beispiel-metall.example/', 'pages': [
            {'url': 'https://www.beispiel-metall.example/impressum/', 'html': IMPRESSUM}]}, 1798053600)
        cache.put('erosion.example', {'status': 'read', 'url': 'https://www.erosion.example/', 'pages': [
            {'url': 'https://www.erosion.example/', 'html': STRIP}]}, 1798057200)
        cache.put('closed.example', {'status': 'robots_disallow', 'url': 'https://closed.example/', 'pages': []}, 1798060800)

    def tearDown(self):
        self.folder.cleanup()

    def test_the_contacts_file_gives_each_address_at_the_companys_own_domain_with_its_person_page_and_read_time(self):
        # #2550: "Your contact output can feed scripts/email-quality.mts (PR #2555) as JSONL with email, website, person, source and
        # seen_at." A web designer's or another firm's address on a company's page is not that company's, so it is not in the file.
        out = Path(self.folder.name) / 'contacts.jsonl'
        crawler.main(['contacts', '--cache', str(self.path), '--out', str(out)])
        lines = [json.loads(line) for line in out.read_text().splitlines()]
        team = 'https://lawfirm.example/our-team/'
        self.assertEqual(sorted(lines, key=lambda line: line['email']), [
            {'email': 'info@beispiel-metall.example', 'website': 'https://www.beispiel-metall.example/', 'person': None,
             'source': 'https://www.beispiel-metall.example/impressum/', 'seen_at': 1798053600},
            {'email': 'office@erosion.example', 'website': 'https://www.erosion.example/', 'person': None,
             'source': 'https://www.erosion.example/', 'seen_at': 1798057200},
            {'email': 'office@lawfirm.example', 'website': 'https://lawfirm.example/', 'person': None, 'source': team, 'seen_at': 1798050000},
            {'email': 'omar.sample@lawfirm.example', 'website': 'https://lawfirm.example/', 'person': 'Omar Sample', 'source': team,
             'seen_at': 1798050000},
            {'email': 'press@lawfirm.example', 'website': 'https://lawfirm.example/', 'person': None, 'source': team, 'seen_at': 1798050000}])

    def test_a_contacts_file_that_others_could_already_read_is_narrowed_to_its_owner(self):
        out = Path(self.folder.name) / 'contacts.jsonl'
        out.write_text('')
        out.chmod(0o644)
        crawler.main(['contacts', '--cache', str(self.path), '--out', str(out)])
        self.assertEqual(out.stat().st_mode & 0o777, 0o600)

    def test_a_cache_is_read_one_site_at_a_time_never_all_its_pages_at_once(self):
        # Review of #2564: every site's pages were opened before the first was looked at, so memory grew with the whole cache.
        opened = []
        with mock.patch.object(company_pages, 'site', lambda row: opened.append(row)):
            next(iter(company_pages.Cache(self.path).sites()))
        self.assertEqual(len(opened), 1)

    def test_the_report_counts_the_sites_read_with_an_own_email_a_named_person_and_a_phone(self):
        got = crawler.report(company_pages.Cache(self.path))
        self.assertEqual(got['statuses'], {'read': 3, 'robots_disallow': 1})
        self.assertEqual((got['sites'], got['read'], got['with_own_email'], got['with_any_email'], got['with_person'], got['with_person_email'],
                          got['with_phone']), (4, 3, 3, 3, 2, 1, 2))
        self.assertEqual(got['bytes_per_million'], round(os.path.getsize(self.path) / 4 * 1_000_000))


if __name__ == '__main__':
    unittest.main()

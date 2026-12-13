// The homepage demo's scenarios (a local business first, #1428): very different businesses and countries, because dazl works for any business,
// anywhere. #1705: `ask` is the sentence the demo types, the same kind of sentence the app's first screen asks for
// ("Who do you want to reach?"). The slot for real ones: set `real: true` and fill each lead from a saved scan (a
// working source URL, the quoted line exactly as on that page, its date, and why the signal matters). While `real`
// is false the demo is labelled on screen and for screen readers as an illustrative example, and no source is linked.
export interface ExampleLead { name: string; title: string; company: string; fit: number; quote: string; source: string; url: string | null; date: string; why: string }
export interface Scenario { id: string; chip: string; ask: string; play: string; where: string; leads: ExampleLead[] }
const L = (name: string, title: string, company: string, fit: number, quote: string, source: string, date: string, why: string): ExampleLead => ({ name, title, company, fit, quote, source, url: null, date, why })
export const EXAMPLES: { real: boolean; scenarios: Scenario[] } = {
  real: false,
  scenarios: [
    { id: 'dental-nyc', chip: 'Dental · New York', ask: 'Dental practices in New York opening a new location', play: 'NYC dental practices opening a new location', where: 'New York · expansion and hiring news', leads: [
      L('Maya Lindqvist', 'Founder', 'Northside Ortho', 5, 'We’re opening our second clinic in Park Slope this spring.', 'brooklynpaper.example', '14 Oct 2026', 'A second clinic means a second front desk to book.'),
      L('Omar Haddad', 'Practice owner', 'Kite Family Dental', 5, 'Now hiring two front-desk coordinators.', 'kitefamilydental.example', '9 Oct 2026', 'Hiring for scheduling is the problem you solve.'),
      L('Rosa Delgado', 'Practice manager', 'Astoria Smiles', 4, 'Astoria Smiles adds Saturday hours and a fourth chair.', 'qns.example', '2 Oct 2026', 'More chairs and hours, more appointments to fill.'),
    ] },
    { id: 'saas-london', chip: 'B2B SaaS · London', ask: 'Seed-funded UK startups hiring their first sales rep', play: 'Seed-funded UK startups hiring their first sales rep', where: 'London · funding and hiring news', leads: [
      L('Hannah Okoro', 'Co-founder & CEO', 'Parcelwise', 5, 'Parcelwise raises £2.4M seed to expand across the UK.', 'uktechnews.example', '21 Oct 2026', 'New money and a sales hire coming: they will need a sales process.'),
      L('Tom Ashby', 'Founder', 'Brightdesk', 5, 'We’re hiring our first Account Executive in London.', 'brightdesk.example', '17 Oct 2026', 'A first sales hire is the moment to set up outbound.'),
      L('Priya Shah', 'COO', 'Fernbrook Health', 4, 'Fernbrook Health closes seed round led by Northzone.', 'sifted.example', '9 Oct 2026', 'Post-seed teams buy tools before they scale headcount.'),
    ] },
    { id: 'agency-toronto', chip: 'Marketing agency · Toronto', ask: 'Toronto companies launching a new brand or product', play: 'Toronto companies launching a new brand or product', where: 'Toronto · launches and rebrands', leads: [
      L('Daniel Tremblay', 'Marketing Director', 'Maple & Oak Furniture', 5, 'Maple & Oak opens its first flagship store on Queen West.', 'blogto.example', '19 Oct 2026', 'A flagship opening needs a launch campaign.'),
      L('Aisha Rahman', 'Founder', 'Glow Botanics', 4, 'Glow Botanics launches in 120 Shoppers Drug Mart stores.', 'retail-insider.example', '12 Oct 2026', 'National retail launch, small in-house team.'),
      L('Marc Gagnon', 'VP Growth', 'Tidewater Payments', 4, 'Tidewater Payments unveils new brand ahead of US expansion.', 'betakit.example', '6 Oct 2026', 'A rebrand before expansion is agency work.'),
    ] },
    { id: 'cleaning-austin', chip: 'Commercial cleaning · Austin', ask: 'Austin businesses opening a new office, clinic or store', play: 'Austin businesses opening a new office, clinic or store', where: 'Austin · openings and expansion news', leads: [
      L('Jenna Morales', 'Office Manager', 'Bluebonnet Analytics', 5, 'Bluebonnet Analytics moves into a 30,000 sq ft office on East 6th in January.', 'austininno.example', '20 Oct 2026', 'A bigger office needs a cleaning contract before move-in.'),
      L('Chris Nguyen', 'Owner', 'Pecan Street Pediatrics', 4, 'Pecan Street Pediatrics opens its second clinic in Round Rock.', 'communityimpact.example', '11 Oct 2026', 'A new clinic needs cleaning that meets health standards.'),
      L('Dana Whitfield', 'Operations Lead', 'Lone Oak Fitness', 4, 'Lone Oak Fitness adds two 24-hour gyms in South Austin.', 'kxan.example', '4 Oct 2026', 'Round-the-clock gyms need nightly cleaning crews.'),
    ] },
    { id: 'logistics-dubai', chip: 'Logistics · Dubai', ask: 'UAE retailers and e-commerce brands scaling deliveries', play: 'UAE retailers and e-commerce brands scaling deliveries', where: 'Dubai · launches and expansion news', leads: [
      L('Sara Al Mansoori', 'Operations Director', 'Desert Bloom Home', 5, 'Desert Bloom Home launches next-day delivery across the UAE.', 'gulfnews.example', '18 Oct 2026', 'Next-day delivery needs a freight partner.'),
      L('Karim Nassar', 'Supply Chain Lead', 'Oudh & Co', 4, 'Oudh & Co opens three new stores in Dubai Mall and Abu Dhabi.', 'khaleejtimes.example', '10 Oct 2026', 'More stores, more stock to move.'),
      L('Leila Haddad', 'Founder', 'FitBox ME', 4, 'FitBox ME expands to Saudi Arabia after a $6M round.', 'wamda.example', '3 Oct 2026', 'Cross-border expansion needs logistics.'),
    ] },
  ],
}

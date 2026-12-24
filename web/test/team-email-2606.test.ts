// #2606: a search found people at a company but only its shared inbox, while the company's own pages print those people's own work
// addresses. The list's team read (team-read.ts) checks each address against the pages, and a lead whose research named the same
// person, with no address of theirs, now takes the one it kept (withTeamEmail), never a guessed one. The pages are laid out as a
// real professional firm's contact page is (name, job title, "Email:" and the address, then the phone, one person to a line) and
// its about page (each person's name over their role), with invented firms and people.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { listedSite, withTeamEmail, type TeamPeople } from '../lib/search/list-team-read.ts'
import { readTeamAnswer } from '../lib/search/team-read.ts'

const FIRM = 'https://www.ellsworthgrey.example'
const firm = listedSite({ company_id: 'c1', name: 'Ellsworth Grey LLP', website: `${FIRM}/`, status: 'read', pages: [
  { url: `${FIRM}/`, kind: 'home', html: '<html><body><h1>Ellsworth Grey LLP</h1><p>Tax lawyers in Toronto and Vancouver.</p><a href="/about/">About</a><a href="/contact/">Contact</a></body></html>' },
  { url: `${FIRM}/about/`, kind: 'about', html: `<html><body><h1>Our leadership</h1>
<div class="person"><h3>Mara Ellsworth</h3><p>Managing Partner</p><p>Mara leads the firm's tax disputes practice.</p></div>
<div class="person"><h3>Tomas Grey</h3><p>Director of Operations</p></div></body></html>` },
  { url: `${FIRM}/contact/`, kind: 'contact', html: `<html><body><h1>Contact</h1><p>For general enquiries write to <a href="mailto:info@ellsworthgrey.example">info@ellsworthgrey.example</a>.</p>
<p>MARA ELLSWORTH Managing Partner Email: <a href="mailto:mellsworth@ellsworthgrey.example">mellsworth@ellsworthgrey.example</a> Phone: 416-555-0142</p>
<p>TOMAS GREY Director of Operations Email: <a href="mailto:tgrey@ellsworthgrey.example">tgrey@ellsworthgrey.example</a> Phone: 604-555-0177</p>
</body></html>` }] })!
// What the model copies from those pages, as the team read's instructions ask: names and titles as printed, each person's address.
const answer = ['person | 1 | MARA ELLSWORTH | Managing Partner | mellsworth@ellsworthgrey.example',
  'person | 1 | TOMAS GREY | Director of Operations | tgrey@ellsworthgrey.example', 'inbox | 1 | info@ellsworthgrey.example'].join('\n')
const read = (rows = readTeamAnswer(answer, [firm])): TeamPeople => new Map([['ellsworthgrey.example', rows.flatMap(r => r.people)]])

// A lead as the research leaves it when it named the person and their role on the about page and proposed no address.
const researched = (person: string, title: string | null, over: Partial<CheckedLead> = {}) => ({
  company: 'Ellsworth Grey LLP', domain: 'ellsworthgrey.example', person, title, person_source_url: `${FIRM}/about/`, email: null, email_source_url: null,
  linkedin_url: null, evidence_url: `${FIRM}/`, proof: 'confirmed', contact_research: { reason: 'no_verified_email_or_linkedin', pages_read: 2, team_pages_read: 1, linkedin_match: false },
  ...over,
}) as unknown as CheckedLead

test('a lead naming a person the team read checked takes their own address, cited to the page that prints it', () => {
  const [row] = readTeamAnswer(answer, [firm])
  const mara = row!.people.find(p => p.email === 'mellsworth@ellsworthgrey.example')!
  assert.equal(mara.source_url, `${FIRM}/about/`, 'her role is given on the about page')
  assert.equal(mara.email_source_url, `${FIRM}/contact/`, 'her address is printed on the contact page')
  const got = withTeamEmail(researched('Mara Ellsworth', 'Managing Partner'), read([row!]))
  assert.equal(got.email, 'mellsworth@ellsworthgrey.example')
  assert.equal(got.email_source_url, `${FIRM}/contact/`)
  assert.equal(got.person, 'Mara Ellsworth')
  assert.equal(got.person_source_url, `${FIRM}/about/`, 'the research keeps its own proof of the person')
  assert.equal(got.contact_research?.reason, 'verified_work_email')
  assert.equal(withTeamEmail(researched('Tomas Grey', null), read()).contact_research?.reason, 'own_name_email_role_unconfirmed', 'with no role confirmed it says so')
})

test('nobody gets an address the team read kept for someone else, at another company, or printed only for its office', () => {
  assert.equal(withTeamEmail(researched('Mara Lindgren', 'Partner'), read()).email, null, 'the same first name is not the same person')
  assert.equal(withTeamEmail(researched('Elena Grey', 'Partner'), read()).email, null, 'nor is the same surname, though tgrey@ carries it')
  assert.equal(withTeamEmail(researched('Priya Shah', 'Partner'), read()).email, null, 'a person the pages do not name')
  assert.equal(withTeamEmail(researched('Mara Ellsworth', 'Managing Partner', { domain: 'ellsworth-tax.example' }), read()).email, null, 'another website')
  const own = researched('Mara Ellsworth', 'Managing Partner', { email: 'mara@ellsworthgrey.example', email_source_url: `${FIRM}/about/` })
  assert.equal(withTeamEmail(own, read()), own, 'an address the research verified stays')
  const inbox = readTeamAnswer(answer.split('\n').filter(l => !l.includes('TOMAS')).join('\n').replace('mellsworth@', 'info@'), [firm])
  assert.equal(inbox[0]!.people.find(p => p.name === 'MARA ELLSWORTH')!.email, null)
  assert.equal(withTeamEmail(researched('Mara Ellsworth', 'Managing Partner'), read(inbox)).email, null, 'the firm\'s shared inbox is never hers')
})

// An address printed in a person's own entry that carries nothing of their name: the team read keeps it for where it stands, but the
// lead card shows a person's own address only when it carries their name (card.ts discoverContact), so the lead does not take it.
test('an address that carries nothing of the person\'s name is not joined', () => {
  const clinic = listedSite({ company_id: 'c2', name: 'Lindqvist Dental', website: 'https://lindqvistdental.example/', status: 'read', pages: [
    { url: 'https://lindqvistdental.example/team/', kind: 'team', html: '<html><body><h3>Rosa Lindqvist</h3><p>Office Manager</p><p>Email: smiles@lindqvistdental.example</p></body></html>' }] })!
  const [row] = readTeamAnswer('person | 1 | Rosa Lindqvist | Office Manager | smiles@lindqvistdental.example', [clinic])
  assert.equal(row!.people[0]!.email, 'smiles@lindqvistdental.example', 'the team read keeps it in her entry')
  const lead = { ...researched('Rosa Lindqvist', 'Office Manager'), company: 'Lindqvist Dental', domain: 'lindqvistdental.example' } as CheckedLead
  assert.equal(withTeamEmail(lead, new Map([['lindqvistdental.example', row!.people]])).email, null)
})

// The card shows an address stored as a person's own (the final save's label) only when it spells their name (card.ts discoverContact):
// one that carries only their initials, though the team read keeps it in their entry, would leave the lead Ready with no email shown.
test('an address that carries only the person\'s initials is not joined', () => {
  const [row] = readTeamAnswer(answer.replaceAll('mellsworth@', 'mae@'), [listedSite({ company_id: 'c1', name: 'Ellsworth Grey LLP', website: `${FIRM}/`, status: 'read',
    pages: [{ url: `${FIRM}/contact/`, kind: 'contact', html: `<html><body><h1>Contact</h1>
<p>MARA ELLSWORTH Managing Partner Email: <a href="mailto:mae@ellsworthgrey.example">mae@ellsworthgrey.example</a> Phone: 416-555-0142</p>
<p>TOMAS GREY Director of Operations Email: <a href="mailto:tgrey@ellsworthgrey.example">tgrey@ellsworthgrey.example</a> Phone: 604-555-0177</p>
</body></html>` }] })!])
  assert.equal(row!.people.find(p => p.name === 'MARA ELLSWORTH')!.email, 'mae@ellsworthgrey.example', 'the team read keeps it in her entry')
  assert.equal(withTeamEmail(researched('Mara Ellsworth', 'Managing Partner'), read([row!])).email, null)
})

// Two people the pages name alike (a founder and his son), each with his own address: the lead's "Peter Lund" may be either.
test('a name two listed people share takes neither address', () => {
  const firm = listedSite({ company_id: 'c3', name: 'Lund & Lund', website: 'https://lundandlund.example/', status: 'read', pages: [
    { url: 'https://lundandlund.example/contact/', kind: 'contact', html: `<html><body><h1>Contact</h1>
<p>PETER LUND Founding Partner Email: <a href="mailto:plund@lundandlund.example">plund@lundandlund.example</a> Phone: 416-555-0101</p>
<p>PETER J. LUND Partner Email: <a href="mailto:pjlund@lundandlund.example">pjlund@lundandlund.example</a> Phone: 416-555-0102</p></body></html>` }] })!
  const [row] = readTeamAnswer(['person | 1 | PETER LUND | Founding Partner | plund@lundandlund.example',
    'person | 1 | PETER J. LUND | Partner | pjlund@lundandlund.example'].join('\n'), [firm])
  assert.deepEqual(row!.people.map(p => p.email), ['plund@lundandlund.example', 'pjlund@lundandlund.example'], 'the team read keeps each one\'s own')
  const lead = { ...researched('Peter Lund', 'Partner'), company: 'Lund & Lund', domain: 'lundandlund.example' } as CheckedLead
  assert.equal(withTeamEmail(lead, new Map([['lundandlund.example', row!.people]])).email, null)
})

// Review of #2649: the same two people, where the pages print an address for only one of them. The lead's "Peter Lund" may still
// be the one with none, so the other's address is not his.
test('a name two listed people share takes neither address when only one of them has one', () => {
  const firm = listedSite({ company_id: 'c3', name: 'Lund & Lund', website: 'https://lundandlund.example/', status: 'read', pages: [
    { url: 'https://lundandlund.example/about/', kind: 'about', html: `<html><body><h1>Our partners</h1>
<div class="person"><h3>Peter Lund</h3><p>Founding Partner</p><p>Peter founded the firm in 1982.</p></div></body></html>` },
    { url: 'https://lundandlund.example/contact/', kind: 'contact', html: `<html><body><h1>Contact</h1>
<p>PETER J. LUND Partner Email: <a href="mailto:peter.lund@lundandlund.example">peter.lund@lundandlund.example</a> Phone: 416-555-0102</p></body></html>` }] })!
  const [row] = readTeamAnswer(['person | 1 | Peter Lund | Founding Partner | ', 'person | 1 | PETER J. LUND | Partner | peter.lund@lundandlund.example'].join('\n'), [firm])
  assert.deepEqual(row!.people.map(p => [p.name, p.email]), [['Peter Lund', null], ['PETER J. LUND', 'peter.lund@lundandlund.example']], 'the team read keeps the address for the one it is printed for')
  const lead = { ...researched('Peter Lund', 'Founding Partner'), company: 'Lund & Lund', domain: 'lundandlund.example', person_source_url: 'https://lundandlund.example/about/' } as CheckedLead
  assert.equal(withTeamEmail(lead, new Map([['lundandlund.example', row!.people]])).email, null)
})

// Review of #2649: the page that gives the person's role also prints their address, but in another person's block (a media line under
// a colleague's entry). The address is cited to the page that prints it in their own entry, not to the first page that holds both.
test('a kept address is cited to the page that prints it in the person\'s own entry', () => {
  const firm = listedSite({ company_id: 'c1', name: 'Ellsworth Grey LLP', website: `${FIRM}/`, status: 'read', pages: [
    { url: `${FIRM}/about/`, kind: 'about', html: `<html><body><h1>Our leadership</h1>
<div class="person"><h3>Mara Ellsworth</h3><p>Managing Partner</p><p>Mara leads the firm's tax disputes practice.</p></div>
<div class="person"><h3>Tomas Grey</h3><p>Director of Operations</p><p>Media requests: <a href="mailto:mellsworth@ellsworthgrey.example">mellsworth@ellsworthgrey.example</a></p></div></body></html>` },
    { url: `${FIRM}/contact/`, kind: 'contact', html: `<html><body><h1>Contact</h1>
<p>MARA ELLSWORTH Managing Partner Email: <a href="mailto:mellsworth@ellsworthgrey.example">mellsworth@ellsworthgrey.example</a> Phone: 416-555-0142</p>
<p>TOMAS GREY Director of Operations Email: <a href="mailto:tgrey@ellsworthgrey.example">tgrey@ellsworthgrey.example</a> Phone: 604-555-0177</p>
</body></html>` }] })!
  const [row] = readTeamAnswer(answer, [firm])
  const mara = row!.people.find(p => p.name === 'MARA ELLSWORTH')!
  assert.equal(mara.source_url, `${FIRM}/about/`, 'her role is given on the about page')
  assert.equal(mara.email, 'mellsworth@ellsworthgrey.example')
  assert.equal(mara.email_source_url, `${FIRM}/contact/`, 'the about page prints her address only under her colleague\'s entry')
  assert.equal(withTeamEmail(researched('Mara Ellsworth', 'Managing Partner'), read([row!])).email_source_url, `${FIRM}/contact/`)
})

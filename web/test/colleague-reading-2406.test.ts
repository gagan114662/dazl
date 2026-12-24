// Refs #2406. A read of 97 live leads found the colleague check withholding the buyer's own address from every one of them: it read
// page words beside the buyer's given name ("Meet Dana", "Broker Dana", "Manager, Dana ensures", "Dana Follow") as a second person
// whose name the address fits. The pages below keep those real pages' layouts, with invented people, companies, domains and
// wording. A colleague the page really names, whose entry holds the address, still keeps it from the buyer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { otherPersonFits, verifyContact } from '../lib/discover/enrich.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { seenPage } from '../lib/search/hermes-search.ts'

const at = '@ruiz-realty.example'

test('#2406: page words beside the buyer\'s given name are not a second person who owns their address', () => {
  const buyerOwn: [string, string, string][] = [
    // A heading or a call to action right before the given name reads that name as a surname; the page writes those words in lower
    // case elsewhere, and prose stands between them and the address.
    ['a heading before the given name', 'Dana Ruiz', `Dana Ruiz REALTOR® Lakeside. View Listings Meet Dana A patient agent who knows every street in town. Book a call to meet in person. Email dana${at}`],
    ['a call to action before the given name', 'Dana Ruiz', `Dana Ruiz, Broker. dana${at} The Friendliest Team to Work With Dana and her team made our first purchase easy, and we would gladly work with them again.`],
    // Prose with a comma before the given name is not a surname-first directory label.
    ['a role, then a comma, then the given name', 'Dana Ruiz', `Dana Ruiz Operations dana${at} As Head of Operations, Dana makes sure every order leaves on time.`],
    ['a firm, then a comma, then the given name', 'Dana Ruiz', `Dana Ruiz, Lawyer. dana${at} Before starting Ruiz Law, Dana spent ten years advising small companies.`],
    // The buyer's own name of three words: its first two words are not someone else.
    ['the buyer\'s own three-word name', 'Dana Ruiz Moreno', `Our People Dana Ruiz Moreno Founder & Managing Lawyer dana${at} +1 555 010 0100`],
    // The buyer's whole name printed between another reading and the address: the address is nearer to their own name.
    ['the buyer\'s name between a menu and the address after it', 'Dana Ruiz', `Contact Follow Dana Follow Me Dana Ruiz & Associates Lakeside Real Estate Email dana${at}`],
    ['the buyer\'s name between the address and a title after it', 'Dana Ruiz', `dana${at} Dana Ruiz REALTOR® Broker Dana has sold homes across the county for twenty years.`],
    // A possessive is a business name, not a given name and a surname.
    ['a possessive business name', 'Dana Ruiz', `Dana Ruiz, Owner. Contact Dana's Bookkeeping & Payroll Need a hand with this year's filing? Email dana${at}`],
  ]
  for (const [what, buyer, page] of buyerOwn) assert.equal(otherPersonFits(page, buyer, `dana${at}`), false, what)
})

test('#2406: a colleague the page names still keeps their address from the buyer', () => {
  const colleague: [string, string][] = [
    ['the same given name, with the address in the colleague\'s entry', `Dana Ruiz, Office Manager. Dana Lee, Accountant: dana${at}`],
    ['the same given name after a heading', `Dana Ruiz, Office Manager. Meet Dana Lee, our accountant: dana${at} Book a call to meet the team.`],
    ['the same given name, also written in lower case', `Dana Ruiz, Office Manager. Dana Lee, Accountant: dana${at} Questions about your return? Just ask dana.`],
    ['the colleague\'s entry ends nearer the address than the buyer\'s', `Dana Lee, Accountant. Dana Ruiz, Office Manager. Dana Lee: dana${at}`],
    ['a surname-first directory label', `Ruiz, Dana | Office Manager\nLee, Dana | Accountant | dana${at}`],
    ['a surname-first label that opens its sentence after an address, then lower-case words', `Dana Ruiz, Office Manager. dana.ruiz${at} Lee, Dana our accountant is here: dana${at}`],
    ['a double-barrelled surname that starts with the buyer\'s', `Dana Ruiz, Office Manager. Dana Ruiz-Lee, Accountant: dana${at}`],
    ['an address printed above the colleague\'s name', `Dana Ruiz Office Manager dana.ruiz${at}\ndana${at} Dana Lee Accountant`],
    // A colleague surnamed with the buyer's given name: their own given name may be an everyday word, yet their entry holds the address.
    ['a colleague\'s given name the page also writes in lower case', `Dana Ruiz, Office Manager. We will reply within a day. Our team: Will Dana dana${at}`],
    ['a colleague\'s given name the page never writes in lower case, then prose', `Dana Ruiz, Office Manager. Our accountant is Lee Dana. Book a call about your return: dana${at}`],
    ['a colleague\'s everyday given name, then a short lower-case role', `Dana Ruiz, Office Manager. We will reply within a day. Will Dana tax partner dana${at}`],
    ['a colleague\'s everyday given name, then a lower-case role', `Dana Ruiz, Office Manager. We will reply within a day. Will Dana, our senior tax partner: dana${at}`],
    ['a colleague\'s everyday given name, then a lower-case role line', `Dana Ruiz, Office Manager. We will reply within a day. Will Dana\nour senior tax partner\nemail me at dana${at}`],
  ]
  for (const [what, page] of colleague) assert.equal(otherPersonFits(page, 'Dana Ruiz', `dana${at}`), true, what)
  // The same surname and an initial that fits them both.
  assert.equal(otherPersonFits(`Dana Ruiz, Office Manager. Diego Ruiz, Designer: druiz${at}`, 'Dana Ruiz', `druiz${at}`), true, 'an initial and the shared surname')
})

test('#2406: research keeps the buyer\'s own address on a page that greets them by given name, and withholds a colleague\'s', () => {
  const domain = 'ruiz-realty.example', url = `https://${domain}/about`
  const lead = { company: 'Ruiz Realty', domain, person: null } as never
  const proposed = { domain, person: 'Dana Ruiz', title: 'Broker', person_source_url: url, email: `dana@${domain}`, email_source_url: url, linkedin_url: null }
  const read = (body: string) => verifyContact(lead, proposed, new Map([[url, seenPage(url, { ...htmlToText(`<title>About | Ruiz Realty</title>${body}`, true), retrievedAt: 1 })]]))
  const own = read(`<h1>Dana Ruiz, Broker</h1><h2>Meet Dana</h2><p>A patient agent who knows every street in town. Book a call to meet in person.</p><p>Email dana@${domain}</p>`)
  assert.deepEqual([own.person, own.email, own.email_source_url], ['Dana Ruiz', `dana@${domain}`, url])
  const theirs = read(`<h1>Dana Ruiz, Broker</h1><h2>Meet Dana Lee</h2><p>Our accountant.</p><p>Email dana@${domain}</p>`)
  assert.deepEqual([theirs.person, theirs.email], ['Dana Ruiz', null])
})

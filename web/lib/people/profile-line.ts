// The shape of a public LinkedIn profile search result, shared by the people pass (people-search.ts) and the people-first
// search (lib/search/people-first.ts). Only the result line is read; dazl never opens, logs into or scrapes LinkedIn.
export const PROFILE = /^https:\/\/([a-z]{2,3}\.)?(www\.)?linkedin\.com\/in\/[A-Za-z0-9\-_%]{3,100}\/?$/
// A role the result itself marks as past, in any of the title line's languages we search. Such a person is not a buyer now.
export const PAST = /\b(?:former|formerly|previous|previously|past|ex|retired|emeritus|ehemalig\w*|ancien\w*|antigu\w*|exdirector\w*)\b|\bex-/i
export const NAME = /^(?:(?:Dr|Mr|Ms|Mrs)\.?\s+)?[\p{Lu}][\p{L}'’-]{1,24}(?:\s+[\p{Lu}]\.?)?(?:\s+(?:de(?: la)?|del|da|du|dos|van(?: de| der| den)?|von|le|di))?(?:\s+[\p{Lu}][\p{L}'’-]{1,24}){1,2}$/u

// A public headline may put academic or professional initials after the
// person's name. Strip only a complete list of recognized postnominals.
// A comma or dash followed by an unknown label can introduce a second
// person or employer, so leave it for the ordinary ambiguity checks.
const qualification = /^(?:BA|BS|BSc|BCom|BEng|BBA|MA|MS|MSc|MEng|MPH|MBA|EMBA|PhD|DPhil|MD|JD|CPA|CFA|CA|PMP|PEng|CharteredMCIPD|FRSA|CMA|CFP|ACCA|FCA|CTP|CIMA|CIPD|CISSP|CCNA|MEd|MFA|LLM)$/
const qualifications = (value: string) => value.split(',').every(q => qualification.test(q.trim().replaceAll('.', '')))

// Share the role vocabulary with the people-first pass. The final role match
// still comes from the requested audience.
export const ROLE_WORDS = ['founder', 'cofounder', 'owner', 'ceo', 'cfo', 'cmo', 'cto', 'coo', 'cro', 'president', 'chairman', 'chairwoman',
  'chair', 'partner', 'principal', 'director', 'head', 'vp', 'chief', 'manager', 'lead', 'proprietor', 'executive']

// Some search results abbreviate the title to "Name - Employer". Only
// reconstruct the missing role from the leading headline when the employer
// matches verbatim and the headline has a single, explicit role attribution.
// Never pull an employer or a role from the employment history.
function headlineRole(snippet: string, employer: string): string | null {
  const [first, ...details] = snippet.trim().split(/\s*·\s*/)
  const sections = first.split(/\s+(?:at|@|bei|chez|en|em|presso)\s+/i)
  if (sections.length !== 2 || first.includes('|')) return null
  const [role, workplace] = sections.map(part => part.trim())
  if (!/^[\p{L} &,’'-]{2,80}$/u.test(role) || workplace.length < 2 || workplace.length > 80) return null
  if (workplace.toLowerCase() !== employer.trim().toLowerCase()) return null
  if (/\b(?:at|was|as|seeking|hiring|looking|from|to|for|assistant|aspiring)\b/i.test(role) || /\s[-–—]\s/.test(role)) return null
  if (!role.toLowerCase().split(/[^a-z]+/).some(word => ROLE_WORDS.includes(word))) return null
  if (details.some(part => /\s(?:at|@)\s/i.test(part) || (/^experience\s*:/i.test(part) && part.split(':').slice(1).join(':').trim().toLowerCase() !== employer.trim().toLowerCase()))) return null
  return role
}

export function headlineParts(title: string, snippet?: string | null): string[] {
  const line = title.replace(/\s*[|·]\s*LinkedIn.*$/i, '').trim()
  const parts = line.split(/\s+[-–—]\s+/)
  if (parts.length >= 3 && parts[1].includes(',') && qualifications(parts[1])) parts.splice(1, 1)
  const [name, ...credentials] = parts[0].split(',')
  if (credentials.length && qualifications(credentials.join(','))) parts[0] = name.trim()
  else if (!credentials.length) parts[0] = name.replace(/\s+(?:Ph\.?D\.?|DPhil|MBA|MSc|BSc|P\.Eng\.)$/, '')
  if (parts.length === 2 && snippet) {
    const role = headlineRole(snippet, parts[1])
    if (role) parts.splice(1, 0, role)
  }
  return parts
}

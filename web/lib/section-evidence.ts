// Which heading a page prints a contact under, for the other-employer check in lib/discover/enrich.ts.
// A contact listed under a page's partners, clients or speakers belongs to another organisation, however many headings
// down it sits (Speakers > a speaker's name > Contact). A staff heading nested deeper inside such a section takes over again.
export type Heading = { level: number; start: number; end: number; label: string }
// headings: the outside and staff headings above one stretch of the page, outermost first.
export type HeadingSection = { headings: string[]; text: string }

export const ownStaffHeading = (heading: string): boolean => /(?:^|[:|–—-])\s*our\s+(?:team|staff|employees)\s*$/i.test(heading)

export const externalHeading = (heading: string): boolean => /^(?:(?:our|industry|external|guest|featured)\s+)*(?:partners?|clients?|speakers?|collaborators?|advisory\s+board(?:\s+members?)?|board\s+guests?)(?:\s*[:|–—-]|\s*$)/i.test(heading)

// One entry per stretch of the page between two headings that has an outside or staff heading above it (or as its own heading).
// The other headings below the nearest such heading are kept at the front of the text: a speaker's name printed as a
// sub-heading stays beside the address printed under it.
export function sectionEvidence(source: string, headings: Heading[], plain: (value: string) => string): HeadingSection[] {
  const stack: { level: number; label: string; relevant: boolean }[] = []
  return headings.flatMap((heading, i) => {
    while (stack.length && stack[stack.length - 1].level >= heading.level) stack.pop()
    const label = plain(heading.label), relevant = externalHeading(label) || ownStaffHeading(label)
    stack.push({ level: heading.level, label, relevant })
    const owner = stack.findLastIndex(item => item.relevant)
    if (owner < 0) return []
    const context = stack.slice(owner + 1).map(item => item.label).join(' ')
    const body = plain(source.slice(heading.end, headings[i + 1]?.start ?? source.length))
    const text = [context, body].filter(Boolean).join(' ')
    return text ? [{ headings: stack.filter(item => item.relevant).map(item => item.label), text }] : []
  })
}

// Markdown read the way the rendering reader's page text is (lib/search/public-reader.ts), line breaks kept. Emphasis marks go,
// but never inside an address: alex_ellis@ keeps its underscore, or the address would no longer match the one proposed.
export const markdownPlain = (value: string): string => value.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^#{1,6}\s*/gm, '')
  .split(/([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/gi).map((part, i) => i % 2 ? part : part.replace(/[*_`]{1,3}/g, '')).join('')
  .replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim()

export function markdownSections(value: string): HeadingSection[] {
  const headings = [...value.matchAll(/^(#{1,6})[ \t]+([^\n]+)$/gm)].map(heading => ({ level: heading[1].length, start: heading.index, end: heading.index + heading[0].length, label: heading[2] }))
  return sectionEvidence(value, headings, markdownPlain)
}

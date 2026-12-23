export type Heading = { level: number; start: number; end: number; label: string }

export const ownStaffHeading = (heading: string): boolean => /(?:^|[:|–—-])\s*our\s+(?:team|staff|employees)\s*$/i.test(heading)

export const externalHeading = (heading: string): boolean => /^(?:(?:our|industry|external|guest|featured)\s+)*(?:partners?|clients?|speakers?|collaborators?|advisory\s+board(?:\s+members?)?|board\s+guests?)(?:\s*[:|–—-]|\s*$)/i.test(heading)

// A heading owns text through the next heading at its level or above, including nested subsections.
export function sectionEvidence(source: string, headings: Heading[], plain: (value: string) => string): { heading: string; text: string }[] {
  const ends = new Array<number>(headings.length), stack: number[] = []
  for (let i = headings.length - 1; i >= 0; i--) {
    while (stack.length && headings[stack[stack.length - 1]].level > headings[i].level) stack.pop()
    ends[i] = stack.length ? headings[stack[stack.length - 1]].start : source.length
    stack.push(i)
  }
  return headings.flatMap((heading, i) => {
    const label = plain(heading.label)
    if (!externalHeading(label) && !ownStaffHeading(label)) return []
    const text = plain(source.slice(heading.end, ends[i]))
    return text ? [{ heading: label, text }] : []
  })
}

export const markdownPlain = (value: string): string => value.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^#{1,6}\s*/gm, '').replace(/[*_`]{1,3}/g, '').replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim()

export function markdownSections(value: string): { heading: string; text: string }[] {
  const headings = [...value.matchAll(/^(#{1,6})[ \t]+([^\n]+)$/gm)].map(heading => ({ level: heading[1].length, start: heading.index, end: heading.index + heading[0].length, label: heading[2] }))
  return sectionEvidence(value, headings, markdownPlain)
}

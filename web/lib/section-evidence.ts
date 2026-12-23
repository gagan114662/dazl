export type Heading = { level: number; start: number; end: number; label: string }

export const ownStaffHeading = (heading: string): boolean => /(?:^|[:|–—-])\s*our\s+(?:team|staff|employees)\s*$/i.test(heading)

export const externalHeading = (heading: string): boolean => /^(?:(?:our|industry|external|guest|featured)\s+)*(?:partners?|clients?|speakers?|collaborators?|advisory\s+board(?:\s+members?)?|board\s+guests?)(?:\s*[:|–—-]|\s*$)/i.test(heading)

// Keep the nearest relevant heading for each non-overlapping section of the page.
export function sectionEvidence(source: string, headings: Heading[], plain: (value: string) => string): { heading: string; text: string }[] {
  const stack: { level: number; label: string }[] = []
  return headings.flatMap((heading, i) => {
    while (stack.length && stack[stack.length - 1].level >= heading.level) stack.pop()
    const label = plain(heading.label)
    if (externalHeading(label) || ownStaffHeading(label)) stack.push({ level: heading.level, label })
    const owner = stack[stack.length - 1]?.label
    const text = owner && plain(source.slice(label === owner ? heading.end : heading.start, headings[i + 1]?.start ?? source.length))
    return owner && text ? [{ heading: owner, text }] : []
  })
}

export const markdownPlain = (value: string): string => value.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^#{1,6}\s*/gm, '').replace(/[*_`]{1,3}/g, '').replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim()

export function markdownSections(value: string): { heading: string; text: string }[] {
  const headings = [...value.matchAll(/^(#{1,6})[ \t]+([^\n]+)$/gm)].map(heading => ({ level: heading[1].length, start: heading.index, end: heading.index + heading[0].length, label: heading[2] }))
  return sectionEvidence(value, headings, markdownPlain)
}

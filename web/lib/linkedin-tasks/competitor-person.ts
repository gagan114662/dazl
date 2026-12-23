export function companyFromHeadline(headline: string): { title: string; company: string } | null {
  const match = /^(.{3,100}?)\s+at\s+(.{2,100})$/i.exec(headline.trim())
  if (!match) return null
  const title = match[1].trim(), tail = match[2].trim()
  if (!/[\p{L}]/u.test(tail) || /[|•·@\n\r]/.test(tail) || /https?:\/\//i.test(tail)) return null
  return { title, company: tail }
}

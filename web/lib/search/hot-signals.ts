export type HotSignalKind = 'hiring' | 'funding' | 'new_role' | 'launch'
export function hotSignalKind(text: string): HotSignalKind | null {
  if (/\b(?:raised|secured|closed)\b.{0,100}\b(?:funding|financing|round|million|billion|series)\b|\bseries [a-f] funding\b/i.test(text)) return 'funding'
  if (/\b(?:hiring|recruiting|job opening|open position|job posting|vacanc(?:y|ies))\b/i.test(text)) return 'hiring'
  if (/\b(?:appointed|joined|named|promoted|started)\b.{0,100}\b(?:chief|ceo|cfo|coo|director|head|manager|officer|president)\b/i.test(text)) return 'new_role'
  if (/\b(?:new location|new office|new headquarters|new branch|product launch|launched|launch announcement|grand opening)\b/i.test(text)) return 'launch'
  return null
}
export function hotSignalWithinWindow(kind: HotSignalKind | null, date: string | null | undefined, now = new Date()): boolean {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const at=Date.parse(date+'T00:00:00Z'), age=(now.getTime()-at)/86400000
  return Number.isFinite(age) && new Date(at).toISOString().slice(0,10)===date && age>=0 && (kind === 'new_role' ? age<90 : age<=365)
}
export function hotSignalQueries(company: string, location: string, now = new Date()): string[] {
 const who=JSON.stringify(company),year=now.getUTCFullYear()
 return [
  `${who} ${location} hiring job postings careers ${year}`,
  `${who} raised funding financing announcement ${year}`,
  `${who} appointed joined new decision maker ${year}`,
  `${who} new location launch announcement ${year}`,
 ]
}
export const HOT_SIGNAL_LABEL: Record<HotSignalKind,string>={hiring:'Hiring',funding:'Funding',new_role:'New decision-maker',launch:'New location or launch'}

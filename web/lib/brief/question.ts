import type { BriefStatement } from './account-brief.ts'

export const LEAD_QUESTION_MAX = 500

const matchQuestion = /^why (?:(?:did|does) (?:this lead|this company|it|they) (?:match|qualify)|(?:was|is) (?:this lead|this company|it) (?:picked|chosen|a match)|(?:were|are) they (?:picked|chosen|a match)|(?:did|do) (?:you|dazl) (?:pick|choose) (?:this lead|this company|it|them))$/
const companyQuestion = /^what(?: is|'s) (?:their|its|the|this (?:lead|company)'s) (website|domain|industry|sector|technology|tech stack)$/

type Topic = 'match' | 'website' | 'industry' | 'technology'
function questionTopic(question: string): Topic | null {
  const text = question.toLowerCase().replace(/’/g, "'").replace(/\s+/g, ' ').trim().replace(/ ?\?$/, '')
  // Match the whole question: mentioning technology doesn't make a technology budget question answerable.
  if (matchQuestion.test(text)) return 'match'
  if (/^what (?:industry|sector) (?:are they|is (?:it|this company)) in$/.test(text)) return 'industry'
  if (/^what (?:technology|technologies|tech stack) (?:do they|does (?:it|this company)) use$/.test(text)) return 'technology'
  switch (companyQuestion.exec(text)?.[1]) {
    case 'website': case 'domain': return 'website'
    case 'industry': case 'sector': return 'industry'
    case 'technology': case 'tech stack': return 'technology'
    default: return null
  }
}

const companyLabels = new Map<Topic, string>([['website', 'Website: '], ['industry', 'Industry: '], ['technology', 'Technology: ']])

export async function selectBriefFacts(question: string, statements: BriefStatement[], choose: (prompt: string) => Promise<string>) {
  const topic = questionTopic(question)
  if (!topic) return []
  const companyLabel = companyLabels.get(topic)
  const eligible = new Map<number, BriefStatement>()
  const candidates = statements.flatMap((fact, id) => {
    if (topic === 'match' ? fact.section !== 'why' : !companyLabel || fact.section !== 'company' || !fact.text.startsWith(companyLabel)) return []
    eligible.set(id, fact)
    const kind = topic === 'match' ? (fact.text.startsWith('The source says: ') ? 'evidence' : 'signal') : topic
    return [{ id, kind }]
  })
  if (!candidates.length) return []

  // Saved prose, links, and the original question can all contain contact data. The provider receives only fixed labels and indexes.
  const prompt = `Choose up to three candidate ids for the question topic. For a match, prefer the saved signal and include its supporting evidence if available.
Return only a JSON array of ids from the candidates, or [] if none answer the question.
${JSON.stringify({ topic, candidates })}`
  const ids: unknown = JSON.parse(await choose(prompt))
  if (!Array.isArray(ids) || ids.length > 3 || ids.some(id => !Number.isInteger(id) || !eligible.has(id))) {
    throw new Error('Invalid brief fact selection')
  }
  return [...new Set<number>(ids)].map(id => eligible.get(id)!)
}

'use client'

import { useRef, useState, type FormEvent } from 'react'
import { LEAD_QUESTION_MAX } from '@/lib/brief/question'
import { HttpError, nullableText, postJson, record, string } from '../request-state'

type Answer = { facts: { text: string; source: string; date: string | null }[] }
const isAnswer = (value: unknown): value is Answer => record(value) && Array.isArray(value.facts) && value.facts.every(
  fact => record(fact) && string(fact.text) && string(fact.source) && nullableText(fact.date),
)

export default function LeadQuestion({ leadId }: { leadId: string }) {
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState<Answer | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const active = useRef(false)

  async function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!question.trim() || active.current) return
    active.current = true
    setPending(true)
    setAnswer(null)
    setError('')
    try {
      setAnswer(await postJson(`/api/leads/${encodeURIComponent(leadId)}/brief`, { question }, isAnswer))
    } catch (failure) {
      setError(failure instanceof HttpError
        ? failure.status === 403 ? 'Your workspace role does not allow lead questions.' : failure.message
        : 'dazl could not answer this question right now.')
    } finally {
      active.current = false
      setPending(false)
    }
  }

  return <section className="mt-4 border-t pt-4 text-sm space-y-3" aria-label="Saved lead questions">
    <form className="space-y-2" onSubmit={ask}>
      <label className="block font-semibold" htmlFor="lead-question">Ask about this lead</label>
      <p className="text-xs text-[var(--ink-2)]" id="lead-question-help">Ask why it matched, or about its website, industry or technology. Answers use saved facts. No new search runs.</p>
      <div className="flex flex-wrap gap-2">
        <input id="lead-question" aria-describedby="lead-question-help" className="field min-w-0 flex-1" value={question} onChange={event => setQuestion(event.target.value)} placeholder="Why did this lead match?" maxLength={LEAD_QUESTION_MAX} disabled={pending} required />
        <button className="btn-primary btn-sm min-h-11 min-w-11" type="submit" disabled={pending || !question.trim()}>Ask</button>
      </div>
    </form>
    <div role="status" className="break-words">
      {pending ? 'Checking saved facts…' : error || (answer && (answer.facts.length ? <ul className="space-y-2">
        {answer.facts.map(({ text, source, date }, index) => <li key={index}>{text}{date && <> ({date})</>}{' '}<a className="underline" href={source} target="_blank" rel="noopener noreferrer">Source {index + 1}</a></li>)}
      </ul> : 'I don’t know from this lead’s saved facts.'))}
    </div>
  </section>
}

import type { ScanOutcome } from '@/lib/scan/scan-outcome'

// #2084: the buying signals of a finished search that dazl could not read as something to check, each with what happened to it
// (lib/scan/targeting.ts signalReadings writes the notes). Nothing is shown when every signal was read.
export default function SignalNotes({ wordings }: { wordings: ScanOutcome['wordings'] | null }) {
  const notes = (Array.isArray(wordings) ? wordings : []).flatMap(w => typeof w?.note === 'string' && w.note ? [w.note] : [])
  if (!notes.length) return null
  return <section className="card p-4 mb-4 text-sm" data-testid="signal-notes">
    <h2 className="font-semibold">{notes.length === 1 ? 'One buying signal needs rewording' : `${notes.length} buying signals need rewording`}</h2>
    <ul className="list-disc pl-5 mt-2 [overflow-wrap:anywhere]">{notes.map(n => <li key={n}>{n}</li>)}</ul>
    <p className="mt-2 text-[var(--ink-2)]">You can check a new wording under Buying signals in <a className="underline" href="/app/business">Your business</a>, then start a new search with it.</p>
  </section>
}

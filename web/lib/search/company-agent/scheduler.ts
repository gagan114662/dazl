// Runs the research of a search's companies: as many at once as it is allowed, the likeliest buyers first, inside the time
// the search was given. It keeps no list of its own. What to research next, and what became of each company, is read from and
// written to the work list (work-list.ts), so two schedulers handed the same list never research one company twice, and a
// company a stopped scheduler left running is picked up by the next one to ask.
//
//   - While time remains and a place is free, the next company is claimed and its research started.
//   - While a company is researched its hold on it is renewed; a scheduler that lost the hold stops that research and stores
//     nothing for it (the list refuses the result of a worker that no longer holds the company).
//   - When the search's time is up, running research gets its one last turn (agent.ts) and nothing new is started. Every
//     company still waiting is ended as not researched, with the reason. Nothing is left without a state.
import type { CompanyWorkList, WorkItem } from './work-list.ts'

/** What became of one company's research. `complete`: it ran to its own end. Otherwise `why` says what cut it short. */
export interface ResearchResult<R> { result: R; complete: boolean; why?: string; /** stop starting companies: the search can do no more (its spending limit) */ stop?: string; lost?: boolean }
export interface SchedulerOptions<C, R> {
  list: CompanyWorkList<C, R>
  /** this scheduler's name on the companies it holds */
  worker: string
  /** companies researched at once */
  parallel: number
  /** when the search's time is up (milliseconds since the epoch) */
  deadline: number
  /** no company is started with less than this left: it could do nothing but say it found nothing */
  startMarginMs?: number
  /** how long a company stays held without a renewal before another worker may take it */
  leaseMs: number
  research: (item: WorkItem<C, R>, hold: { renew: () => Promise<boolean>; signal: AbortSignal }) => Promise<ResearchResult<R>>
  /** after the list was written: a company finished, or ended unfinished (never for one whose hold was lost) */
  settled?: (item: WorkItem<C, R>, outcome: { result: R | null; complete: boolean; why: string | null }) => void | Promise<void>
  /** the search was stopped from outside */
  signal?: AbortSignal
  /** how often to look again when nothing can be claimed and other workers still hold companies */
  idleMs?: number
}
export interface SchedulerSummary { started: number; finished: number; unfinished: number; lost: number; not_started: number; stopped: string | null }
export interface Scheduler {
  /** new companies were put on the list */
  wake(): void
  /** no more companies will be put on the list */
  close(): void
  /** resolves when every company on the list has an end; rejects when the search was stopped or a research step failed for good */
  done: Promise<SchedulerSummary>
  timeUp(): boolean
}

export function startScheduler<C, R>(o: SchedulerOptions<C, R>): Scheduler {
  const summary: SchedulerSummary = { started: 0, finished: 0, unfinished: 0, lost: 0, not_started: 0, stopped: null }
  const running = new Set<Promise<void>>()
  let closed = false, failure: unknown = null, wakeUp: (() => void) | null = null, news = 0
  // News is counted, not only signalled: news that arrives while the loop is busy looking is not lost.
  const wake = () => { news++; wakeUp?.(); wakeUp = null }
  const timeUp = () => Date.now() >= o.deadline - (o.startMarginMs ?? 0)
  // A failure that ends the search (its job was taken away, a result could not be stored) ends every research at once.
  const fatal = new AbortController()
  const fail = (error: unknown) => { failure ??= error; fatal.abort(error) }
  // Waits for news (a company arrived, one ended, the list was closed) since the loop last looked, for `ms`, or for the
  // search's time to be up.
  const rest = (ms: number, since: number) => new Promise<void>(resolve => {
    if (news !== since) { resolve(); return }
    const timer = setTimeout(() => { wakeUp = null; resolve() }, Math.max(1, Math.min(ms, Math.max(1, o.deadline - Date.now()))))
    wakeUp = () => { clearTimeout(timer); resolve() }
  })

  const run = (item: WorkItem<C, R>): Promise<void> => {
    summary.started++
    const stop = new AbortController()
    const signal = AbortSignal.any([...(o.signal ? [o.signal] : []), fatal.signal, stop.signal])
    const renew = async () => { const held = await o.list.renew(item.id, o.worker, o.leaseMs); if (!held) stop.abort(new Error('company_no_longer_held')); return held }
    const task = (async () => {
      try {
        const out = await o.research(item, { renew, signal })
        if (out.lost) { summary.lost++; return }
        if (out.stop) summary.stopped ??= out.stop
        const stored = out.complete ? await o.list.saveResult(item.id, o.worker, out.result) : await o.list.markUnfinished(item.id, o.worker, out.why ?? 'not_finished', out.result)
        // Not stored: another worker took the company over while this one was slow. Its research is the one that counts.
        if (!stored) { summary.lost++; return }
        if (out.complete) summary.finished++; else summary.unfinished++
        try { await o.settled?.(item, { result: out.result, complete: out.complete, why: out.complete ? null : out.why ?? 'not_finished' }) } catch (error) { fail(error) }
      } catch (error) {
        if (o.signal?.aborted || fatal.signal.aborted) { fail(error); return }
        if (stop.signal.aborted) { summary.lost++; return }
        // The research of one company broke: it is ended as not researched, with why, and the others go on.
        const why = `research_failed: ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown'}`.slice(0, 160)
        if (await o.list.markUnfinished(item.id, o.worker, why).catch(() => false)) { summary.unfinished++; try { await o.settled?.(item, { result: null, complete: false, why }) } catch (inner) { fail(inner) } }
      }
    })().finally(() => { running.delete(task); wake() })
    running.add(task)
    return task
  }

  // A search stopped while nothing is running has no ending research to bring the news.
  o.signal?.addEventListener('abort', wake, { once: true })
  const done = (async (): Promise<SchedulerSummary> => {
    for (;;) {
      const since = news
      if (o.signal?.aborted) { fail(o.signal.reason ?? new Error('aborted')); break }
      if (failure || timeUp() || summary.stopped) break
      if (running.size < o.parallel) {
        const item = await o.list.claimNext(o.worker, o.leaseMs)
        if (item) { void run(item); continue }
      }
      if (!running.size) {
        const counts = await o.list.counts()
        // Nothing to claim and nothing of this scheduler's running. Done when the list is closed and no other worker holds a
        // company; otherwise wait: a company another worker dropped comes back when its hold runs out.
        if (closed && counts.waiting === 0 && counts.running === 0) break
        await rest(counts.running ? o.idleMs ?? 1000 : closed ? 50 : 60_000, since)
        continue
      }
      // Every place is busy, or nothing can be claimed right now: news wakes this, and so does a look now and then (a company
      // another worker dropped comes back without any news).
      await rest(o.idleMs ?? 2000, since)
    }
    await Promise.all([...running])
    if (failure) throw failure
    // The search's time is up, or it can do no more: what was never started is ended as not researched, and says why.
    const why = summary.stopped ?? (timeUp() ? 'search_time_ended' : null)
    if (why) {
      for (;;) {
        const item = await o.list.claimNext(o.worker, o.leaseMs)
        if (!item) break
        if (await o.list.markUnfinished(item.id, o.worker, why)) { summary.not_started++; await o.settled?.(item, { result: null, complete: false, why }) }
      }
    }
    return summary
  })()
  // A failure is the caller's to read from `done`; it must not also surface as an unhandled rejection before anyone awaits it.
  done.catch(() => {})
  return { wake, close: () => { closed = true; wake() }, done, timeUp }
}

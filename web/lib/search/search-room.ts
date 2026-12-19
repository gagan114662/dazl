// #1910: how the questions of one search share its budget. Each question sets aside its worst case before it is sent. A question
// is let out only while what the search has spent, plus what the questions still out have set aside, plus its own worst case, fits
// the budget: however many are out at once, and whatever each turns out to cost, the search cannot pass its budget.
//
// A question that fits beside what is spent but not beside those still out is not refused with room left: each of those gives
// back what it did not use when its answer arrives, so it waits. Three rules keep that wait safe:
//  - it holds nobody up: `beforeWait` runs before every wait, so whoever is waiting on this question (the other half of two
//    questions asked together) is told to go ahead;
//  - it is not overtaken: questions arriving later wait behind it, in order, so smaller ones cannot keep it out for good;
//  - it ends: with nobody let out past it, the questions out when it began to wait come back one by one, and once none is out it
//    is let out or refused on what is spent alone, exactly the rule a search asking one question at a time has always had.
export class SearchRoom {
  private heldUsd = 0
  private out = 0
  private readonly queue: object[] = []
  private readonly waking = new Set<() => void>()
  private wakeAll(): void { for (const wake of [...this.waking]) wake() }

  // Resolves to the function that gives the room back (call it once the question's answer is in, or it was never sent), or to
  // null when the budget refuses the question. `spent` is read each time, `alive` throws when the search has stopped.
  async take(worstUsd: number, spent: () => number, maxUsd: number, alive: () => void, beforeWait?: () => void): Promise<(() => void) | null> {
    const ticket = {}
    try {
      for (;;) {
        alive()
        const budget = Number.isFinite(maxUsd) && maxUsd > 0
        // It does not fit beside what is already spent: no answer still to come can make room.
        if (!budget || !(spent() + worstUsd <= maxUsd)) return null
        const first = !this.queue.length || this.queue[0] === ticket
        if (first && spent() + this.heldUsd + worstUsd <= maxUsd) break
        if (first && !this.out) return null   // unreachable while heldUsd is 0 with nothing out; kept so the wait can never outlive the questions out
        if (!this.queue.includes(ticket)) this.queue.push(ticket)
        beforeWait?.()
        await new Promise<void>(resolve => {
          const wake = () => { this.waking.delete(wake); clearTimeout(timer); resolve() }
          const timer = setTimeout(wake, 50)   // also looks again by itself, so a search that was stopped is noticed (alive)
          this.waking.add(wake)
        })
      }
    } finally {
      const at = this.queue.indexOf(ticket)
      if (at >= 0) { this.queue.splice(at, 1); this.wakeAll() }
    }
    this.heldUsd += worstUsd; this.out++
    let back = false
    return () => {
      if (back) return
      back = true
      this.out--
      this.heldUsd = this.out > 0 ? Math.max(0, this.heldUsd - worstUsd) : 0
      this.wakeAll()
    }
  }
}

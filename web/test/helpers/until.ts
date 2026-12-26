// Wait for the thing itself. A fixed wait ("50 ms, then look") passes on an idle machine and fails on a busy one.
export async function until(done: () => boolean | Promise<boolean>, what: string, withinMs = 20_000): Promise<void> {
  for (const end = Date.now() + withinMs; !(await done());) {
    if (Date.now() > end) throw new Error(`gave up after ${withinMs} ms waiting for: ${what}`)
    await new Promise(r => setTimeout(r, 5))
  }
}

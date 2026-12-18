import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { chunkRecoveryScript } from '../lib/chunk-recovery.ts'

// A fake browser tab: sessionStorage survives "reloads" (each mount() is a fresh page in the same tab, as in a
// browser); listeners, DOM and flags are per page. The code under test is the exact serialized <head> script.
class MemStorage { m = new Map<string, string>(); getItem(k: string) { return this.m.get(k) ?? null } setItem(k: string, v: string) { this.m.set(k, String(v)) } }
type L = (e: unknown) => void
function tab(opts: { storage?: () => unknown; main?: object; observer?: unknown; later?: (fn: () => void) => void } = {}) {
  const storage = new MemStorage()
  const t = { storage, reloads: 0, path: '/app' }
  function mount(build = 'build-A') {
    const win: Record<string, L[]> = {}; const doc: Record<string, L[]> = {}; const alerts: string[] = []
    const el = (tag: string) => ({ isConnected: true, tagName: tag.toUpperCase(), type: '', textContent: '', children: [] as unknown[], setAttribute() {}, addEventListener() {}, appendChild(c: unknown) { this.children.push(c) } })
    const body = { appendChild: (box: { children: { textContent: string }[] }) => { alerts.push(box.children.map(c => c.textContent).join(' | ')) } }
    const location = { get pathname() { return t.path }, reload: () => { t.reloads++ } }
    const window: Record<string, unknown> = {
      addEventListener: (n: string, f: L) => { (win[n] ??= []).push(f) },
      MutationObserver: opts.observer,
      setTimeout: opts.later,
      document: { querySelector: () => opts.main, body, createElement: el, addEventListener: (n: string, f: L) => { (doc[n] ??= []).push(f) } },
      location,
    }
    Object.defineProperty(window, 'sessionStorage', { get: opts.storage ?? (() => storage) })
    vm.runInNewContext(chunkRecoveryScript(build), { window, JSON, Date, String })
    const page = {
      alerts,
      scriptFails: (src = '/_next/static/chunks/0sp2f4p8jce6m.js?dpl=abc', extra: object = {}) => win.error.forEach(f => f({ target: { tagName: 'SCRIPT', src, ...extra } })),
      linkFails: (href: string, rel = 'stylesheet') => win.error.forEach(f => f({ target: { tagName: 'LINK', href, rel } })),
      rejects: (reason: unknown) => win.unhandledrejection.forEach(f => f({ reason })),
      throws: (error: unknown) => win.error.forEach(f => f({ target: window, error, message: String((error as Error)?.message ?? '') })),
      types: () => doc.input.forEach(f => f({})),
    }
    return page
  }
  return { t, mount }
}
const chunkErr = () => Object.assign(new Error('Loading chunk 42 failed.'), { name: 'ChunkLoadError' })

test("Instinct's repro: error -> one reload; same build after reload -> notice; 10 s and 1 h later -> still no second reload", () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  try {
    const { t, mount } = tab()
    mount().rejects(chunkErr())
    assert.equal(t.reloads, 1)
    const after = mount() // the reload brought back the same build and the chunk is still missing
    after.rejects(chunkErr())
    assert.equal(t.reloads, 1)
    assert.deepEqual(after.alerts, ['dazl was updated | Part of this page could not load. Copy anything you typed, then reload to get the current version. | Reload'])
    mock.timers.tick(10_000); after.rejects(chunkErr())
    mock.timers.tick(60 * 60_000); const later = mount(); later.scriptFails()
    assert.equal(t.reloads, 1, 'never more than one automatic reload per build')
    assert.equal(after.alerts.length, 1, 'one notice per page, not a stack')
    assert.equal(later.alerts.length, 1)
  } finally { mock.timers.reset() }
})

test('client-side navigation cannot earn another reload on the same build; the failing path is read at error time', () => {
  const { t, mount } = tab()
  const p = mount()
  t.path = '/app/outreach' // the root layout's listener survives client-side routing
  p.rejects(chunkErr())
  assert.equal(JSON.parse(t.storage.getItem('dazl-chunk-reload:build-A')!).path, '/app/outreach')
  t.path = '/app/leads'
  const q = mount(); q.rejects(chunkErr())
  assert.equal(t.reloads, 1)
  assert.equal(q.alerts.length, 1)
})

test('a failed page script (non-bubbling resource error, before hydration) triggers the same bounded recovery', () => {
  const { t, mount } = tab()
  mount().scriptFails()
  mount().scriptFails()
  mount().linkFails('/_next/static/chunks/2ztfs7h2ad0az.css')
  assert.equal(t.reloads, 1)
})

test('other resources do not trigger anything: off-build scripts, prefetches, fonts, ordinary errors', () => {
  const { t, mount } = tab()
  const p = mount()
  p.scriptFails('https://cdn.example/x.js')
  p.linkFails('/_next/static/chunks/abc.js', 'prefetch')
  p.linkFails('/_next/static/media/font.woff2', 'preload')
  p.throws(new TypeError('x is undefined'))
  p.rejects(undefined)
  assert.equal(t.reloads, 0)
  assert.equal(p.alerts.length, 0)
})

test('a new deploy gets its own single reload', () => {
  const { t, mount } = tab()
  mount('build-A').rejects(chunkErr())
  mount('build-B').rejects(chunkErr())
  const p = mount('build-B'); p.rejects(chunkErr())
  assert.equal(t.reloads, 2)
  assert.equal(p.alerts.length, 1)
})

test('sessionStorage missing, throwing, failing to write or silently dropping writes: notice, never a reload', () => {
  for (const storage of [
    () => null,
    () => { throw new Error('SecurityError') },
    () => ({ getItem: () => null, setItem: () => { throw new Error('QuotaExceededError') } }),
    () => ({ getItem: () => null, setItem: () => {} }),
  ]) {
    const { t, mount } = tab({ storage })
    for (let i = 0; i < 3; i++) { const p = mount(); p.rejects(chunkErr()); assert.equal(p.alerts.length, 1) }
    assert.equal(t.reloads, 0)
  }
})

test('typing on the page blocks the automatic reload, so unsaved text is never discarded', () => {
  const { t, mount } = tab()
  const p = mount(); p.types(); p.rejects(chunkErr())
  assert.equal(t.reloads, 0)
  assert.equal(p.alerts.length, 1)
  assert.equal(t.storage.getItem('dazl-chunk-reload:build-A'), null, 'the one reload stays available')
})

test('the shipped script is self-contained', () => {
  assert.doesNotThrow(() => new Function(chunkRecoveryScript('x').replace(/\(window, "x"\);$/, '')))
  assert.ok(!/\brequire\(|\bimport\b/.test(chunkRecoveryScript('x')))
})

test('isChunkLoadError (error boundaries) recognises chunk failures only', async () => {
  const { isChunkLoadError } = await import('../lib/chunk-recovery.ts')
  assert.equal(isChunkLoadError(Object.assign(new Error('Failed to load chunk /_next/static/chunks/a.js from module 1'), { name: 'ChunkLoadError' })), true)
  assert.equal(isChunkLoadError(new Error('Loading CSS chunk 3 failed')), true)
  assert.equal(isChunkLoadError(new TypeError('x is undefined')), false)
  assert.equal(isChunkLoadError(null), false)
  assert.equal(isChunkLoadError('Loading chunk 7 failed.'), true)
})

test('missing route JavaScript leaves an inline recovery action only on a still-empty page', () => {
  for (const mode of ['blank', 'rendered', 'form', 'navigated']) {
    const panels: { children: { textContent: string; type: string }[] }[] = []
    const main = { innerText: '', querySelectorAll: () => mode === 'form' ? [{}] : [], appendChild: (el: typeof panels[number]) => panels.push(el) }
    const timers: (() => void)[] = []
    const { t, mount } = tab({ main, later: fn => timers.push(fn) })
    mount().rejects(chunkErr())
    const page = mount()
    page.rejects(chunkErr())
    page.rejects(chunkErr())
    assert.equal(timers.length, 1)
    if (mode === 'rendered') main.innerText = 'Inbox'
    if (mode === 'navigated') t.path = '/app/settings'
    timers[0]()
    assert.equal(panels.length, mode === 'blank' ? 1 : 0)
    if (mode === 'blank') {
      assert.match(panels[0].children[0].textContent, /dazl was updated/)
      assert.equal(panels[0].children[1].type, 'button')
      assert.equal(panels[0].children[1].textContent, 'Reload')
    }
    assert.equal(t.reloads, 1)
  }
})

test('a late workspace removes only the inline panel, regardless of the time it took', () => {
  let changed: () => void = () => { throw Error('no observer installed') }
  let disconnected = false
  const later: Array<() => void> = []
  class Observer {
    constructor(fn: () => void) { changed = fn }
    observe() {}
    disconnect() { disconnected = true }
  }
  type Panel = { innerText: string; isConnected: boolean; remove: () => void }
  const children: Panel[] = []
  const main = {
    get innerText() { return children.map(child => child.innerText).join(' ') },
    querySelectorAll: () => [],
    appendChild(panel: Panel) {
      panel.innerText = 'Reload'
      panel.remove = () => {
        panel.isConnected = false
        children.splice(children.indexOf(panel), 1)
      }
      children.push(panel)
    },
  }
  const { t, mount } = tab({ main, observer: Observer, later: fn => later.push(fn) })
  mount().rejects(chunkErr())
  mount().rejects(chunkErr())
  later.shift()!()
  assert.equal(main.innerText, 'Reload')
  changed()
  assert.equal(children.length, 1)
  for (const timer of later) timer()
  assert.equal(disconnected, false, 'elapsed time alone must not suppress cleanup')
  const content = { innerText: 'Inbox', isConnected: true, remove() { throw Error('removed workspace') } }
  children.push(content)
  changed()
  assert.equal(disconnected, true)
  assert.deepEqual(children, [content])
  assert.equal(t.reloads, 1)
})

test('a delayed route can clear the old content after the first recovery check', () => {
  for (const mode of ['cleared', 'rendered', 'navigated', 'draft']) {
    const timers: Array<() => void> = []
    const panels: unknown[] = []
    const main = {
      innerText: 'Opening Inbox',
      querySelectorAll: () => mode === 'draft' ? [{}] : [],
      appendChild: (el: unknown) => panels.push(el),
    }
    const { t, mount } = tab({ main, later: fn => timers.push(fn) })
    mount().rejects(chunkErr())
    mount().rejects(chunkErr())
    timers.shift()!()
    assert.equal(panels.length, 0)
    if (mode === 'navigated') t.path = '/app/settings'
    if (mode !== 'rendered') main.innerText = ''
    for (let i = 0; i < 12 && timers.length; i++) timers.shift()!()
    assert.equal(timers.length, 0, 'bounded even when the page stays busy')
    assert.equal(panels.length, mode === 'cleared' ? 1 : 0, mode)
    assert.equal(t.reloads, 1)
  }
})

test('a second broken route reuses the notice and checks the new workspace without reloading', () => {
  const timers: Array<() => void> = []
  const panels: unknown[] = []
  const main = { innerText: 'Settings', querySelectorAll: () => [], appendChild: (el: unknown) => panels.push(el) }
  const { t, mount } = tab({ main, later: fn => timers.push(fn) })
  t.path = '/app/settings'
  mount().scriptFails()
  const page = mount()
  page.scriptFails()
  t.path = '/app/inbox'
  main.innerText = ''
  page.rejects(chunkErr())
  page.rejects(chunkErr())
  while (timers.length) timers.shift()!()
  assert.equal(panels.length, 1)
  assert.equal(t.reloads, 1)
  assert.equal(page.alerts.length, 1)
})

test('a second chunk fails before the destination URL commits', () => {
  const timers: Array<() => void> = []
  const panels: unknown[] = []
  const main = { innerText: 'Settings', querySelectorAll: () => [], appendChild: (el: unknown) => panels.push(el) }
  const { t, mount } = tab({ main, later: fn => timers.push(fn) })
  t.path = '/app/settings'
  mount().scriptFails()
  const page = mount()
  page.scriptFails()
  page.rejects(chunkErr())
  t.path = '/app/inbox'
  main.innerText = ''
  while (timers.length) timers.shift()!()
  assert.equal(panels.length, 1)
  assert.equal(t.reloads, 1)
  assert.equal(page.alerts.length, 1)
})

test('Settings cached behind an empty Inbox does not mask recovery or a live draft', () => {
  for (const liveDraft of [false, true]) {
    const timers: Array<() => void> = []
    let changed = () => {}
    class Observer {
      constructor(fn: () => void) { changed = fn }
      observe() {}
      disconnect() {}
    }
    // Next retains the previous route's controls in a hidden React Activity.
    // Its text is absent from innerText, but the controls still match selectors.
    const settings = { style: { display: 'none', getPropertyPriority: () => 'important' } }
    const cached = { parentElement: settings, value: 'Unsaved settings' }
    const controls = liveDraft ? [cached, { parentElement: null, value: 'Unsaved reply' }] : [cached]
    const panels: HTMLElement[] = []
    const main = {
      get innerText() { return panels.map(p => p.innerText).join(' ') },
      querySelector: () => cached,
      querySelectorAll: () => controls,
      appendChild(panel: HTMLElement) {
        panel.innerText = 'Reload'
        panel.contains = () => false
        panel.remove = () => { panels.splice(panels.indexOf(panel), 1) }
        panels.push(panel)
      },
    }
    const { t, mount } = tab({ main, observer: Observer, later: fn => timers.push(fn) })
    t.path = '/app/settings'
    mount().scriptFails()
    const page = mount()
    t.path = '/app/inbox'
    page.scriptFails()
    for (let i = 0; i < 12 && timers.length; i++) timers.shift()!()
    assert.equal(timers.length, 0)
    assert.equal(panels.length, liveDraft ? 0 : 1, 'only the empty Inbox gets an inline action')
    changed()
    assert.equal(panels.length, liveDraft ? 0 : 1, 'hidden inputs do not dismiss the action on an unrelated mutation')
    settings.style.display = ''
    changed()
    assert.equal(panels.length, 0, 'restoring the form removes only the inline action')
    assert.equal(cached.value, 'Unsaved settings')
    assert.equal(page.alerts.length, 1)
    assert.equal(t.reloads, 1)
  }
})

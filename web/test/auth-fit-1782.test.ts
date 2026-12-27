import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { trialRuleLine } from '../lib/trial-copy.ts'

// #1782: /sign-up scrolled at 1440x900 and the auth pages were taller than a 390x844 phone screen. Both pages render
// <main class="min-h-screen ... py-10">, so the card carried a 100vh floor (taller than a phone's visible area) plus
// 40px of padding top and bottom. The layouts own the fix: they give that <main> the visible height (dvh) with no
// vertical padding or margin of their own, so the page's own items-center centres the card inside the viewport.
const layouts = ['sign-in', 'sign-up'].map((name) => ({
  name,
  src: readFileSync(new URL(`../app/${name}/layout.tsx`, import.meta.url), 'utf8'),
}))

// The element each layout renders around {children}. Later work may put siblings beside the page inside this element
// (the site footer, #1781), so only the opening tag and {children} are matched.
function wrapperTokens(src: string): string[] {
  const m = /<div className="([^"]*)">\s*\{children\}/.exec(src)
  assert.ok(m, 'the layout wraps {children} in a single <div>')
  return m![1].split(/\s+/).filter(Boolean)
}

const VERTICAL_SPACING = /^(?:-)?(?:m[xy]?|p[xy]?|m[tb]|p[tb]|space-y)-/

for (const { name, src } of layouts) {
  test(`#1782 /${name} fits the viewport: visible height, no vertical padding or margin around the card`, () => {
    const tokens = wrapperTokens(src)
    assert.ok(tokens.includes('min-h-[100dvh]'), 'the wrapper is the visible height (dvh, not 100vh which is taller than a phone\'s visible area)')
    assert.ok(!tokens.includes('min-h-screen') && !tokens.includes('h-screen'), 'no 100vh floor on the wrapper')
    assert.ok(!tokens.includes('overflow-hidden'), 'the card is fitted, not clipped')
    const spacing = tokens.filter((t) => VERTICAL_SPACING.test(t) && !t.startsWith('[&>main]'))
    assert.deepEqual(spacing, [], 'no vertical padding or margin of its own: the card is the only height')
  })

  test(`#1782 /${name} hands that height to the page's <main> and keeps the card centred`, () => {
    const tokens = wrapperTokens(src)
    assert.ok(tokens.includes('flex') && tokens.includes('flex-col'), 'a column wrapper so the <main> can take its height')
    assert.ok(tokens.includes('[&>main]:flex-1'), '<main> fills the visible height')
    assert.ok(tokens.includes('[&>main]:min-h-0'), 'the page\'s min-h-screen floor is dropped')
    assert.ok(tokens.includes('[&>main]:py-0'), 'the page\'s 40px top/bottom padding is dropped')
  })
}

test('#1782 the pages keep their own centring and the fix stays in the layouts', () => {
  // sign-in/page.tsx renders SignInForm from sign-up-form.tsx (#1736), so the <main> lives in the form for both pages,
  // and the form renders one per state. Check every <main> those files render rather than one exact class string.
  const sources = ['../app/sign-in/page.tsx', '../app/sign-up/sign-up-form.tsx'].map((p) => readFileSync(new URL(p, import.meta.url), 'utf8'))
  const mains = sources.flatMap((src) => [...src.matchAll(/<main\b[^>]*>/g)].map((m) => m[0]))
  assert.ok(mains.length > 0, 'the auth pages render a <main>')
  for (const tag of mains) {
    for (const cls of ['min-h-screen', 'flex', 'items-center', 'justify-center']) {
      assert.match(tag, new RegExp(`\\b${cls}\\b`), `the <main> keeps ${cls}: the layout removes its floor and padding, and it centres the card`)
    }
  }
})


// #1782 and #1601: a layout can size <main> correctly while its content still pushes the footer below the fold.
// Account for both the shared frame and the sign-up card. Browser measurements in touch-targets own the real phone fit.
const formSrc = readFileSync(new URL('../app/sign-up/sign-up-form.tsx', import.meta.url), 'utf8')
const frame = /<main\b[^>]*>\s*<div className="([^"]*)">\s*<Link href="\/" className="([^"]*)"/.exec(formSrc)
assert.ok(frame, 'AuthFrame wraps the account content and home link together')
const [, frameCls, wordmarkCls] = frame
const headingAt = formSrc.indexOf('>Create your account<')
const card = formSrc.slice(formSrc.lastIndexOf('<AuthFrame>', headingAt), formSrc.indexOf('</AuthFrame>', headingAt))
type Spacing = 'mb' | 'mt' | 'gap' | 'p' | 'py' | 'min-h'
const spacing = (cls: string, kind: Spacing, fallback = 0): number => {
  const m = new RegExp(`(?:^|\\s)!?${kind}-(\\d+(?:\\.\\d+)?)!?(?=\\s|$)`).exec(cls)
  return m ? Number(m[1]) * 4 : fallback
}
// responsive: on a wide viewport the sm: value wins when the class carries one
const spacingR = (cls: string, kind: Spacing, wide: boolean, fallback = 0): number => {
  if (wide) { const m = new RegExp(`(?:^|\\s)sm:!?${kind}-(\\d+(?:\\.\\d+)?)!?(?=\\s|$)`).exec(cls); if (m) return Number(m[1]) * 4 }
  return spacing(cls, kind, fallback)
}
const globals = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8')
const sharedButton = /^\.btn-primary, \.btn-ghost, \.btn-accent\s*\{([^}]+)\}/m.exec(globals)?.[1] ?? ''
function buttonRem(property: 'padding' | 'min-height'): number {
  const m = new RegExp(`\\b${property}:\\s*(\\d*\\.?\\d+)rem\\b`).exec(sharedButton)
  assert.ok(m, `the shared button rule supplies ${property} in rem`)
  return Number(m[1]) * 16
}
const classOf = (re: RegExp, what: string): string => {
  const m = re.exec(card)
  assert.ok(m, `the sign-up card markup has ${what}`)
  return m![1]
}
const cardCls = classOf(/"card ([^"]*)"/, 'the card')
const lines = (chars: number, width: number, perChar: number) => Math.max(1, Math.ceil(chars / Math.floor(width / perChar)))

function cardHeight(viewportWidth: number): number {
  const wide = viewportWidth >= 640
  const pad = wide ? Number(/sm:p-(\d+(?:\.\d+)?)/.exec(cardCls)?.[1] ?? 0) * 4 : spacing(cardCls, 'p')
  const maxW = frameCls.includes('max-w-md') ? 448 : 384
  const content = Math.min(maxW, viewportWidth - 32) - pad * 2
  const intro = /<p className="([^"]*)">\s*(.*?) \{trialRule \? '([^']+)' : '[^']+'\}/.exec(card)
  assert.ok(intro, 'the sign-up introduction and funded notice are rendered')
  const [, planClass, definition, fundedNotice] = intro
  const plan = `${definition} ${fundedNotice}`
  const rule = trialRuleLine({ funded: true, emailPath: true, cap: 3, emailCap: 1 })
  const terms = 'By creating an account you agree to the Terms and Privacy Policy.'
  const rules = 'Use at least 10 characters, including a letter and a number.'
  // the field rows pair up only on wider screens (sm:grid-cols-2); on a phone they stack (grid-cols-1)
  const paired = wide && (card.match(/sm:grid-cols-2/g) ?? []).length >= 2
  const rowCls = classOf(/<div className="(grid [^"]*)">\s*<label/, 'a field row')
  const gridGap = spacingR(rowCls, 'gap', wide)
  const formCls = classOf(/<form[^>]*className="([^"]*)"/, 'the form')
  const field = 20 + 4 + 44
  const pwBlock = (w: number) => field + 4 + lines(rules.length, w, 5.6) * 16
  const fields = paired ? field + pwBlock((content - gridGap) / 2) : field * 3 + pwBlock(content) + 2 * gridGap
  const submitCls = classOf(/<button type="submit"[^>]*className="([^"]*)"/, 'the submit button')
  const sharedSubmit = submitCls.split(/\s+/).includes('btn-ghost')
  const submitPad = spacingR(submitCls, 'py', wide, sharedSubmit ? buttonRem('padding') : 0)
  const submitMin = spacingR(submitCls, 'min-h', wide, sharedSubmit ? buttonRem('min-height') : 0)
  // Round the label line up to 22px and reserve a 1px border on each edge.
  const submitHeight = Math.max(22 + 2 + 2 * submitPad, submitMin)
  const form = fields + 2 * spacingR(formCls, 'gap', wide) + submitHeight + spacingR(submitCls, 'mt', wide)
  return 2 * (pad + spacingR(frameCls, 'py', wide))
    + 44 + spacingR(wordmarkCls, 'mb', wide)
    + (wide ? 45 : 37.5) + spacing(classOf(/<h1 className="([^"]*)"/, 'the heading'), 'mb')
    + lines(plan.length, content, 6.6) * 20 + spacingR(planClass, 'mb', wide)
    + 44
    + spacing(classOf(/<p className="([^"]*)" data-testid="trial-rule"/, 'the trial rule'), 'mt')
    + lines(rule.length, content, 5.6) * 16 + spacingR(classOf(/<p className="([^"]*)" data-testid="trial-rule"/, 'the trial rule'), 'mb', wide)
    + 16 + spacingR(classOf(/<div className="([^"]*)"><span className="h-px/, 'the divider'), 'mb', wide)
    + form
    + spacingR(classOf(/<p className="([^"]*)">\s*Already have an account\?/, 'the sign-in line'), 'mt', wide) + 20
    + spacingR(classOf(/<p className="([^"]*)">\s*By creating an account/, 'the terms line'), 'mt', wide)
    + lines(terms.length, content, 5.6) * 16
}

test('#1782 the sign-up page fits a 1280x800 desktop window, footer included', () => {
  const total = cardHeight(1280) + 45
  assert.ok(total <= 800, `the sign-up page is ${total}px tall in an 800px window (card + compact footer)`)
})

test('#1782 the sign-up page fits a 389x843 phone window, footer included', () => {
  const total = cardHeight(389) + (21 + 2 * 44 + 1)
  assert.ok(total <= 843, `the sign-up page is ${total}px tall in an 843px window (card + wrapped footer)`)
})

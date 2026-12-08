import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { test } from 'node:test'

// GetFoolish/dazl-qa#46: the home page (https://dazl.ai/, served by GetFoolish/dazl-next) and every page this app serves
// share one look. The app's side of that is app/design-tokens.css; this file holds it to the home page's values.
//
// HOME is a pinned copy of the home page's design values, read from dazl-next at commit 4699049 (2026-12-08):
//   workspace_style.py  - the STYLE string served as /workspace.css (the two :root rules, .button, .card, .field input,
//                         .status-card, .hero-prompt, :focus-visible, body)
//   workspace_fonts.py  - SERIF_FONT and SANS_FONT, served as /workspace-serif.woff2 and /workspace-sans.woff2
// Two checks: the app's tokens equal HOME (always runs), and HOME equals the home page's own files when a dazl-next
// checkout is found (DAZL_NEXT_DIR, or beside this checkout). The second is skipped, by name, where there is none (CI).
// When the home page changes: change design-tokens.css and HOME together.
const HOME = {
  colours: {
    canvas: '#fdfcf4', ink: '#221d1a', muted: '#615954', line: '#ddd7cc', accent: '#ad380c', wash: '#fbefe1', dark: '#201710',
    surface: '#ffffff', 'ink-hover': '#41332b', 'line-strong': '#c2b6a8', notice: '#fcf7ee', 'notice-line': '#e6d4bd', alert: '#9b2c1d',
  },
  radius: { control: '6px', notice: '8px', card: '10px', prompt: '14px' },
  focusWidth: '3px',
  serif: '"Dazl Serif", Georgia, "Times New Roman", serif',
  body: '"Dazl Sans", Arial, Helvetica, sans-serif',
  bodyTracking: '-0.01em',
  fontFace: {
    'Dazl Serif': { weight: '200 800', display: 'swap' },
    'Dazl Sans': { weight: '100 900', display: 'swap' },
  },
  fontSha256: {
    serif: '62981321d9a3cc7a61a73792729043703fd6112da86e8ec848bb57f088578757',
    sans: '3100e775e8616cd2611beecfa23a4263d7037586789b43f035236a2e6fbd4c62',
  },
} as const

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => readFileSync(path.join(web, rel), 'utf8')
const token = (css: string, name: string) => css.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim()
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
// `"A",B` and `"A", B` are the same font stack
const stack = (value: string) => value.split(',').map(part => part.trim()).join(', ')

test('qa#46: the app\'s tokens are the home page\'s colours, radii, focus ring and font stacks', () => {
  const css = read('app/design-tokens.css')
  for (const [name, hex] of Object.entries(HOME.colours)) assert.equal(token(css, `color-dazl-${name}`), hex, `--color-dazl-${name}`)
  for (const [name, px] of Object.entries(HOME.radius)) assert.equal(token(css, `radius-dazl-${name}`), px, `--radius-dazl-${name}`)
  assert.equal(token(css, 'outline-dazl-focus'), HOME.focusWidth)
  assert.equal(stack(token(css, 'font-dazl-display') ?? ''), HOME.serif)
  assert.equal(stack(token(css, 'font-dazl-body') ?? ''), HOME.body)
  assert.equal(token(css, 'tracking-dazl-body'), HOME.bodyTracking)
})

test('qa#46: the app serves the home page\'s two font files itself, under the same family names', () => {
  assert.equal(sha256(readFileSync(path.join(web, 'public/fonts/dazl-serif.woff2'))), HOME.fontSha256.serif)
  assert.equal(sha256(readFileSync(path.join(web, 'public/fonts/dazl-sans.woff2'))), HOME.fontSha256.sans)
  assert.match(read('public/fonts/LICENSE.txt'), /SIL OPEN FONT LICENSE Version 1\.1/, 'the licence travels with the files')
  const css = read('app/globals.css')
  for (const [family, file] of [['Dazl Serif', 'dazl-serif'], ['Dazl Sans', 'dazl-sans']] as const) {
    const rule = css.match(new RegExp(`@font-face \\{ font-family: "${family}";[^}]*\\}`))?.[0] ?? ''
    assert.match(rule, new RegExp(`src: url\\("/fonts/${file}\\.woff2"\\) format\\("woff2"\\);`), `${family} is loaded from this app`)
    assert.match(rule, new RegExp(`font-weight: ${HOME.fontFace[family].weight};`))
    assert.match(rule, new RegExp(`font-display: ${HOME.fontFace[family].display};`))
  }
  assert.match(css, /\nbody \{ font-family: var\(--font-dazl-body\);[^}]*letter-spacing: var\(--tracking-dazl-body\);/)
  assert.match(css, /\nh1 \{ font-family: var\(--font-dazl-display\);/)
  assert.match(css, /html, body \{ background-color: var\(--color-dazl-canvas\) !important;/)
  // nothing fetched from a font host, and no second typeface
  const layout = read('app/layout.tsx')
  assert.doesNotMatch(layout, /next\/font|fonts\.googleapis|fonts\.gstatic/)
  assert.doesNotMatch(css + read('app/design-tokens.css'), /https?:\/\/[^\s"')]*\.(woff2?|ttf|otf)|fonts\.googleapis|fonts\.gstatic|geist/i)
  // the two faces are preloaded, and the first paint (before the stylesheet) is already the canvas and ink
  for (const file of ['dazl-sans', 'dazl-serif']) assert.match(layout, new RegExp(`<link rel="preload" href="/fonts/${file}\\.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />`))
  assert.match(layout, new RegExp(`FIRST_PAINT = \\{ backgroundColor: '${HOME.colours.canvas}', color: '${HOME.colours.ink}' \\}`))
  assert.match(layout, /<html lang="en" style=\{FIRST_PAINT\}>/)
})

// Where a dazl-next checkout may be: named, or beside this checkout (…/dazl/dazl-live/web and …/dazl/worktrees/<name>/web).
function homePageDir(): string | null {
  const candidates = [process.env.DAZL_NEXT_DIR, path.resolve(web, '../../dazl-next'), path.resolve(web, '../../../dazl-next')]
  return candidates.find((dir): dir is string => !!dir && existsSync(path.join(dir, 'workspace_style.py')) && existsSync(path.join(dir, 'workspace_fonts.py'))) ?? null
}

const home = homePageDir()
test('qa#46: the pinned values are still what the home page serves (needs a dazl-next checkout)', { skip: home ? false : 'no dazl-next checkout beside this one and DAZL_NEXT_DIR is not set' }, () => {
  assert.ok(home)
  const style = readFileSync(path.join(home, 'workspace_style.py'), 'utf8')
  // a later rule wins, as in the browser: the last declaration of each custom property
  const last = (name: string) => [...style.matchAll(new RegExp(`--${name}:([^;}]+)[;}]`, 'g'))].at(-1)?.[1].trim()
  const rule = (selector: string) => {
    const at = style.indexOf(`\n${selector}{`)
    assert.ok(at >= 0, `${selector} rule exists on the home page`)
    return style.slice(at, style.indexOf('}', at))
  }
  const c = HOME.colours
  assert.equal(last('paper'), c.canvas)
  assert.equal(last('ink'), c.ink)
  assert.equal(last('muted'), c.muted)
  assert.equal(last('line'), c.line)
  assert.equal(last('accent'), c.accent)
  assert.equal(last('amber-wash'), c.wash)
  assert.equal(last('dark'), c.dark)
  assert.equal(stack(last('serif') ?? ''), HOME.serif)
  assert.equal(stack(last('body') ?? ''), HOME.body)
  assert.match(rule('.card'), new RegExp(`background:#fff;border:1px solid var\\(--line\\);border-radius:${HOME.radius.card}`))
  assert.equal(c.surface, '#ffffff')
  assert.match(rule('.button'), new RegExp(`min-height:44px;[^}]*border-radius:${HOME.radius.control};`))
  assert.match(style, new RegExp(`\\.primary-button:hover\\{background:${c['ink-hover']};`))
  assert.match(style, new RegExp(`\\.field input,\\.field textarea\\{width:100%;background:var\\(--paper\\);border:1px solid ${c['line-strong']};border-radius:${HOME.radius.control};`))
  assert.match(rule('.status-card'), new RegExp(`border-radius:${HOME.radius.notice};border:1px solid ${c['notice-line']};[^}]*background:${c.notice}`))
  assert.match(style, new RegExp(`\\.field-note\\[data-over="true"\\]\\{color:${c.alert};`))
  assert.match(style, new RegExp(`\\n\\.hero-prompt\\{[^}]*border-radius:${HOME.radius.prompt};`))
  assert.match(style, new RegExp(`\\n:focus-visible\\{outline:${HOME.focusWidth} solid var\\(--accent\\);`))
  assert.match(style, new RegExp(`\\nbody\\{letter-spacing:${HOME.bodyTracking.replace('-0.', '-\\.')};`))
  for (const [family, file] of [['Dazl Serif', 'serif'], ['Dazl Sans', 'sans']] as const) {
    const face = HOME.fontFace[family]
    assert.ok(style.includes(`@font-face{font-family:"${family}";src:url("/workspace-${file}.woff2") format("woff2");font-weight:${face.weight};font-style:normal;font-display:${face.display}}`), `${family} @font-face`)
  }
  // the font bytes: each constant is base64 in adjacent string literals
  const fonts = readFileSync(path.join(home, 'workspace_fonts.py'), 'utf8')
  const bytes = (constant: string) => {
    const from = fonts.indexOf(`${constant} = b64decode(`)
    assert.ok(from >= 0, `${constant} exists`)
    const body = fonts.slice(from, fonts.indexOf('")', from) + 1)
    return Buffer.from([...body.matchAll(/"([A-Za-z0-9+/=]+)"/g)].map(m => m[1]).join(''), 'base64')
  }
  assert.equal(sha256(bytes('SERIF_FONT')), HOME.fontSha256.serif)
  assert.equal(sha256(bytes('SANS_FONT')), HOME.fontSha256.sans)
  assert.match(fonts, /SIL OFL 1\.1/, 'the home page still states the fonts\' licence')
})

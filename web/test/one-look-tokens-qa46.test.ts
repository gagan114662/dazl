import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { test } from 'node:test'

// GetFoolish/dazl-qa#46: the home page (https://dazl.ai/, served by GetFoolish/dazl-next) and every page this app serves
// share one look. The app's side of that is app/design-tokens.css; this file holds it to the home page's values.
//
// The home page's originals:
//   workspace_style.py  - the STYLE string served as /workspace.css. test/fixtures/home-page-workspace-4699049.css is
//                         that string, whole, as it was at dazl-next 4699049 (2026-12-08).
//   workspace_fonts.py  - SERIF_FONT and SANS_FONT, served as /workspace-serif.woff2 and /workspace-sans.woff2; their
//                         sha256 is pinned in FONT_SHA256 (the same bytes https://dazl.ai/next/ served that day).
// homeValues() reads the design values out of a home-page stylesheet. It ALWAYS runs on the pinned copy, and the app's
// tokens must equal what it finds (but for APP_DIFFERENCES). Where a dazl-next checkout is found (DAZL_NEXT_DIR, or
// beside this checkout) it also runs on the live file, which must still give the pinned copy's values; with no checkout
// (CI) that one test is skipped, by name. When the home page changes: update the copy and design-tokens.css together.

// The app's token that is deliberately not the home page's value, and why. Anything not listed here must be equal.
const APP_DIFFERENCES: Record<string, { home: string; app: string; why: string }> = {
  'color-dazl-line-strong': {
    home: '#c2b6a8', app: '#92887e',
    why: 'a field\'s border is its only boundary and WCAG 1.4.11 asks 3:1; the home page\'s is 1.9:1 (reported to dazl-next)',
  },
}
const FONT_SHA256 = {
  serif: '62981321d9a3cc7a61a73792729043703fd6112da86e8ec848bb57f088578757',
  sans: '3100e775e8616cd2611beecfa23a4263d7037586789b43f035236a2e6fbd4c62',
} as const
// The upstream licence files, byte for byte (Newsreader: productiontype/Newsreader OFL.txt; Inter: rsms/inter
// LICENSE.txt, both fetched 2026-12-08). A licence is replaced from upstream, never edited: this pin fails on any edit.
const LICENCE_SHA256 = {
  'Newsreader-OFL.txt': 'fdfad38143ec470553cae82a1e45320bdd1b9ec70415d37bd0171051d8a4ded8',
  'Inter-LICENSE.txt': '262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a',
} as const
const FONT_FILES = { serif: 'dazl-serif.62981321.woff2', sans: 'dazl-sans.3100e775.woff2' } as const

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => readFileSync(path.join(web, rel), 'utf8')
const token = (css: string, name: string) => css.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim()
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
// `"A",B` and `"A", B` are the same font stack; `-.01em` and `-0.01em` the same length
const stack = (value: string) => value.split(',').map(part => part.trim()).join(', ')
const length = (value: string) => value.replace(/^(-?)\./, '$10.')

// The home page's design values, by the app token that copies each, read from a home-page stylesheet (the pinned copy,
// or workspace_style.py itself: the CSS is the same text inside it). Throws when a rule it reads is no longer there.
function homeValues(style: string): Record<string, string> {
  const need = (re: RegExp, what: string) => {
    const m = re.exec(style)
    assert.ok(m, `the home page stylesheet still has ${what}`)
    return m[1].trim()
  }
  // a later rule wins, as in the browser: the last declaration of a custom property
  const last = (name: string) => {
    const all = [...style.matchAll(new RegExp(`--${name}:([^;}]+)[;}]`, 'g'))]
    assert.ok(all.length, `the home page stylesheet still sets --${name}`)
    return all[all.length - 1][1].trim()
  }
  assert.match(style, /\n\.card\{background:#fff;border:1px solid var\(--line\);/, '.card is white with a hairline')
  assert.match(style, /\.field input,\.field textarea\{width:100%;background:var\(--paper\);/, 'fields are the canvas colour')
  assert.match(style, /\n\.primary-button\{color:white;background:var\(--ink\);/, 'the primary button is white on ink')
  assert.match(style, /\n:focus-visible\{outline:\d+px solid var\(--accent\);/, 'the focus ring is the accent')
  return {
    'color-dazl-canvas': last('paper'),
    'color-dazl-ink': last('ink'),
    'color-dazl-muted': last('muted'),
    'color-dazl-line': last('line'),
    'color-dazl-accent': last('accent'),
    'color-dazl-wash': last('amber-wash'),
    'color-dazl-dark': last('dark'),
    'color-dazl-surface': '#ffffff', // .card background:#fff and .primary-button color:white, asserted above
    'color-dazl-ink-hover': need(/\.primary-button:hover\{background:(#[0-9a-f]{6});/, '.primary-button:hover'),
    'color-dazl-line-strong': need(/\.field input,\.field textarea\{[^}]*border:1px solid (#[0-9a-f]{6});/, 'the field border'),
    'color-dazl-notice': need(/\n\.status-card\{[^}]*background:(#[0-9a-f]{6})/, '.status-card background'),
    'color-dazl-notice-line': need(/\n\.status-card\{[^}]*border:1px solid (#[0-9a-f]{6})/, '.status-card border'),
    'color-dazl-alert': need(/\.field-note\[data-over="true"\]\{color:(#[0-9a-f]{6});/, '.field-note[data-over]'),
    'radius-dazl-control': need(/\n\.button\{[^}]*border-radius:(\d+px);/, '.button radius'),
    'radius-dazl-notice': need(/\n\.status-card\{[^}]*border-radius:(\d+px);/, '.status-card radius'),
    'radius-dazl-card': need(/\n\.card\{[^}]*border-radius:(\d+px);/, '.card radius'),
    // .hero-prompt is restyled by a later rule: the last one that sets a radius wins
    'radius-dazl-prompt': (() => {
      const all = [...style.matchAll(/\n\.hero-prompt\{[^}]*border-radius:(\d+px)[;}]/g)]
      assert.ok(all.length, 'the home page stylesheet still has a .hero-prompt radius')
      return all[all.length - 1][1]
    })(),
    'outline-dazl-focus': need(/\n:focus-visible\{outline:(\d+px) solid var\(--accent\);/, ':focus-visible'),
    'font-dazl-display': stack(last('serif')),
    'font-dazl-body': stack(last('body')),
    'tracking-dazl-body': length(need(/\nbody\{letter-spacing:([^;]+);/, 'the body letter-spacing')),
    'font-face Dazl Serif': need(/@font-face\{font-family:"Dazl Serif";src:url\("\/workspace-serif\.woff2"\) format\("woff2"\);(font-weight:[^}]+)\}/, 'the Dazl Serif face'),
    'font-face Dazl Sans': need(/@font-face\{font-family:"Dazl Sans";src:url\("\/workspace-sans\.woff2"\) format\("woff2"\);(font-weight:[^}]+)\}/, 'the Dazl Sans face'),
  }
}

const pinned = homeValues(read('test/fixtures/home-page-workspace-4699049.css'))

test('qa#46: every home-page value is the app\'s token, but for the one stated difference', () => {
  const css = read('app/design-tokens.css')
  assert.equal(Object.keys(pinned).length, 23, 'every value the look depends on was read from the pinned home page')
  let differences = 0
  for (const [name, home] of Object.entries(pinned)) {
    if (name.startsWith('font-face ')) continue
    const app = name.startsWith('font-') ? stack(token(css, name) ?? '') : token(css, name)
    const stated = APP_DIFFERENCES[name]
    if (stated) {
      differences++
      assert.equal(home, stated.home, `--${name}: the home page's value is the one the stated difference was written against (${stated.why})`)
      assert.equal(app, stated.app, `--${name}: the app's value is the stated one`)
    } else assert.equal(app, home, `--${name} equals the home page's value`)
  }
  assert.equal(differences, Object.keys(APP_DIFFERENCES).length, 'each stated difference names a real token')
})

test('qa#46: the stated difference is what it claims: the field border meets 3:1 where the home page\'s does not', () => {
  const lum = (hex: string) => {
    const [r, g, b] = (hex.slice(1).match(/../g) ?? []).map(pair => { const c = Number.parseInt(pair, 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const ratio = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
  const { home, app } = APP_DIFFERENCES['color-dazl-line-strong']
  for (const behind of [pinned['color-dazl-canvas'], pinned['color-dazl-surface']]) {
    assert.ok(ratio(app, behind) >= 3, `the app's field border on ${behind} is ${ratio(app, behind).toFixed(2)}:1`)
    assert.ok(ratio(home, behind) < 3, `the home page's on ${behind} is ${ratio(home, behind).toFixed(2)}:1; once it meets 3:1, drop the difference`)
  }
})

test('qa#46: the app serves the home page\'s two font files itself, under the same family names, each with its licence', () => {
  assert.equal(sha256(readFileSync(path.join(web, 'public/fonts', FONT_FILES.serif))), FONT_SHA256.serif)
  assert.equal(sha256(readFileSync(path.join(web, 'public/fonts', FONT_FILES.sans))), FONT_SHA256.sans)
  // the name carries the start of the hash, so the year-long cache in next.config.ts can never serve an old file
  assert.ok(FONT_FILES.serif.includes(`.${FONT_SHA256.serif.slice(0, 8)}.`) && FONT_FILES.sans.includes(`.${FONT_SHA256.sans.slice(0, 8)}.`))
  // every font file under public/fonts is named <family>.<first 8 of its sha256>.woff2, and only such names are immutable
  const config = read('next.config.ts')
  const pattern = /const FONT_FILE_PATTERN = '([^']+)'/.exec(config)?.[1].replace(/\\\\/g, '\\')
  assert.ok(pattern, 'next.config.ts names the hashed font file pattern')
  const immutable = new RegExp(`^(?:${pattern})$`)
  assert.ok(config.includes("{ source: `/fonts/:file(${FONT_FILE_PATTERN})`, headers: fonts },"), 'the immutable rule is limited to that pattern')
  assert.match(config, /const fonts = \[\{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' \}\]/)
  assert.doesNotMatch(config, /source: '\/fonts\/:file\*'/, 'no rule covers every file under /fonts/')
  const served = readdirSync(path.join(web, 'public/fonts')).sort()
  const fontFiles = served.filter(name => /\.(woff2?|ttf|otf)$/.test(name))
  assert.deepEqual(fontFiles, [FONT_FILES.sans, FONT_FILES.serif].sort())
  for (const name of fontFiles) {
    assert.match(name, immutable, `${name} matches the immutable rule`)
    assert.equal(name.split('.')[1], sha256(readFileSync(path.join(web, 'public/fonts', name))).slice(0, 8), `${name} carries its own hash`)
  }
  assert.deepEqual(served.filter(name => !immutable.test(name)), Object.keys(LICENCE_SHA256).sort(), 'the only other files are the two licences')
  for (const name of Object.keys(LICENCE_SHA256)) {
    assert.doesNotMatch(name, immutable, `${name} has a fixed name, so it is never immutable`)
    assert.match(name, /^[A-Za-z-]+\.txt$/, `${name} gets the short cache`)
  }
  assert.match(config, /source: '\/fonts\/:file\(\[A-Za-z-\]\+\\\\\.txt\)', headers: fontLicences/)
  assert.match(config, /const fontLicences = \[\{ key: 'Cache-Control', value: 'public, max-age=3600' \}\]/)
  for (const [file, hash] of Object.entries(LICENCE_SHA256)) {
    assert.equal(sha256(readFileSync(path.join(web, 'public/fonts', file))), hash, `${file} is the upstream file, unedited`)
    assert.match(read(`public/fonts/${file}`), /SIL OPEN FONT LICENSE Version 1\.1 - 26 February 2007/)
  }
  assert.match(read('public/fonts/Newsreader-OFL.txt'), /^Copyright 2020 The Newsreader Project Authors \(http:\/\/github\.com\/productiontype\/Newsreader\)\n/)
  assert.match(read('public/fonts/Inter-LICENSE.txt'), /^Copyright \(c\) 2016 The Inter Project Authors \(https:\/\/github\.com\/rsms\/inter\)\n/)
  const css = read('app/globals.css')
  for (const [family, file] of [['Dazl Serif', FONT_FILES.serif], ['Dazl Sans', FONT_FILES.sans]] as const) {
    const rule = css.match(new RegExp(`@font-face \\{ font-family: "${family}";[^}]*\\}`))?.[0] ?? ''
    assert.ok(rule.includes(`src: url("/fonts/${file}") format("woff2");`), `${family} is loaded from this app`)
    // the same weight range, style and font-display as the home page's rule
    assert.equal(rule.slice(rule.indexOf('font-weight:')).replace(/[ }]/g, '').replace(/;$/, ''), pinned[`font-face ${family}`].replace(/ /g, ''), `${family} descriptors`)
  }
  assert.match(css, /\nbody \{ font-family: var\(--font-dazl-body\);[^}]*letter-spacing: var\(--tracking-dazl-body\);/)
  assert.match(css, /\nh1 \{ font-family: var\(--font-dazl-display\);/)
  assert.match(css, /html, body \{ background-color: var\(--color-dazl-canvas\) !important;/)
  // nothing fetched from a font host, and no second typeface
  const layout = read('app/layout.tsx')
  assert.doesNotMatch(layout, /next\/font|fonts\.googleapis|fonts\.gstatic/)
  assert.doesNotMatch(css + read('app/design-tokens.css'), /https?:\/\/[^\s"')]*\.(woff2?|ttf|otf)|fonts\.googleapis|fonts\.gstatic|geist/i)
  // the two faces are preloaded, and the first paint (before the stylesheet) is already the canvas and ink
  for (const file of [FONT_FILES.sans, FONT_FILES.serif]) assert.ok(layout.includes(`<link rel="preload" href="/fonts/${file}" as="font" type="font/woff2" crossOrigin="anonymous" />`), `${file} is preloaded`)
  assert.ok(layout.includes(`FIRST_PAINT = { backgroundColor: '${pinned['color-dazl-canvas']}', color: '${pinned['color-dazl-ink']}' }`))
  assert.match(layout, /<html lang="en" style=\{FIRST_PAINT\}>/)
})

// The pages and components this change restyled. They name the theme; they do not repeat its values.
const RESTYLED = [
  'app/sign-up/sign-up-form.tsx', 'app/reset/reset-form.tsx', 'app/verify/page.tsx', 'app/resend-confirmation.tsx',
  'app/app/plan-interest-box.tsx', 'app/app/trial-refusal-notice.tsx', 'app/app/layout.tsx', 'app/site-footer.tsx',
  'app/not-found.tsx', 'app/banner.tsx', 'app/terms/page.tsx', 'app/privacy/page.tsx', 'app/contact/page.tsx',
]
test('qa#46: globals.css and the restyled pages use the tokens, never a raw copy of a theme colour', () => {
  const theme = new Set([...Object.values(pinned), ...Object.values(APP_DIFFERENCES).map(d => d.app)].filter(v => /^#[0-9a-f]{6}$/.test(v)))
  assert.ok(theme.size >= 13)
  // #abc and #aabbcc are one colour
  const six = (hex: string) => (hex.length === 4 ? `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}` : hex).toLowerCase()
  const raw = (text: string) => [...text.matchAll(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g)].map(m => six(m[0])).filter(hex => theme.has(hex))
  const css = read('app/globals.css').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.deepEqual(raw(css), [], 'globals.css takes theme colours from var(--color-dazl-*)')
  assert.doesNotMatch(css, /:\s*(white|black)\s*[;}]/, 'and no colour keywords in their place')
  for (const file of RESTYLED) {
    const src = read(file)
    assert.deepEqual(raw(src), [], `${file} repeats no theme colour`)
    // the old look's hard-coded classes: arbitrary hex text/background/border colours, white panels, black hairlines
    assert.deepEqual(src.match(/(?:text|bg|border)-\[#[0-9a-fA-F]{3,8}\]|\bbg-white\b|\b(?:border|bg)-black\/\d+|\bhover:bg-gray-\d+/g) ?? [], [], `${file} has no hard-coded colour class`)
  }
})

// Where a dazl-next checkout may be: named, or beside this checkout (…/dazl/dazl-live/web and …/dazl/worktrees/<name>/web).
function homePageDir(): string | null {
  const candidates = [process.env.DAZL_NEXT_DIR, path.resolve(web, '../../dazl-next'), path.resolve(web, '../../../dazl-next')]
  return candidates.find((dir): dir is string => !!dir && existsSync(path.join(dir, 'workspace_style.py')) && existsSync(path.join(dir, 'workspace_fonts.py'))) ?? null
}

const home = homePageDir()
test('qa#46: the home page has not moved away from the pinned copy (needs a dazl-next checkout)', { skip: home ? false : 'no dazl-next checkout beside this one and DAZL_NEXT_DIR is not set' }, () => {
  assert.ok(home)
  assert.deepEqual(homeValues(readFileSync(path.join(home, 'workspace_style.py'), 'utf8')), pinned)
  // the font bytes: each constant is base64 in adjacent string literals
  const fonts = readFileSync(path.join(home, 'workspace_fonts.py'), 'utf8')
  const bytes = (constant: string) => {
    const from = fonts.indexOf(`${constant} = b64decode(`)
    assert.ok(from >= 0, `${constant} exists`)
    const body = fonts.slice(from, fonts.indexOf('")', from) + 1)
    return Buffer.from([...body.matchAll(/"([A-Za-z0-9+/=]+)"/g)].map(m => m[1]).join(''), 'base64')
  }
  assert.equal(sha256(bytes('SERIF_FONT')), FONT_SHA256.serif)
  assert.equal(sha256(bytes('SANS_FONT')), FONT_SHA256.sans)
  assert.match(fonts, /SIL OFL 1\.1/, 'the home page still states the fonts\' licence')
})

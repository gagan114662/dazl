import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const tokens = () => read('../app/design-tokens.css')
const value = (css: string, name: string) => css.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim()

function luminance(hex: string) {
  const rgb = hex.slice(1).match(/../g)
  assert.ok(rgb && rgb.length === 3)
  const [red, green, blue] = rgb.map(pair => {
    const channel = Number.parseInt(pair, 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(first: string, second: string) {
  const a = luminance(first), b = luminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

// GetFoolish/dazl-qa#46: the theme's colours, radii and fonts are now the home page's (test/one-look-tokens-qa46.test.ts
// holds each one to its original); this file keeps the theme's shape and its contrast floor.
test('#1601: the app loads a shared Tailwind theme and exposes its fonts through it', () => {
  assert.match(read('../app/globals.css'), /@import "\.\/design-tokens\.css";/)
  const css = tokens()
  assert.match(css, /@theme static\s*\{/)
  assert.equal(value(css, 'text-dazl-feature--font-weight'), '400')
  assert.equal(value(css, 'container-dazl-page'), '77.5rem')
  assert.match(value(css, 'font-dazl-body') ?? '', /^"Dazl Sans",/)
  assert.match(value(css, 'font-dazl-display') ?? '', /^"Dazl Serif",/)
  const globals = read('../app/globals.css')
  assert.match(globals, /\nbody \{ font-family: var\(--font-dazl-body\);/)
  assert.doesNotMatch(read('../app/layout.tsx'), /next\/font/)
})

test('#1601: body, accent text, and status token pairs meet WCAG AA contrast', () => {
  const css = tokens()
  for (const [ink, background] of [
    ['ink', 'canvas'], ['secondary', 'canvas'], ['secondary', 'surface'],
    ['muted', 'canvas'], ['muted', 'surface'], ['ready', 'ready-tint'],
    ['accent-text', 'canvas'], ['surface', 'action'], ['held', 'held-tint'], ['blocked', 'blocked-tint'],
    // qa#46: the home page's pairs as this app uses them: text and muted text on the canvas, on a card, on a field
    // (canvas inside a card), on a notice and on the wash; white on the primary button and its hover; the accent
    ['ink', 'surface'], ['ink', 'notice'], ['ink', 'wash'], ['muted', 'notice'], ['muted', 'wash'],
    ['surface', 'ink'], ['surface', 'ink-hover'], ['accent', 'canvas'], ['accent', 'surface'], ['accent', 'wash'],
    ['alert', 'canvas'], ['alert', 'surface'], ['canvas', 'dark'],
  ]) {
    const foreground = value(css, `color-dazl-${ink}`)
    const surface = value(css, `color-dazl-${background}`)
    assert.ok(foreground && surface, `${ink} and ${background} tokens exist`)
    assert.ok(contrast(foreground, surface) >= 4.5, `${ink} on ${background} meets 4.5:1 (is ${contrast(foreground, surface).toFixed(2)})`)
  }
})

test('qa#46: the focus ring and the borders that mark a control meet 3:1 against what is around them', () => {
  const css = tokens()
  const pair = (a: string, b: string) => contrast(value(css, `color-dazl-${a}`) ?? '', value(css, `color-dazl-${b}`) ?? '')
  assert.ok(pair('accent', 'canvas') >= 3, 'focus ring on the canvas')
  assert.ok(pair('accent', 'surface') >= 3, 'focus ring on a card')
  assert.ok(pair('ink', 'canvas') >= 3, 'outlined button border')
  assert.ok(pair('line-strong', 'canvas') >= 3, 'field border against the field (canvas) and the page')
  assert.ok(pair('line-strong', 'surface') >= 3, 'field border against a card')
})

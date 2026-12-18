import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (path: string) => readFileSync(new URL('../app/' + path, import.meta.url), 'utf8')

test('#2165 every Start free link, including before hydration, leads to the same signup choices', () => {
  const page = read('page.tsx')
  for (const source of [page, read('banner.tsx')]) {
    const starts = [...source.matchAll(/<(?:a|Link)\b([^>]+)>Start free</g)]
    assert.ok(starts.length > 0)
    for (const [, attrs] of starts) assert.match(attrs, /href="\/sign-up"/)
  }
  assert.match(page, /href="\/app"[^>]*data-testid="nav-app-cta">Go to app/)
  assert.match(page, /href="\/app"[^>]*>Open your workspace/)
  const intro = read('landing-intro.tsx')
  assert.match(intro, /action="\/sign-up"/)
  assert.doesNotMatch(intro.match(/<textarea[^>]+/)?.[0] ?? '', /\bname=/, 'no user introduction in the address bar')
  const auth = read('sign-up/sign-up-form.tsx')
  assert.match(auth, /href=\{claim\.googleHref\}[^>]*>Continue with Google/)
  assert.match(auth, /method="post" action="\/api\/auth\/signup"/)
  assert.match(auth, /<ResendConfirmationButton email=\{sent\}/)
  assert.doesNotMatch(auth, /Enter your email to continue/)
})

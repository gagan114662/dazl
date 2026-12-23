import test from 'node:test'
import assert from 'node:assert/strict'
import { requestAsksForPainPosts } from '../lib/discover/pain-post-plan.ts'

test('#1587 and #1724 apply public pain-post guidance to the requested or reviewed signal', () => {
  assert.equal(requestAsksForPainPosts('Find public buying-intent posts on Reddit and public forums'), true)
  assert.equal(requestAsksForPainPosts('Marketing agencies in Toronto looking to win more clients', ['Pain posts: named people publicly describing the exact problem']), true)
  assert.equal(requestAsksForPainPosts('B2B SaaS founders in the US and Canada hiring their first SDR or salesperson'), false)
  assert.equal(requestAsksForPainPosts('Marketing agencies in Toronto looking to win more clients'), false)
})

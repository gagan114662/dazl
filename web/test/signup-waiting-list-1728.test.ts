// #1728: sign-up and sign-in must not promise a free search while every new account goes on the waiting list.
import { test } from "node:test"
import assert from "node:assert/strict"
import { waitingListSignUpLine } from "../lib/scan/waiting-list-copy.ts"
import { subscriptionLink } from "../lib/llm/subscription-provider.ts"
import { readFileSync } from "node:fs"

const TESTING = { HERMES_GATEWAY_URL: "http://127.0.0.1:48911", DAZL_HERMES_GATEWAY_TOKEN: "t", DAZL_HERMES_SEARCH: "1" }

test("#1728 while searches are limited to early accounts, the sign-up line says so instead of a free search", () => {
  const line = waitingListSignUpLine(subscriptionLink(TESTING) !== null, "With email: 1 free search.")
  assert.match(line, /waiting list/)
  assert.doesNotMatch(line, /free search/)
  assert.equal(waitingListSignUpLine(subscriptionLink({}) !== null, "With email: 1 free search."), "With email: 1 free search.")
  assert.match(readFileSync(new URL("../app/trial-allowance.tsx", import.meta.url), "utf8"), /waitingListSignUpLine\(subscriptionLink\(\) !== null, trialRuleLine\(/)
})

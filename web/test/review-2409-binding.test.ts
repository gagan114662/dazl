// Review of #2409 (CodeRabbit): a localized day is bound to the company only from the one sentence that states its event,
// with the company as its subject. Positive controls keep the forms #2250 accepted.
import { test } from "node:test"
import assert from "node:assert/strict"
import { eventDateBound } from "../lib/scan/event-date-binding.ts"
const D = "2026-12-10"
const bound = (company: string, quote: string) => eventDateBound(D, "Nachrichten\n" + quote, quote, company).bound

test("a dated signing in a second sentence does not date the opening in the first (fr)", () => {
  assert.equal(bound("Clinique Aurora", "Clinique Aurora a ouvert sa deuxième succursale à Laval. Clinique Aurora a signé un accord le 10 décembre 2026."), false)
  assert.equal(bound("Aurora Praxis", "Aurora Praxis eröffnet einen zweiten Standort in Köln. Aurora Praxis unterzeichnete am 10. Dezember 2026 einen Vertrag."), false)
})
test("CONTROL: one dated opening sentence, alone or with a sentence that states no event, is still bound", () => {
  assert.equal(bound("Clinique Aurora", "Clinique Aurora a ouvert sa deuxième succursale à Laval le 10 décembre 2026."), true)
  assert.equal(bound("Clinique Aurora", "Clinique Aurora a ouvert sa deuxième succursale à Laval le 10 décembre 2026. La clinique emploie vingt personnes."), true)
})
test("the company as the source of news about another one is not its subject (de)", () => {
  assert.equal(bound("Aurora Praxis", "Aurora Praxis zufolge eröffnet Zenith am 10. Dezember 2026 einen Standort."), false)
  assert.equal(bound("Aurora Praxis", "Aurora Praxis laut eröffnet Zenith am 10. Dezember 2026 einen Standort."), false)
})
test("CONTROL: the company opens, in the present and in a compound tense (de)", () => {
  assert.equal(bound("Aurora Praxis", "Aurora Praxis eröffnet am 10. Dezember 2026 einen Standort."), true)
  assert.equal(bound("Aurora Praxis", "Aurora Praxis hat am 10. Dezember 2026 einen Standort eröffnet."), true)
})

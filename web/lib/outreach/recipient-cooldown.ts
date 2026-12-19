// #855 (part of #727): how long a recipient one play emailed is left alone by the workspace's other plays, and the
// words every page says about it. Pure (no store), so pages and the server read the same number. The rule itself is
// recipientInCooldown in service.ts.
export const RECIPIENT_COOLDOWN_DAYS = 30
export const RECIPIENT_COOLDOWN_WORDS = `Another of your searches emailed this address in the last ${RECIPIENT_COOLDOWN_DAYS} days, so it is not emailed again yet. Nothing was sent.`

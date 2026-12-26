// Only one bare address may be configured for the operator's test workspace.
const inboxPattern = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/

export function configuredTestInbox(value: string | undefined): string | null {
  const email = value?.trim().toLowerCase()
  return email && inboxPattern.test(email) ? email : null
}

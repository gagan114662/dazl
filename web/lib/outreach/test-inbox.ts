// Only one bare address may be configured for the operator's test workspace.
const inboxPattern = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/

export function normalizeTestAddress(value: string | undefined): string | null {
  const email = value?.trim().toLowerCase()
  if (!email) return null
  const parts = /^([^@\s]+)@([^@\s]+\.[^@\s]+)$/.exec(email)
  if (!parts || /^\.|\.\.|\.$/.test(parts[1])) return null
  if (parts[2].split('.').some(label => !label || label.startsWith('-') || label.endsWith('-'))) return null
  return email
}

export function configuredTestInbox(value: string | undefined): string | null {
  const email = normalizeTestAddress(value)
  return email && inboxPattern.test(email) ? email : null
}

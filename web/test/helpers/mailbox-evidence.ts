function mailEvidence(domain: string, value: string, retrieved_at: number) {
  return { connector: 'scan:deliverability', kind: 'deliverability', value,
    label: null, confidence: null, source_url: `https://${domain}/contact`,
    source_date: new Date(retrieved_at * 1000).toISOString().slice(0, 10), retrieved_at }
}

export function acceptedMailbox(address: string, retrieved_at = Math.floor(Date.now() / 1000)) {
  return mailEvidence(address.split('@')[1], `${address}|accepted`, retrieved_at)
}

export function routedDomain(domain: string, retrieved_at = Math.floor(Date.now() / 1000)) {
  return mailEvidence(domain, `@${domain}|mx_found`, retrieved_at)
}

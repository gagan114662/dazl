export function acceptedMailbox(address: string, retrieved_at = Math.floor(Date.now() / 1000)) {
  return { connector: 'scan:deliverability', kind: 'deliverability', value: `${address}|accepted`,
    label: null, confidence: null, source_url: `https://${address.split('@')[1]}/contact`,
    source_date: new Date(retrieved_at * 1000).toISOString().slice(0, 10), retrieved_at }
}

import { readCrmProvider } from '@/lib/crm/index'
import { getDb } from '@/lib/db/client'
import { interactiveScanDb } from '@/lib/scan/service'
import { readConnectionHealth } from '@/lib/settings/connection-health'

const date = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short',
})

export default async function ConnectionsPanel({ tenantId, canReconnect }: { tenantId: string; canReconnect: boolean }) {
  const state = await (async () => {
    const db = await getDb()
    const scan = interactiveScanDb()
    return readConnectionHealth(db, scan, tenantId, () => readCrmProvider(scan, tenantId))
  })().catch(() => ({ connections: [], incomplete: true }))
  return (
    <section className="card p-6 mb-4" aria-labelledby="settings-connections-title" data-testid="settings-connections">
      <h3 className="font-semibold mb-3" id="settings-connections-title">Connections</h3>
      {state.incomplete && <p role="status" className="mb-2 text-sm">Some connection details could not be loaded.</p>}
      {!state.connections.length && !state.incomplete && <p className="text-sm">No mailbox, CRM or calendar is connected.</p>}
      <ul className="divide-y divide-[var(--line)]">
        {state.connections.map(connection => {
          const worked = connection.lastWorkedAt === null ? null : new Date(connection.lastWorkedAt * 1000)
          return (
            <li key={connection.id} className="flex flex-wrap items-start justify-between gap-2 py-3" data-connection={connection.id}>
              <div>
                <p className="font-medium">{connection.name}</p>
                <dl className="text-sm text-[var(--ink-2)]">
                  <div><dt className="inline">{connection.lastWorkedLabel}: </dt><dd className="inline">
                    {worked ? <time dateTime={worked.toISOString()}>{date.format(worked)} UTC</time> : 'Not recorded'}
                  </dd></div>
                  <div><dt className="inline">Last error: </dt><dd className="inline">{connection.error ?? 'None recorded'}</dd></div>
                </dl>
              </div>
              {canReconnect && <a className="btn-ghost inline-flex min-h-11 items-center" href={connection.reconnectHref}
                aria-label={`Reconnect ${connection.name}`}>Reconnect</a>}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

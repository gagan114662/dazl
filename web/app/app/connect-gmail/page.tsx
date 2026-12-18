import Link from 'next/link'
import { connection } from 'next/server'
import { GMAIL_CONNECT_START, gmailExplainer } from '@/lib/auth-google-explainer'
import { readGmailStatus } from '@/lib/gmail/oauth'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'

export const metadata = { title: 'Connect Gmail' }

// #1603: shown before Google's own screens, so the "Google hasn't verified this app" warning is not a surprise.
export default async function ConnectGmailPage() {
  await connection()
  const user = await requireUser()
  const mailbox = user ? await readGmailStatus(await getDb(), user.tenantId) : null
  const x = gmailExplainer()
  const disclosure = (
    <>
      {x.warning && (
        <div className="card p-5 mb-4" data-testid="gmail-explainer-warning">
          <p className="mb-3">{x.warning.lead}</p>
          <ol className="list-decimal pl-5 space-y-1 text-[#333]">{x.warning.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
          <p className="mt-3 text-[#555]" data-testid="gmail-verification-note">{'Where this stands: dazl is waiting on Google\'s review of its app, so this warning is expected for now. It is about dazl, not about your account, and the permission on the next screen is still only to send email.'}</p>
        </div>
      )}
      <div className="card p-5 mb-5">
        <ul className="list-disc pl-5 space-y-1 text-[#333]">{x.asks.map((s, i) => <li key={i}>{s}</li>)}</ul>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <a className="btn-primary inline-block" href={GMAIL_CONNECT_START} data-testid="gmail-explainer-continue">{x.cta}</a>
        <Link className="btn-ghost inline-block" href="/app/settings#gmail">{x.back}</Link>
      </div>
    </>
  )
  return (
    <div className="p-4 sm:p-8 max-w-xl text-sm" data-testid="gmail-explainer">
      {mailbox?.status === 'active' ? <>
        <h1 className="text-2xl font-semibold tracking-tight mb-4">Gmail is connected</h1>
        <p className="mb-4 break-words">You’re connected as {mailbox.email}.</p>
        <Link className="btn-primary inline-block" href="/app/settings#gmail">Manage Gmail</Link>
        <details className="mt-5">
          <summary className="cursor-pointer underline mb-3">Review permissions and reconnect</summary>
          {mailbox.read_granted && <p className="mb-4">Reconnecting will switch this mailbox to send only. Reply reading will stop.</p>}
          {disclosure}
        </details>
      </> : <>
        <h1 className="text-2xl font-semibold tracking-tight mb-4">{x.title}</h1>
        {disclosure}
      </>}
    </div>
  )
}

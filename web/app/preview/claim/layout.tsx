import RequestTime from '../../request-time'

export default function Layout({ children }: { children: React.ReactNode }) { return <>{children}<RequestTime /></> }

import WelcomeClient from './welcome-client'

export const metadata = { title: 'Set up dazl' }

// First-run setup: the website, a few confirmations, the first search. Home sends an account here until it has said what it sells.
export default function Welcome() {
  return <WelcomeClient />
}

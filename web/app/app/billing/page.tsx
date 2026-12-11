// P0-4: /app/billing redirects to settings plan section
import { redirect } from "next/navigation"
export default function Billing() { redirect("/app/settings#plan") }

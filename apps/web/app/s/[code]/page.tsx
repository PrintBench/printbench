import { notFound, redirect } from 'next/navigation'
import { getSessionUser } from '@pb/auth'
import { listSpools, scannedSpoolCode } from '@pb/core'
import { getDb } from '@pb/db'

export const dynamic = 'force-dynamic'

/**
 * Where a label's QR code leads. Outside the signed-in layout, which would send
 * a visitor to sign in without remembering which label they had scanned.
 */
export default async function LabelPage({ params }: { params: Promise<{ code: string }> }) {
  const code = scannedSpoolCode((await params).code)
  if (!code) notFound()
  if (!(await getSessionUser())) redirect(`/login?next=/s/${code}`)
  const spool = (await listSpools(getDb())).find((s) => s.code === code)
  // Who may see either page is for that page to say.
  redirect(spool ? `/filaments/${spool.id}` : `/filaments/labels/${code}`)
}

import { getSessionUser } from '@pb/auth'
import { can } from '@pb/core'
import { readBambuMonitorSettings } from '@pb/core/bambu-monitor'
import { getDb } from '@pb/db'

const headers = { 'cache-control': 'private, no-store' }

/** How the Bambu Cloud connection is doing, for the Printers page to follow. */
export async function GET(): Promise<Response> {
  const user = await getSessionUser()
  if (!user) return Response.json({ error: 'Sign-in required' }, { status: 401, headers })
  if (!can({ id: user.id, role: user.role, banned: user.banned }, 'printhost:manage')) {
    return Response.json({ error: 'Not permitted' }, { status: 403, headers })
  }
  try {
    const { brokerStatus, signInRequired } = await readBambuMonitorSettings(getDb())
    return Response.json({ brokerStatus, signInRequired }, { headers })
  } catch {
    return Response.json({ error: 'Bambu Cloud status is unavailable' }, { status: 503, headers })
  }
}

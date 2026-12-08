import { getSessionUser } from '@pb/auth'
import { can } from '@pb/core'
import { serveThumbnail } from '@/lib/serve-thumbnail'

export const dynamic = 'force-dynamic'

/** A generated thumbnail, for a signed-in browser. Delivery is shared with the API. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ fileId: string }> },
): Promise<Response> {
  const user = await getSessionUser()
  if (!can({ id: user?.id ?? '', role: user?.role ?? null }, 'model:view')) {
    return new Response('Not permitted', { status: 403 })
  }
  const { fileId } = await params
  return serveThumbnail(fileId)
}

import { getSessionUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { can, uploadOptions } from '@pb/core'
import { PageHeader } from '@/components/shell/page-header'
import { NotPermitted } from '@/components/shell/not-permitted'
import { listUploadTargets } from './actions'
import { UploadWorkspace } from './upload-workspace'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Upload' }

export default async function UploadPage() {
  const user = await getSessionUser()
  if (
    !can(
      { id: user?.id ?? '', role: user?.role ?? null, banned: user?.banned ?? false },
      'file:upload',
    )
  ) {
    return <NotPermitted what="uploading" />
  }

  const [targets, options] = await Promise.all([listUploadTargets(), uploadOptions(getDb())])

  return (
    <>
      <PageHeader
        title="Upload"
        description="Upload files or import a MakerWorld, Printables, or Thingiverse model into a writable library."
      />
      <UploadWorkspace targets={targets} options={options} />
    </>
  )
}

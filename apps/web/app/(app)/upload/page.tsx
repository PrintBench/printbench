import { notFound } from 'next/navigation'
import { getSessionUser } from '@pb/auth'
import { can, getModelDetail, uploadOptions } from '@pb/core'
import { getDb } from '@pb/db'
import { PageHeader } from '@/components/shell/page-header'
import { NotPermitted } from '@/components/shell/not-permitted'
import { AddToModel } from './add-to-model'
import { listUploadTargets } from './actions'
import { UploadWorkspace } from './upload-workspace'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Upload' }

export default async function UploadPage({
  searchParams,
}: {
  searchParams: Promise<{ model?: string | string[] }>
}) {
  const user = await getSessionUser()
  if (
    !can(
      { id: user?.id ?? '', role: user?.role ?? null, banned: user?.banned ?? false },
      'file:upload',
    )
  ) {
    return <NotPermitted what="uploading" />
  }

  // "Add files" on a model's page leads here, with the model named.
  const { model: publicId } = await searchParams
  if (typeof publicId === 'string') {
    const model = (await getModelDetail(getDb(), publicId))?.model
    if (!model) notFound()
    return (
      <>
        <PageHeader
          title={`Add files to ${model.name}`}
          description="Add another part, a different print profile or a picture. The files become part of this model."
        />
        <AddToModel
          publicId={model.public_id}
          name={model.name}
          libraryId={model.library_id}
          blocked={
            model.is_package
              ? 'This is a package. Add files to one of the models inside it instead.'
              : model.missing_at
                ? 'This model was not found on disk at the last scan. Scan its library first.'
                : model.library_writable
                  ? null
                  : `${model.library_name} is read-only, so PrintBench cannot add files to it.`
          }
        />
      </>
    )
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

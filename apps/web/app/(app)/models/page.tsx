import Link from 'next/link'
import { Boxes, ChevronLeft, ChevronRight, HardDrive } from 'lucide-react'
import { getDb } from '@pb/db'
import { listModelPage } from '@pb/core'
import { PageHeader } from '@/components/shell/page-header'
import { EmptyState } from '@/components/ui/empty-state'
import { Button } from '@/components/ui/button'
import { ModelCard, formatDimensions } from '@/components/model/model-card'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Models' }

const PAGE_SIZE = 48

/** Keyset-paginated by (name, id); see listModelPage for why. */
export default async function ModelsPage({
  searchParams,
}: {
  searchParams: Promise<{ after?: string; afterId?: string; before?: string }>
}) {
  const params = await searchParams
  const db = getDb()

  const afterName = params.after
  const afterId = params.afterId

  const { rows, hasMore, total } = await listModelPage(db, {
    after: afterName && afterId ? { name: afterName, id: afterId } : undefined,
    limit: PAGE_SIZE,
  })
  const last = rows[rows.length - 1]

  if (total === 0) {
    return (
      <>
        <PageHeader title="Models" />
        <EmptyState
          icon={<HardDrive />}
          title="Nothing indexed yet"
          description="Add a library and run a scan, and your models will appear here."
          action={
            <Button asChild>
              <Link href="/admin/libraries">Go to libraries</Link>
            </Button>
          }
        />
      </>
    )
  }

  return (
    <>
      <PageHeader
        title="Models"
        description={`${new Intl.NumberFormat('en-GB').format(total)} in your library`}
      />

      {rows.length === 0 ? (
        <EmptyState
          icon={<Boxes />}
          title="Nothing on this page"
          description="You have reached the end of the list."
          action={
            <Button asChild variant="secondary">
              <Link href="/models">Back to the start</Link>
            </Button>
          }
        />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
            {rows.map((row) => (
              <ModelCard
                key={row.id}
                publicId={row.public_id}
                name={row.name}
                path={row.path}
                fileCount={row.file_count}
                totalSize={Number(row.total_size)}
                libraryName={row.library_name}
                previewExtension={row.preview_extension}
                isPackage={row.is_package}
                previewImageFileId={row.preview_image_file_id}
                thumbFileId={row.thumb_file_id}
                thumbKey={row.thumb_key}
                dimensions={formatDimensions(
                  Number(row.bbox_x ?? 0),
                  Number(row.bbox_y ?? 0),
                  Number(row.bbox_z ?? 0),
                )}
              />
            ))}
          </div>

          <nav className="mt-8 flex items-center justify-between" aria-label="Pagination">
            <Button asChild variant="secondary" size="sm" disabled={!afterName}>
              <Link href="/models">
                <ChevronLeft />
                First page
              </Link>
            </Button>

            {hasMore && last && (
              <Button asChild variant="secondary" size="sm">
                <Link href={`/models?after=${encodeURIComponent(last.name)}&afterId=${last.id}`}>
                  Next
                  <ChevronRight />
                </Link>
              </Button>
            )}
          </nav>
        </>
      )}
    </>
  )
}

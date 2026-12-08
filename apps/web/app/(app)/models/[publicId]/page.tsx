import Link from 'next/link'
import type { Route } from 'next'
import { notFound } from 'next/navigation'
import { headers } from 'next/headers'
import { Box, Boxes, FileStack, FolderOpen, HardDrive, Layers, Package } from 'lucide-react'
import { getDb } from '@pb/db'
import { getSessionUser } from '@pb/auth'
import {
  can,
  canSendToPrinter,
  collectionsForModel,
  getSettings,
  isLiked,
  listCollections,
  listNotes,
  listPhotos,
  listPrints,
  listSpools,
  getModelDetail,
  modelNameByPublicId,
  type ModelFileRow,
  openRequestsForModel,
  printStats,
  printSuggestions,
  slicersFor,
  MAX_PHOTOS_PER_MODEL,
} from '@pb/core'
import { PageHeader } from '@/components/shell/page-header'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { formatBytes, formatDimensions } from '@/components/model/model-card'
import { ModelPreview } from '@/components/viewer/model-preview'
import { DownloadModelButton } from './download-button'
import { ModelEditor } from './model-editor'
import { FileTree } from './file-tree'
import { PrintHistory } from './print-history'
import { ShareButton } from './share-button'
import { DeleteButton } from './delete-button'
import { MoveButton } from './move-button'
import { LikeButton } from './like-button'
import { CollectionPicker } from './collection-picker'
import { QueueButton } from './queue-button'
import { OpenInSlicer } from './open-in-slicer'
import { ModelNotes } from './notes'
import { ModelPhotos } from './photos'

export const dynamic = 'force-dynamic'

/** How a linked print reads in the notes dropdown and on a note's badge. */
const PRINT_OUTCOME: Record<string, string> = {
  success: 'Printed',
  failed: 'Failed print',
  partial: 'Partial print',
  in_progress: 'Print in progress',
}

type FileRow = ModelFileRow

export async function generateMetadata({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = await params
  return { title: (await modelNameByPublicId(getDb(), publicId)) ?? 'Model' }
}

export default async function ModelPage({ params }: { params: Promise<{ publicId: string }> }) {
  const { publicId } = await params
  const db = getDb()

  const detail = await getModelDetail(db, publicId)
  if (!detail) notFound()
  const { model, packageChildren, parentPackage, files, links, creator, creatorId, tags } = detail

  // The editor enforces a single Original model page link, but imported or
  // hand-edited sidecars can contain duplicates. Treat only the first matching
  // row as the primary source so every additional URL remains visible.
  const sourceLinkIndex = links.findIndex((link) => link.title === 'Original model page')
  const sourceLink = sourceLinkIndex >= 0 ? links[sourceLinkIndex] : undefined
  const additionalLinks = links.filter((link, index) => {
    if (index === sourceLinkIndex) return false
    if (link.title !== 'Original model page') return true

    try {
      return ['https:', 'http:'].includes(new URL(link.url).protocol)
    } catch {
      return false
    }
  })

  // Grouping by category makes a 40-file model legible; a flat list does not.
  const byCategory = new Map<string, FileRow[]>()
  for (const file of files) {
    const list = byCategory.get(file.category) ?? []
    list.push(file)
    byCategory.set(file.category, list)
  }

  const CATEGORY_ORDER = ['model', 'image', 'slicer', 'document', 'archive', 'video', 'other']
  const CATEGORY_LABELS: Record<string, string> = {
    model: '3D models',
    image: 'Images',
    slicer: 'Sliced files',
    document: 'Documents',
    archive: 'Archives',
    video: 'Video',
    other: 'Other',
  }

  const presupportedCount = files.filter((f) => f.presupported).length

  const user = await getSessionUser()
  const policyUser = { id: user?.id ?? '', role: user?.role ?? null }
  const canEdit = can(policyUser, 'model:edit')
  const canLogPrints = can(policyUser, 'print:log')
  const canSend = can(policyUser, 'printhost:send')

  const canQueue = can(policyUser, 'request:create')

  const [prints, stats, suggestions, settings, memberships, liked, queued, spools, notes, photos] =
    await Promise.all([
      listPrints(db, { modelId: model.id, limit: 50 }),
      printStats(db, model.id),
      printSuggestions(db),
      getSettings(db),
      collectionsForModel(db, model.id),
      user ? isLiked(db, user.id, model.id) : Promise.resolve(false),
      canQueue ? openRequestsForModel(db, model.id) : Promise.resolve([]),
      canLogPrints ? listSpools(db) : Promise.resolve([]),
      listNotes(db, model.id),
      listPhotos(db, model.id),
    ])

  /*
   * A note is authored, so who may change one depends on who wrote it, not on
   * the role alone. Resolved here with the same can() the server action
   * enforces with, so the buttons and the action cannot disagree.
   */
  const noteViews = notes.map((note) => ({
    id: note.id,
    body: note.body,
    printRunId: note.printRunId,
    authorName: note.authorName,
    createdAt: note.createdAt.toISOString(),
    updatedAt: note.updatedAt.toISOString(),
    canManage: can(policyUser, 'note:manage', { userId: note.userId }),
  }))

  const NOTE_DATE = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })

  const notePrintOptions = prints.map((print) => ({
    id: print.id,
    label: `${PRINT_OUTCOME[print.status] ?? 'Print'} · ${NOTE_DATE.format(
      print.startedAt ?? print.createdAt,
    )}`,
  }))

  // Same ownership rule as notes: the uploader may change their own, and only
  // an admin may change someone else's.
  const photoViews = photos.map((photo) => ({
    id: photo.id,
    caption: photo.caption,
    printRunId: photo.printRunId,
    uploaderName: photo.uploaderName,
    width: photo.width,
    height: photo.height,
    createdAt: photo.createdAt.toISOString(),
    canManage: can(policyUser, 'photo:manage', { userId: photo.userId }),
  }))

  const canCollect = can(policyUser, 'collection:edit')
  const allCollections = canCollect ? await listCollections(db) : []

  // The largest rendered mesh represents the model, and its dimensions are the
  // ones worth showing — a support-only variant is not what people measure.
  const hero = files
    .filter((f) => f.thumb_state === 'ok' && !f.missing_at)
    .sort((a, b) => Number(b.size) - Number(a.size))[0]

  const selectedPreview = model.preview_file_id
    ? files.find((file) => file.id === model.preview_file_id && !file.missing_at)
    : undefined
  const selectedImage = selectedPreview?.category === 'image' ? selectedPreview : undefined

  const heroDimensions = formatDimensions(
    Number(model.bbox_x ?? 0),
    Number(model.bbox_y ?? 0),
    Number(model.bbox_z ?? 0),
  )

  const licenceExpiry = model.license_expires_at
    ? (() => {
        const parts = model.license_expires_at.split('-')
        const year = Number(parts[0])
        const month = Number(parts[1])
        const day = Number(parts[2])
        const expiresAt = Date.UTC(year, month - 1, day)
        const now = new Date()
        const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
        const daysRemaining = Math.floor((expiresAt - today) / 86_400_000)

        return {
          label: new Intl.DateTimeFormat('en-GB', {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
            timeZone: 'UTC',
          }).format(new Date(expiresAt)),
          expired: daysRemaining < 0,
          expiringSoon: daysRemaining >= 0 && daysRemaining <= 30,
        }
      })()
    : null

  /*
   * The viewer needs a mesh we can parse in the browser, which is not
   * necessarily the file chosen as the preview — that may well be an image the
   * creator supplied. Largest wins: a support-only variant is rarely the one
   * someone wants to inspect.
   */
  /*
   * Opening a file in a slicer is the thing most people came to do, so it
   * belongs beside Download rather than only on a file row inside a collapsed
   * folder. Supports and other extras are legitimate choices, so the button
   * offers every file a slicer can take rather than guessing one.
   */
  const slicerFiles = files
    .filter((f) => !f.missing_at && slicersFor(f.extension).length > 0)
    .sort((a, b) => Number(b.size) - Number(a.size))
    .map((f) => ({ id: f.id, filename: f.filename }))

  const VIEWABLE = new Set(['stl', '3mf', 'obj', 'ply'])
  const viewable = files
    .filter((f) => !f.missing_at && VIEWABLE.has(f.extension.toLowerCase()))
    .sort((a, b) => Number(b.size) - Number(a.size))[0]

  /*
   * Built here rather than in the client component: only the server knows the
   * configured public address, and a link built from window.location would be
   * wrong behind a proxy.
   */
  const requestHeaders = await headers()
  const appOrigin =
    process.env.APP_URL?.replace(/\/+$/, '') ??
    `${requestHeaders.get('x-forwarded-proto') ?? 'http'}://${
      requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host') ?? 'localhost:3000'
    }`

  return (
    <>
      <nav className="mb-4 flex items-center gap-1.5 text-sm text-[var(--color-ink-muted)]">
        <Link href="/models" className="hover:text-[var(--color-ink)]">
          Models
        </Link>
        {parentPackage && (
          <>
            <span aria-hidden>/</span>
            <Link
              href={`/models/${parentPackage.public_id}` as Route}
              className="truncate hover:text-[var(--color-ink)]"
            >
              {parentPackage.name}
            </Link>
          </>
        )}
        <span aria-hidden>/</span>
        <span className="truncate text-[var(--color-ink)]">{model.name}</span>
      </nav>

      <PageHeader
        title={model.name}
        actions={
          model.missing_at ? (
            <Badge tone="danger">Missing from disk</Badge>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              {model.is_package && (
                <Badge tone="accent">
                  <Package className="size-3" />
                  Package
                </Badge>
              )}
              <Badge tone="neutral">
                <FileStack className="size-3" />
                {model.file_count} files · {formatBytes(Number(model.total_size))}
              </Badge>
              {user && <LikeButton publicId={model.public_id} liked={liked} />}
              {canQueue && !model.is_package && (
                <QueueButton
                  modelId={model.id}
                  modelPublicId={model.public_id}
                  modelName={model.name}
                  openCount={queued.length}
                />
              )}
              {canCollect && (
                <CollectionPicker
                  publicId={model.public_id}
                  collections={allCollections.map((c) => ({ id: c.id, name: c.name }))}
                  memberOf={memberships.map((c) => c.id)}
                />
              )}
              {settings.publicSharing && canEdit && !model.is_package && (
                <ShareButton
                  publicId={model.public_id}
                  shared={model.share_token != null}
                  shareUrl={model.share_token ? `${appOrigin}/share/${model.share_token}` : null}
                />
              )}
              {canEdit && !model.is_package && (
                <MoveButton
                  publicId={model.public_id}
                  name={model.name}
                  libraryName={model.library_name}
                />
              )}
              {can(policyUser, 'model:delete') && !model.is_package && (
                <DeleteButton
                  publicId={model.public_id}
                  name={model.name}
                  libraryName={model.library_name}
                  fileCount={model.file_count}
                  canDeleteFiles={model.library_writable}
                />
              )}
              <ModelEditor
                publicId={model.public_id}
                canEdit={canEdit}
                initial={{
                  name: model.name,
                  notes: model.notes,
                  license: model.license,
                  licenseUrl: model.license_url,
                  licenseExpiresAt: model.license_expires_at,
                  commercialUse: model.commercial_use,
                  licenseNotes: model.license_notes,
                  creator,
                  tags,
                  links: links.map((link) => ({
                    title: link.title,
                    url: link.url,
                  })),
                }}
              />
              <OpenInSlicer files={slicerFiles} label="Open in slicer" variant="secondary" />
              <DownloadModelButton publicId={model.public_id} />
            </div>
          )
        }
      />

      {model.missing_at && (
        <Card className="mb-6 border-[var(--color-danger)]">
          <CardContent className="p-4 text-sm">
            <p className="font-medium text-[var(--color-danger)]">
              This model was not found during the last scan.
            </p>
            <p className="mt-1 text-[var(--color-ink-muted)]">
              Its record is kept for 30 days in case the folder comes back. Nothing has been
              deleted. If the drive is unmounted, remount it and scan again.
            </p>
          </CardContent>
        </Card>
      )}

      {/*
        min-w-0 on both columns: a grid item's automatic minimum size is its
        min-content width, and a full path like
        "presupported/dragon_knight_body_v3_final.stl" has no break opportunity
        — without this the column grows to fit it and the page scrolls
        sideways on a phone, however much the file rows truncate.
      */}
      <div className="grid gap-6 lg:grid-cols-[1fr_260px]">
        <div className="min-w-0 space-y-6">
          {(viewable || selectedImage || hero) && (
            <ModelPreview
              key={model.public_id}
              name={model.name}
              imageUrl={
                selectedImage
                  ? `/api/files/${selectedImage.id}/raw?inline=1`
                  : hero
                    ? `/api/files/${hero.id}/thumb?v=${encodeURIComponent(hero.thumb_key ?? '')}`
                    : null
              }
              model={
                viewable
                  ? {
                      fileId: viewable.id,
                      format: viewable.extension.toLowerCase() as 'stl' | '3mf' | 'obj' | 'ply',
                      fileSize: Number(viewable.size),
                      filename: viewable.filename.split('/').pop() ?? viewable.filename,
                      thumbnailFileId: hero?.id ?? null,
                      thumbnailKey: hero?.thumb_key ?? null,
                      maxBytes: settings.viewerMaxBytes,
                    }
                  : null
              }
            />
          )}

          {model.notes && (
            <Card>
              <details className="p-4">
                <summary className="cursor-pointer text-sm font-semibold">Description</summary>
                <p className="mt-2 whitespace-pre-wrap break-words text-sm text-[var(--color-ink-muted)]">
                  {model.notes}
                </p>
              </details>
            </Card>
          )}

          {model.is_package && packageChildren.length > 0 && (
            <section>
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
                <Boxes className="size-4" />
                Models in this package
                <span className="font-normal text-[var(--color-ink-faint)]">
                  {packageChildren.length}
                </span>
              </h2>
              <Card className="overflow-hidden">
                <ul className="divide-y divide-[var(--color-border)]">
                  {packageChildren.map((child) => (
                    <li key={child.public_id}>
                      <Link
                        href={`/models/${child.public_id}` as Route}
                        className="flex items-center gap-3 px-4 py-3 hover:bg-[var(--color-surface-2)]"
                      >
                        <Box className="size-4 shrink-0 text-[var(--color-ink-faint)]" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{child.name}</span>
                          <span className="block truncate text-xs text-[var(--color-ink-faint)]">
                            {child.path.slice(model.path.length + 1)}
                          </span>
                        </span>
                        <span className="shrink-0 text-xs text-[var(--color-ink-muted)]">
                          {child.file_count} files · {formatBytes(Number(child.total_size))}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </Card>
            </section>
          )}

          {CATEGORY_ORDER.filter((category) => byCategory.has(category)).map((category) => (
            <section key={category}>
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
                {category === 'model' ? <Box className="size-4" /> : <Layers className="size-4" />}
                {CATEGORY_LABELS[category]}
                <span className="font-normal text-[var(--color-ink-faint)]">
                  {byCategory.get(category)!.length}
                </span>
              </h2>

              <Card className="overflow-hidden">
                <FileTree
                  files={byCategory.get(category)!.map((file) => ({
                    id: file.id,
                    filename: file.filename,
                    extension: file.extension,
                    size: file.size,
                    presupported: file.presupported,
                    missing_at: file.missing_at,
                    triangle_count: file.triangle_count,
                    canOpenInSlicer: slicersFor(file.extension).length > 0,
                    canSendToPrinter: canSend && canSendToPrinter(file.extension),
                  }))}
                />
              </Card>
            </section>
          ))}

          {!model.is_package && (
            <PrintHistory
              publicId={model.public_id}
              canLog={canLogPrints}
              files={files
                .filter((file) => !file.missing_at)
                .map((file) => ({ id: file.id, filename: file.filename }))}
              suggestions={suggestions}
              spools={spools}
              stats={{
                ...stats,
                lastPrintedAt: stats.lastPrintedAt?.toISOString() ?? null,
              }}
              prints={prints.map((print) => ({
                ...print,
                startedAt: print.startedAt?.toISOString() ?? null,
                finishedAt: print.finishedAt?.toISOString() ?? null,
                createdAt: print.createdAt.toISOString(),
              }))}
            />
          )}

          <ModelPhotos
            publicId={model.public_id}
            photos={photoViews}
            prints={notePrintOptions}
            canUpload={can(policyUser, 'photo:create')}
            full={photos.length >= MAX_PHOTOS_PER_MODEL}
          />

          <ModelNotes
            publicId={model.public_id}
            notes={noteViews}
            prints={notePrintOptions}
            canCreate={can(policyUser, 'note:create')}
          />
        </div>

        <aside className="min-w-0 space-y-4">
          <Card>
            <CardContent className="space-y-3 p-4 text-sm">
              <p className="text-xs font-semibold uppercase tracking-wide text-[var(--color-ink-faint)]">
                Model Information
              </p>

              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                  Library
                </p>
                {/*
                 * A library has no page of its own: search filtered by library
                 * id is the library, with every facet and sort already there.
                 * The same route the library facet checkbox builds.
                 */}
                <Link
                  href={`/search?library=${encodeURIComponent(model.library_id)}` as Route}
                  className="mt-0.5 flex items-center gap-1.5 text-[var(--color-accent)] hover:underline"
                >
                  <HardDrive className="size-3.5 text-[var(--color-ink-faint)]" />
                  {model.library_name}
                </Link>
              </div>

              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                  Folder
                </p>
                <p className="mt-0.5 flex items-start gap-1.5 break-all font-mono text-xs">
                  <FolderOpen className="mt-0.5 size-3.5 shrink-0 text-[var(--color-ink-faint)]" />
                  {model.path}
                </p>
              </div>

              {heroDimensions && (
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                    Size
                  </p>
                  <p className="mt-0.5 tabular-nums">{heroDimensions}</p>
                </div>
              )}

              {presupportedCount > 0 && (
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                    Supports
                  </p>
                  <p className="mt-0.5">{presupportedCount} pre-supported files</p>
                </div>
              )}

              {creator && (
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                    Creator
                  </p>
                  <Link
                    href={`/search?creator=${encodeURIComponent(creatorId ?? '')}` as Route}
                    className="mt-0.5 block text-[var(--color-accent)] hover:underline"
                  >
                    {creator}
                  </Link>
                </div>
              )}

              {sourceLink && (
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                    Source
                  </p>
                  <a
                    href={sourceLink.url}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-0.5 block break-words text-[var(--color-accent)] hover:underline"
                  >
                    {sourceLink.title ?? sourceLink.host ?? 'Original model page'}
                  </a>
                </div>
              )}

              {memberships.length > 0 && (
                <div>
                  <p className="mb-1 text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                    Collections
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {memberships.map((collection) => (
                      <Link
                        key={collection.id}
                        href={`/collections/${collection.slug}` as Route}
                        className="rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-xs text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]"
                      >
                        {collection.name}
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              {tags.length > 0 && (
                <div>
                  <p className="mb-1 text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                    Tags
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {tags.map((tag) => (
                      <Link
                        key={tag}
                        href={`/search?q=${encodeURIComponent(tag)}` as Route}
                        className="rounded-full bg-[var(--color-surface-2)] px-2 py-0.5 text-xs text-[var(--color-ink-muted)] hover:text-[var(--color-ink)]"
                      >
                        {tag}
                      </Link>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardContent className="space-y-3 p-4 text-sm">
              <p className="text-xs font-semibold uppercase tracking-wide text-[var(--color-ink-faint)]">
                Licence
              </p>

              <div>
                {model.license_url ? (
                  <a
                    href={model.license_url}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-0.5 block break-words text-[var(--color-accent)] hover:underline"
                  >
                    {model.license ?? 'View licence'}
                  </a>
                ) : (
                  <p className="mt-0.5 text-[var(--color-ink-muted)]">
                    {model.license ?? 'Not recorded'}
                  </p>
                )}
              </div>

              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                  Commercial use
                </p>
                <p
                  className={
                    model.commercial_use === true
                      ? 'mt-0.5 text-[var(--color-success)]'
                      : model.commercial_use === false
                        ? 'mt-0.5 text-[var(--color-danger)]'
                        : 'mt-0.5 text-[var(--color-ink-muted)]'
                  }
                >
                  {model.commercial_use === true
                    ? 'Licensed'
                    : model.commercial_use === false
                      ? 'Not permitted'
                      : 'Not recorded'}
                </p>
              </div>

              {licenceExpiry && (
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                    Expiry
                  </p>
                  <p
                    className={
                      licenceExpiry.expired
                        ? 'mt-0.5 text-[var(--color-danger)]'
                        : licenceExpiry.expiringSoon
                          ? 'mt-0.5 text-[var(--color-warning)]'
                          : 'mt-0.5'
                    }
                  >
                    {licenceExpiry.label}
                    {licenceExpiry.expired
                      ? ' — Expired'
                      : licenceExpiry.expiringSoon
                        ? ' — Expiring soon'
                        : ''}
                  </p>
                </div>
              )}

              {model.license_notes && (
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
                    Notes
                  </p>
                  <p className="mt-0.5 whitespace-pre-wrap break-words text-[var(--color-ink-muted)]">
                    {model.license_notes}
                  </p>
                </div>
              )}
            </CardContent>
          </Card>

          {additionalLinks.length > 0 && (
            <Card>
              <CardContent className="space-y-3 p-4 text-sm">
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--color-ink-faint)]">
                  Additional Links
                </p>
                <div className="space-y-2">
                  {additionalLinks.map((link) => (
                    <a
                      key={link.url}
                      href={link.url}
                      target="_blank"
                      rel="noreferrer"
                      className="block break-words text-[var(--color-accent)] hover:underline"
                    >
                      {link.title === 'Original model page'
                        ? (link.host?.replace(/^www\./i, '') ?? 'Additional model page')
                        : (link.title ?? link.host ?? link.url)}
                    </a>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}
        </aside>
      </div>
    </>
  )
}

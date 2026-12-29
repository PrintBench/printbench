import Link from 'next/link'
import { sql } from 'drizzle-orm'
import {
  Boxes,
  ClipboardList,
  HardDrive,
  History,
  Printer,
  TriangleAlert,
  Wrench,
} from 'lucide-react'
import {
  OPEN_REQUEST_STATUSES,
  can,
  countEmptySpools,
  isDemoMode,
  listRequests,
  modelFormatSql,
  modelGeometrySql,
  modelThumbnailSql,
  printStats,
} from '@pb/core'
import { getSessionUser } from '@pb/auth'
import { readBambuDashboard } from '@pb/core/bambu-monitor'
import { getDb } from '@pb/db'
import { PageHeader } from '@/components/shell/page-header'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { EmptyState } from '@/components/ui/empty-state'
import { Stat } from '@/components/ui/stat'
import { Button } from '@/components/ui/button'
import { ModelCard, formatDimensions } from '@/components/model/model-card'
import { demoPrinterStatus } from '@/lib/demo-printer-status'
import { BambuPrinterStatus, DemoPrinterStatus } from './bambu-printer-status'
import { countMaintenanceDue } from '@/lib/maintenance'
import { readCameraDashboard } from '@pb/core/camera-pictures'

export const dynamic = 'force-dynamic'

async function counts() {
  const result = await getDb().execute<{
    libraries: number
    models: number
    files: number
    users: number
  }>(sql`
    SELECT
      (SELECT count(*)::int FROM libraries)                              AS libraries,
      (SELECT count(*)::int FROM models WHERE missing_at IS NULL)        AS models,
      (SELECT count(*)::int FROM model_files WHERE missing_at IS NULL)   AS files,
      (SELECT count(*)::int FROM "user")                                 AS users
  `)
  return result.rows[0] ?? { libraries: 0, models: 0, files: 0, users: 0 }
}

type RecentModel = {
  public_id: string
  name: string
  path: string
  file_count: number
  total_size: string
  library_name: string
  is_package: boolean
  preview_extension: string | null
  preview_photo_id: string | null
  preview_image_file_id: string | null
  thumb_file_id: string | null
  thumb_key: string | null
  bbox_x: string | null
  bbox_y: string | null
  bbox_z: string | null
}

/** The newest models, with whichever of their files has a rendered thumbnail. */
async function recentModels(): Promise<RecentModel[]> {
  const result = await getDb().execute<RecentModel>(sql`
    SELECT m.public_id, m.name, m.path, m.file_count, m.total_size, m.is_package,
           l.name AS library_name,
           ${modelFormatSql(sql`m.id`, sql`m.preview_file_id`)} AS preview_extension,
           CASE WHEN selected.category = 'image' THEN selected.id END AS preview_image_file_id,
           cover.id AS preview_photo_id, thumb.id AS thumb_file_id, thumb.thumb_key,
           geometry.bbox_x, geometry.bbox_y, geometry.bbox_z
    FROM models m
    JOIN libraries l ON l.id = m.library_id
    LEFT JOIN model_files selected ON selected.id = m.preview_file_id
    LEFT JOIN LATERAL (${modelGeometrySql(sql`m.id`, sql`m.preview_file_id`)}) geometry ON true
    LEFT JOIN LATERAL (${modelThumbnailSql(sql`m.id`, sql`m.preview_file_id`)}) thumb ON true
    LEFT JOIN model_photos cover ON cover.model_id = m.id AND cover.is_cover
    WHERE m.missing_at IS NULL
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 8
  `)
  return result.rows
}

type RecentPrint = {
  public_id: string
  model_name: string
  status: string
  printer_name: string | null
  material: string | null
  started_at: string | null
  created_at: string
}

async function recentPrints(): Promise<RecentPrint[]> {
  const result = await getDb().execute<RecentPrint>(sql`
    SELECT m.public_id, m.name AS model_name, p.status, p.printer_name, p.material,
           p.started_at, p.created_at
    FROM print_runs p JOIN models m ON m.id = p.model_id
    ORDER BY coalesce(p.started_at, p.created_at) DESC, p.created_at DESC
    LIMIT 6
  `)
  return result.rows
}

const NUMBER = new Intl.NumberFormat('en-GB')

export default async function DashboardPage() {
  const user = await getSessionUser()
  /*
   * The layout redirects when there is no session, but Next renders layout and
   * page concurrently — so this runs anyway, and asserting a user here throws
   * before the redirect lands. Rendering nothing is the honest answer.
   */
  if (!user) return null

  const policyUser = { id: user.id, role: user.role ?? 'viewer', banned: user.banned }
  const canManage = can(policyUser, 'library:manage')
  const demo = isDemoMode()

  const canQueue = can(policyUser, 'request:create')

  const [
    stats,
    prints,
    models,
    latestPrints,
    queued,
    printers,
    cameras,
    emptySpools,
    maintenanceDue,
  ] = await Promise.all([
    counts(),
    printStats(getDb()),
    recentModels(),
    recentPrints(),
    /*
     * Open requests, most urgent first. This is the one section that is a to-do
     * list rather than a record, so it sits above the rest — it is the reason
     * someone opens the dashboard before starting a print.
     */
    canQueue
      ? listRequests(getDb(), { status: [...OPEN_REQUEST_STATUSES], limit: 5 })
      : Promise.resolve([]),
    !demo && can(policyUser, 'printhost:view-status') ? readBambuDashboard(getDb()) : [],
    !demo && can(policyUser, 'printhost:view-status') ? readCameraDashboard(getDb()) : {},
    can(policyUser, 'filament:view') ? countEmptySpools(getDb()) : 0,
    can(policyUser, 'maintenance:log') ? countMaintenanceDue() : 0,
  ])

  return (
    <>
      <PageHeader
        title={`Welcome, ${user.name.split(' ')[0]}`}
        description="Your print library at a glance."
      />

      {demo ? (
        <DemoPrinterStatus initial={demoPrinterStatus()} />
      ) : (
        printers.length > 0 && <BambuPrinterStatus initial={printers} initialCameras={cameras} />
      )}

      {maintenanceDue > 0 && (
        <Card className="mb-6">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Wrench aria-hidden="true" className="size-4 shrink-0 text-[var(--color-warning)]" />
              {maintenanceDue === 1
                ? '1 printer maintenance task is due'
                : `${NUMBER.format(maintenanceDue)} printer maintenance tasks are due`}
            </div>
            <Button asChild variant="secondary" size="sm">
              <Link href="/maintenance">See what is due</Link>
            </Button>
          </CardContent>
        </Card>
      )}

      {emptySpools > 0 && (
        <Card className="mb-6">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="flex items-center gap-2 text-sm font-medium">
              <TriangleAlert
                aria-hidden="true"
                className="size-4 shrink-0 text-[var(--color-warning)]"
              />
              {emptySpools === 1
                ? '1 filament spool needs attention'
                : `${NUMBER.format(emptySpools)} filament spools need attention`}
            </div>
            <Button asChild variant="secondary" size="sm">
              <Link href="/filaments?stock=empty">Review empty spools</Link>
            </Button>
          </CardContent>
        </Card>
      )}

      <div className="mb-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Models" value={NUMBER.format(stats.models)} icon={Boxes} href="/models" />
        <Stat label="Files" value={NUMBER.format(stats.files)} icon={Wrench} />
        <Stat
          label={
            /*
             * Null, not zero, when nothing has settled: a print still running is
             * not a failed one, and a 0% badge on a new library reads as broken.
             */
            prints.successRate == null
              ? 'Prints logged'
              : `Prints logged · ${Math.round(prints.successRate * 100)}% success`
          }
          value={NUMBER.format(prints.total)}
          icon={History}
          href="/prints"
        />
        <Stat
          label="Libraries"
          value={NUMBER.format(stats.libraries)}
          icon={HardDrive}
          href={canManage ? '/admin/libraries' : undefined}
        />
      </div>

      {queued.length > 0 && (
        <section className="mb-8">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Waiting to print</h2>
            <Link href="/queue" className="text-sm text-[var(--color-accent)] hover:underline">
              Print queue
            </Link>
          </div>

          <Card className="overflow-hidden">
            <ul className="divide-y divide-[var(--color-border)]">
              {queued.map((request) => (
                <li key={request.id} className="flex items-center gap-3 px-4 py-2.5">
                  <ClipboardList className="size-4 shrink-0 text-[var(--color-ink-faint)]" />

                  <span className="shrink-0 font-mono text-xs text-[var(--color-ink-muted)]">
                    {request.reference}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm">
                    {request.modelPublicId ? (
                      <Link href={`/models/${request.modelPublicId}`} className="hover:underline">
                        {request.title}
                      </Link>
                    ) : (
                      request.title
                    )}
                  </span>
                  {/*
                    Outside the truncating span: inside it, a long title ate the
                    whole line and pushed the quantity off the screen, which is
                    the one number that changes what you do about the request.
                  */}
                  {request.quantity > 1 && (
                    <span className="shrink-0 text-sm text-[var(--color-ink-faint)]">
                      × {request.quantity}
                    </span>
                  )}

                  {request.requestedBy && (
                    <span className="hidden shrink-0 text-xs text-[var(--color-ink-muted)] sm:inline">
                      for {request.requestedBy}
                    </span>
                  )}
                  {request.status === 'printing' && (
                    <Badge tone="accent">{request.printer?.name ?? 'On the printer'}</Badge>
                  )}
                  {request.status === 'failed' && <Badge tone="danger">Failed</Badge>}
                  {request.status === 'reprint' && <Badge tone="accent">Re-print</Badge>}
                  {request.priority === 'high' && request.status !== 'printing' && (
                    <Badge tone="danger">Urgent</Badge>
                  )}
                </li>
              ))}
            </ul>
          </Card>
        </section>
      )}

      {stats.libraries === 0 ? (
        <EmptyState
          icon={<HardDrive />}
          title="No libraries yet"
          description={
            canManage
              ? 'Point PrintBench at a folder of STL and 3MF files and it will index them in place. Your files are never moved or renamed.'
              : 'An admin needs to add a library before anything appears here.'
          }
          action={
            canManage ? (
              <Button asChild>
                <Link href="/admin/libraries/new">Add a library</Link>
              </Button>
            ) : undefined
          }
        />
      ) : models.length === 0 ? (
        <EmptyState
          icon={<Boxes />}
          title="Nothing indexed yet"
          description="The library is there but empty. Run a scan to populate it."
          action={
            canManage ? (
              <Button asChild variant="secondary">
                <Link href="/admin/libraries">Go to libraries</Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <section className="mb-8">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Recently added</h2>
            <Link href="/models" className="text-sm text-[var(--color-accent)] hover:underline">
              All models
            </Link>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {models.map((model) => (
              <ModelCard
                key={model.public_id}
                publicId={model.public_id}
                name={model.name}
                path={model.path}
                fileCount={model.file_count}
                totalSize={Number(model.total_size)}
                libraryName={model.library_name}
                isPackage={model.is_package}
                previewExtension={model.preview_extension}
                previewPhotoId={model.preview_photo_id}
                previewImageFileId={model.preview_image_file_id}
                thumbFileId={model.thumb_file_id}
                thumbKey={model.thumb_key}
                dimensions={formatDimensions(
                  Number(model.bbox_x ?? 0),
                  Number(model.bbox_y ?? 0),
                  Number(model.bbox_z ?? 0),
                )}
              />
            ))}
          </div>
        </section>
      )}

      {latestPrints.length > 0 && (
        <section>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Latest prints</h2>
            <Link href="/prints" className="text-sm text-[var(--color-accent)] hover:underline">
              Print history
            </Link>
          </div>

          <Card className="overflow-hidden">
            <ul className="divide-y divide-[var(--color-border)]">
              {latestPrints.map((print, index) => (
                <li
                  key={`${print.public_id}-${index}`}
                  className="flex items-center gap-3 px-4 py-2.5"
                >
                  <Printer className="size-4 shrink-0 text-[var(--color-ink-faint)]" />
                  <Link
                    href={`/models/${print.public_id}`}
                    className="min-w-0 flex-1 truncate text-sm hover:underline"
                  >
                    {print.model_name}
                  </Link>
                  <span className="hidden shrink-0 text-xs text-[var(--color-ink-muted)] sm:inline">
                    {[print.printer_name, print.material].filter(Boolean).join(' · ')}
                  </span>
                  <span className="shrink-0 text-xs text-[var(--color-ink-faint)]">
                    {new Date(print.started_at ?? print.created_at).toLocaleDateString('en-GB', {
                      day: 'numeric',
                      month: 'short',
                    })}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        </section>
      )}
    </>
  )
}

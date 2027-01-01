import Link from 'next/link'
import { notFound } from 'next/navigation'
import { z } from 'zod'
import { Clock, ClipboardList, Cylinder, History } from 'lucide-react'
import {
  can,
  getProject,
  listFilamentsOnHand,
  listMaterialChoices,
  listModelPage,
  listPrints,
  listProjectChoices,
  listProjectMaterials,
  listQueuePrinters,
  listRequesters,
  listRequests,
} from '@pb/core'
import { listCameraPicturesForPrints } from '@pb/core/camera-pictures'
import { getSessionUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { ModelCard, formatDimensions } from '@/components/model/model-card'
import { PageHeader } from '@/components/shell/page-header'
import { NotPermitted } from '@/components/shell/not-permitted'
import { Badge } from '@/components/ui/badge'
import { Card } from '@/components/ui/card'
import { Stat } from '@/components/ui/stat'
import {
  PrintTimeline,
  formatDuration,
  formatGrams,
  toTimelinePrint,
} from '../../prints/print-timeline'
import { Day, RequestRow } from '../../queue/request-row'
import { toQueueRow } from '../../queue/rows'
import {
  addModel,
  addPrint,
  addRequestToProject,
  findModelsToAdd,
  findPrintsToAdd,
  findRequestsToAdd,
  setModel,
  setPrint,
} from '../actions'
import { ProjectControls } from '../project-form'
import { ProjectStatusBadge } from '../status-badge'
import { Materials } from './materials'
import { AddToProject, NewProjectRequest, RemoveFromProject } from './project-items'

export const dynamic = 'force-dynamic'

/** The most of one kind shown at once, which is also the most the lists will read. */
const SHOWN = 200

const idOf = (value: string) => z.uuid().safeParse(value).data

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser()
  const id = idOf((await params).id)
  const allowed = can({ id: user?.id ?? '', role: user?.role ?? null }, 'project:view')
  const project = id && allowed ? await getProject(getDb(), id) : null
  return { title: project?.name ?? 'Project' }
}

export default async function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser()
  const policyUser = { id: user?.id ?? '', role: user?.role ?? null }
  if (!user || !can(policyUser, 'project:view')) return <NotPermitted what="projects" />

  const id = idOf((await params).id)
  const db = getDb()
  const project = id ? await getProject(db, id) : null
  if (!project) notFound()

  const canEdit = can(policyUser, 'project:edit')
  const canRun = can(policyUser, 'request:manage')
  const [models, requests, prints, materials, choices, people, printers, filaments, projects] =
    await Promise.all([
      listModelPage(db, { limit: SHOWN, filter: { projectId: project.id } }),
      listRequests(db, { projectId: project.id, limit: SHOWN }),
      listPrints(db, { projectId: project.id, limit: SHOWN }),
      listProjectMaterials(db, project.id),
      canEdit ? listMaterialChoices(db, project.id) : [],
      listRequesters(db),
      canRun ? listQueuePrinters(db) : [],
      listFilamentsOnHand(db),
      canEdit ? listProjectChoices(db) : [],
    ])
  const cameraPictures = await listCameraPicturesForPrints(
    db,
    prints.map((print) => print.id),
  )

  // A finished project is not offered elsewhere, but on its own page it has to be.
  const offered = projects.some((choice) => choice.id === project.id)
    ? projects
    : [{ id: project.id, name: project.name }, ...projects]
  const options = {
    people: people.map(({ name }) => name),
    printers,
    filaments,
    projects: canEdit ? offered : [],
  }
  const asked = project.openRequests + project.doneRequests
  const now = new Date()

  return (
    <>
      <nav className="mb-4 flex items-center gap-1.5 text-sm text-[var(--color-ink-muted)]">
        <Link href="/projects" className="hover:text-[var(--color-ink)]">
          Projects
        </Link>
        <span aria-hidden>/</span>
        <span className="truncate text-[var(--color-ink)]">{project.name}</span>
      </nav>

      <PageHeader
        title={project.name}
        description={
          project.notes ? <span className="whitespace-pre-line">{project.notes}</span> : undefined
        }
        actions={
          <>
            {project.dueAt && (
              <span className="text-sm text-[var(--color-ink-muted)]">
                Due <Day value={project.dueAt.toISOString()} />
              </span>
            )}
            {project.overdue && <Badge tone="danger">Overdue</Badge>}
            <ProjectStatusBadge status={project.status} />
          </>
        }
      />

      {canEdit && (
        <ProjectControls
          project={{
            id: project.id,
            name: project.name,
            notes: project.notes ?? '',
            status: project.status,
            dueAt: project.dueAt?.toISOString() ?? null,
          }}
        />
      )}

      <div className="mb-8 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Requests printed"
          value={`${project.doneRequests} of ${asked}`}
          icon={ClipboardList}
        />
        <Stat label="Prints" value={String(project.printCount)} icon={History} />
        <Stat
          // A bare number, as elsewhere: an instance has one owner and one currency.
          label={
            project.filamentCost === null
              ? 'Filament used'
              : `Filament used, costing ${project.filamentCost.toFixed(2)}`
          }
          value={formatGrams(project.filamentG)}
          icon={Cylinder}
        />
        <Stat label="Time printing" value={formatDuration(project.durationMin)} icon={Clock} />
      </div>

      <div className="space-y-10">
        <Section title="Models" total={models.total}>
          {canEdit && (
            <div className="mb-3">
              <AddToProject
                label="Add models"
                placeholder="Search your library"
                find={findModelsToAdd.bind(null, project.id)}
                add={addModel.bind(null, project.id)}
                needsQuery
              />
            </div>
          )}
          {models.rows.length === 0 ? (
            <Nothing>No models yet.</Nothing>
          ) : (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4">
              {models.rows.map((model) => (
                <div key={model.id} className="relative">
                  <ModelCard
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
                  {canEdit && (
                    <RemoveFromProject
                      name={model.name}
                      remove={setModel.bind(null, project.id, model.id, false)}
                      className="absolute right-2 top-2"
                    />
                  )}
                </div>
              ))}
            </div>
          )}
        </Section>

        <Section title="Requests" total={requests.length}>
          {canEdit && (
            <NewProjectRequest projectId={project.id} options={options}>
              <AddToProject
                label="Add from the queue"
                placeholder="Search the print queue"
                find={findRequestsToAdd}
                add={addRequestToProject.bind(null, project.id)}
              />
            </NewProjectRequest>
          )}
          {requests.length === 0 ? (
            <Nothing>No requests yet.</Nothing>
          ) : (
            <Card>
              <ul className="divide-y divide-[var(--color-border)]">
                {requests.map((request) => (
                  <RequestRow
                    key={request.id}
                    request={toQueueRow(request, user.id, now)}
                    options={options}
                    canRun={canRun}
                    showProject={false}
                  />
                ))}
              </ul>
            </Card>
          )}
        </Section>

        <Section title="Prints" total={project.printCount}>
          {canEdit && (
            <div className="mb-3">
              <AddToProject
                label="Add prints"
                placeholder="Search the print history"
                find={findPrintsToAdd}
                add={addPrint.bind(null, project.id)}
              />
            </div>
          )}
          {prints.length === 0 ? (
            <Nothing>
              No prints yet. Requests printed from the queue are added by themselves.
            </Nothing>
          ) : (
            <Card className="overflow-hidden">
              <PrintTimeline
                prints={prints.map((print) =>
                  toTimelinePrint(print, cameraPictures.get(print.id)?.at(-1)?.id),
                )}
                action={
                  canEdit
                    ? (print) => (
                        <RemoveFromProject
                          name={`this print of ${print.modelName}`}
                          remove={setPrint.bind(null, project.id, print.id, false)}
                        />
                      )
                    : undefined
                }
              />
            </Card>
          )}
        </Section>

        {can(policyUser, 'filament:view') && (
          <Section title="Materials" total={materials.length}>
            <Materials
              projectId={project.id}
              materials={materials}
              choices={choices}
              canEdit={canEdit}
            />
          </Section>
        )}
      </div>
    </>
  )
}

function Section({
  title,
  total,
  children,
}: {
  title: string
  total: number
  children: React.ReactNode
}) {
  return (
    <section>
      <h2 className="mb-3 text-base font-semibold">
        {title}
        {total > 0 && (
          <span className="ml-2 text-sm font-normal tabular-nums text-[var(--color-ink-faint)]">
            {total}
          </span>
        )}
      </h2>
      {children}
      {total >= SHOWN && (
        <p className="mt-3 text-sm text-[var(--color-ink-muted)]">Showing the first {SHOWN}.</p>
      )}
    </section>
  )
}

function Nothing({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-[var(--color-ink-muted)]">{children}</p>
}

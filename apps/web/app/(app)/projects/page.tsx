import Link from 'next/link'
import type { Route } from 'next'
import { FolderKanban } from 'lucide-react'
import { can, listProjects, type ProjectSummary } from '@pb/core'
import { PROJECT_STATUSES, PROJECT_STATUS_LABELS, type ProjectStatus } from '@pb/core/projects'
import { getSessionUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { PageHeader } from '@/components/shell/page-header'
import { NotPermitted } from '@/components/shell/not-permitted'
import { Badge } from '@/components/ui/badge'
import { Card } from '@/components/ui/card'
import { EmptyState } from '@/components/ui/empty-state'
import { Day } from '../queue/request-row'
import { NewProject } from './project-form'
import { ProjectStatusBadge } from './status-badge'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Projects' }

export default async function ProjectsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>
}) {
  const user = await getSessionUser()
  const policyUser = { id: user?.id ?? '', role: user?.role ?? null }
  if (!can(policyUser, 'project:view')) return <NotPermitted what="projects" />

  const params = await searchParams
  const status = PROJECT_STATUSES.find((value) => value === params.status)
  const projects = await listProjects(getDb())
  const shown = status ? projects.filter((project) => project.status === status) : projects
  const canEdit = can(policyUser, 'project:edit')

  return (
    <>
      <PageHeader
        title="Projects"
        description="Keep the models, requests, prints and filament for one piece of work together."
      />

      {canEdit && (
        <div className="mb-6">
          <NewProject />
        </div>
      )}

      {projects.length > 0 && (
        <nav aria-label="Status" className="mb-4 flex flex-wrap gap-1.5">
          <Tab href="/projects" label="Everything" count={projects.length} current={!status} />
          {PROJECT_STATUSES.map((value: ProjectStatus) => (
            <Tab
              key={value}
              href={`/projects?status=${value}` as Route}
              label={PROJECT_STATUS_LABELS[value]}
              count={projects.filter((project) => project.status === value).length}
              current={status === value}
            />
          ))}
        </nav>
      )}

      {shown.length === 0 ? (
        <EmptyState
          icon={<FolderKanban className="size-6" />}
          title={projects.length === 0 ? 'No projects yet' : 'No projects with that status'}
          description={
            projects.length > 0
              ? 'Try another status.'
              : canEdit
                ? 'Start one for anything that takes more than a single print, such as a costume or an order for a market stall.'
                : 'A member or admin can create them.'
          }
        />
      ) : (
        <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {shown.map((project) => (
            <li key={project.id}>
              <ProjectCard project={project} />
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function Tab({
  href,
  label,
  count,
  current,
}: {
  href: Route
  label: string
  count: number
  current: boolean
}) {
  return (
    <Link
      href={href}
      aria-current={current ? 'page' : undefined}
      className={
        current
          ? 'rounded-full bg-[var(--color-accent-soft)] px-3 py-1 text-sm font-medium text-[var(--color-accent)]'
          : 'rounded-full px-3 py-1 text-sm text-[var(--color-ink-muted)] hover:bg-[var(--color-surface-2)]'
      }
    >
      {label}
      {count > 0 && <span className="ml-1.5 tabular-nums opacity-70">{count}</span>}
    </Link>
  )
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

function ProjectCard({ project }: { project: ProjectSummary }) {
  const requests = project.openRequests + project.doneRequests
  return (
    <Card className="h-full transition-shadow hover:shadow-[var(--shadow-card)]">
      <Link href={`/projects/${project.id}` as Route} className="flex h-full flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 break-words text-sm font-semibold">{project.name}</h2>
          <ProjectStatusBadge status={project.status} />
          {project.overdue && <Badge tone="danger">Overdue</Badge>}
        </div>
        {project.notes && (
          <p className="line-clamp-2 text-sm text-[var(--color-ink-muted)]">{project.notes}</p>
        )}
        <div className="mt-auto space-y-2 text-xs text-[var(--color-ink-muted)]">
          {requests > 0 && (
            <div>
              <p className="mb-1">
                {project.doneRequests} of {count(requests, 'request')} printed
              </p>
              <div aria-hidden className="h-1.5 rounded-full bg-[var(--color-surface-2)]">
                <div
                  className="h-full rounded-full bg-[var(--color-accent)]"
                  style={{ width: `${(project.doneRequests / requests) * 100}%` }}
                />
              </div>
            </div>
          )}
          <p>
            {count(project.modelCount, 'model')} · {count(project.printCount, 'print')}
            {project.dueAt && (
              <>
                {' · '}due <Day value={project.dueAt.toISOString()} />
              </>
            )}
          </p>
        </div>
      </Link>
    </Card>
  )
}

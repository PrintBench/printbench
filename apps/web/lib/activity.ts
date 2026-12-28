import { sql } from 'drizzle-orm'
import type { Database } from '@pb/db'
import type { UpdateStatus } from '@pb/core'
import { activityJobs, JOB } from '@pb/jobs'
import type { Db as IDatabase } from 'pg-boss'

export interface Activity {
  id: string
  kind: 'processing' | 'scan' | 'health' | 'update' | 'move'
  /** `available` is a standing notice, not work: it has no end of its own. */
  state: 'queued' | 'running' | 'completed' | 'failed' | 'available'
  label: string
  href: '/models' | '/admin/libraries' | '/admin/health' | '/admin/settings'
  count?: number
  failures?: number
  createdAt?: string
  /** The release being announced, so a dismissal survives a reload. */
  version?: string
}

/** The id is stable so one notice is reused as releases come and go. */
export const UPDATE_ACTIVITY_ID = 'update-available'

/**
 * The "a new version is out" notice, or nothing at all.
 *
 * Only an upgrade someone can act on is announced: a failed check, an
 * unreadable version and an up-to-date instance are all silence. The activity
 * feed is read every few seconds, and a row that says nothing new would be a
 * permanent fixture in the corner of the screen.
 */
export function updateActivity(status: UpdateStatus | null): Activity | null {
  if (!status?.updateAvailable || !status.latestVersion) return null
  return {
    id: UPDATE_ACTIVITY_ID,
    kind: 'update',
    state: 'available',
    label: `PrintBench ${status.latestVersion} is available`,
    href: '/admin/settings',
    version: status.latestVersion,
  }
}

/** Model counts include every library, even when none of its cards are mounted. */
export async function readActivity(
  db: Database,
  queueDb: IDatabase,
  includeOperations: boolean,
  trackedIds: string[] = [],
  moveOwner?: string,
): Promise<Activity[]> {
  const [models, allJobs] = await Promise.all([
    db.execute<{ pending: number; failed: number }>(sql`
      SELECT count(*) FILTER (WHERE pending)::int AS pending,
             count(*) FILTER (WHERE failed AND NOT pending)::int AS failed
      FROM (
        SELECT m.id,
          bool_or(f.thumb_state = 'pending') AS pending,
          bool_or(f.thumb_state = 'failed') AS failed
        FROM models m
        JOIN model_files f ON f.model_id = m.id
        WHERE m.missing_at IS NULL AND f.missing_at IS NULL AND f.previewable
          AND f.thumb_state IN ('pending', 'failed')
        GROUP BY m.id
      ) processing
    `),
    includeOperations || moveOwner
      ? activityJobs(queueDb, 'pgboss', trackedIds, moveOwner, includeOperations)
      : Promise.resolve([]),
  ])
  const { pending = 0, failed = 0 } = models.rows[0] ?? {}
  const activities: Activity[] = [
    {
      id: 'model-processing',
      kind: 'processing',
      state: pending ? 'running' : 'completed',
      label: pending
        ? `Processing ${pending} model${pending === 1 ? '' : 's'}…`
        : 'Model processing finished',
      href: '/models',
      count: pending,
      failures: failed,
    },
  ]
  for (const job of allJobs) {
    if (job.name !== JOB.modelMove && job.name !== JOB.modelMerge) continue
    const words =
      job.name === JOB.modelMove
        ? { done: 'Moved', todo: 'move', noun: 'Move', doing: 'Moving' }
        : {
            done: 'Merged models into',
            todo: 'merge models into',
            noun: 'Merge',
            doing: 'Merging models into',
          }
    const model = job.modelName ?? 'model'
    let state: Activity['state']
    let label: string
    if (job.state === 'completed' && !job.refusal) {
      state = 'completed'
      label = `${words.done} “${model}”`
    } else if (job.state === 'created' || job.state === 'retry') {
      state = 'queued'
      label = job.waiting
        ? `Waiting to ${words.todo} “${model}” until the libraries are free`
        : `${words.noun} queued for “${model}”`
    } else if (job.state === 'active') {
      state = 'running'
      label = `${words.doing} “${model}”…`
    } else {
      state = 'failed'
      label = `Could not ${words.todo} “${model}”. ${job.refusal ?? 'Check the worker log for details.'}`
    }
    activities.push({
      id: job.id,
      kind: 'move',
      state,
      label,
      href: '/models',
      createdAt: new Date(job.createdOn).toISOString(),
    })
  }
  if (includeOperations || moveOwner) {
    const returnedIds = new Set(allJobs.map((job) => job.id))
    for (const id of trackedIds) {
      if (!returnedIds.has(id))
        activities.push({
          id,
          kind: includeOperations ? 'scan' : 'move',
          state: 'failed',
          label: 'Background task status is no longer available',
          href: includeOperations ? '/admin/libraries' : '/models',
        })
    }
  }
  const jobs = allJobs.filter((job) => job.name !== JOB.modelMove && job.name !== JOB.modelMerge)
  if (!jobs.length) return activities

  const libraries = await db.execute<{ id: string; name: string }>(
    sql`SELECT id, name FROM libraries`,
  )
  const names = new Map(libraries.rows.map((library) => [library.id, library.name]))
  // A refused scan completes its queue job normally. Read its audit record so
  // an unmounted drive/mass disappearance cannot be announced as a success.
  const scans = await db.execute<{ library_id: string; started_at: Date; status: string }>(sql`
    SELECT library_id, started_at, status FROM scan_runs
    WHERE started_at >= ${new Date(Math.min(...jobs.map((job) => new Date(job.startedOn ?? job.createdOn).getTime())))}
    ORDER BY started_at DESC
  `)
  for (const job of jobs) {
    if (job.libraryId && !names.has(job.libraryId)) {
      if (trackedIds.includes(job.id))
        activities.push({
          id: job.id,
          kind: 'scan',
          state: 'failed',
          label: 'This task’s library is no longer available',
          href: '/admin/libraries',
        })
      continue
    }
    const kind = job.name === JOB.libraryScan ? 'scan' : 'health'
    let state: Activity['state'] =
      job.state === 'active'
        ? 'running'
        : job.state === 'created' || job.state === 'retry'
          ? 'queued'
          : job.state === 'completed'
            ? 'completed'
            : 'failed'
    if (kind === 'scan' && state === 'completed' && job.startedOn && job.completedOn) {
      const run = scans.rows.find(
        (scan) =>
          scan.library_id === job.libraryId &&
          new Date(scan.started_at) >= new Date(job.startedOn!) &&
          new Date(scan.started_at) <= new Date(job.completedOn!),
      )
      if (run && run.status !== 'succeeded') state = 'failed'
    }
    const target = job.libraryId ? `“${names.get(job.libraryId)}”` : 'libraries'
    const label =
      kind === 'scan'
        ? state === 'running'
          ? `Scanning ${target}…`
          : state === 'queued'
            ? `Scan queued for ${target}`
            : state === 'completed'
              ? `Scan finished for ${target}`
              : `Scan needs attention: ${target}`
        : state === 'running'
          ? `Checking health of ${target}…`
          : state === 'queued'
            ? `Health check queued for ${target}`
            : state === 'completed'
              ? `Health check finished for ${target}`
              : `Health check needs attention: ${target}`
    activities.push({
      id: job.id,
      kind,
      state,
      label,
      href: kind === 'scan' ? '/admin/libraries' : '/admin/health',
      createdAt: new Date(job.createdOn).toISOString(),
    })
  }
  return activities
}

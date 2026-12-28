import type { Db as IDatabase } from 'pg-boss'
import { JOB } from './names'

export interface ActivityJob {
  id: string
  name:
    typeof JOB.libraryScan | typeof JOB.healthDetect | typeof JOB.modelMove | typeof JOB.modelMerge
  modelName: string | null
  waiting: boolean
  refusal: string | null
  state: 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed'
  libraryId: string | null
  startedOn: Date | null
  createdOn: Date
  completedOn: Date | null
}

/** Read activity without bootstrapping the queue or exposing its payloads/errors. */
export async function activityJobs(
  db: IDatabase,
  schema = 'pgboss',
  trackedIds: string[] = [],
  moveOwner?: string,
  includeOperations = true,
): Promise<ActivityJob[]> {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) throw new Error('Invalid queue schema')
  const exists = await db.executeSql('SELECT to_regclass($1) AS table_name', [`${schema}.job`])
  if (!exists.rows[0]?.table_name) return []
  const result = await db.executeSql(
    `SELECT DISTINCT ON (coalesce(data->>'moveId', id::text))
            coalesce(data->>'moveId', id::text) AS id, name, state, data->>'libraryId' AS "libraryId",
            data->>'modelName' AS "modelName", data ? 'waitingSince' AS waiting,
            CASE WHEN state = 'completed' THEN output->>'refusal' END AS refusal,
            started_on AS "startedOn", created_on AS "createdOn", completed_on AS "completedOn"
     FROM "${schema}".job
     WHERE (name = ANY($1::text[]) OR (name = ANY($3::text[]) AND data->>'requestedBy' = $4))
       AND (state IN ('created', 'retry', 'active') OR completed_on > now() - interval '5 minutes'
            OR coalesce(data->>'moveId', id::text) = ANY($2::text[]))
     ORDER BY coalesce(data->>'moveId', id::text), created_on DESC, id DESC`,
    [
      includeOperations ? [JOB.libraryScan, JOB.healthDetect] : [],
      trackedIds,
      [JOB.modelMove, JOB.modelMerge],
      moveOwner ?? null,
    ],
  )
  return result.rows as ActivityJob[]
}

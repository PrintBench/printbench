'use server'

import { revalidatePath } from 'next/cache'
import {
  PolicyError,
  ProjectError,
  assertCan,
  createProject,
  deleteProject,
  getProject,
  listModelPage,
  listPrints,
  listRequests,
  quickSearch,
  removeProjectMaterial,
  setPrintProject,
  setProjectMaterial,
  setProjectModel,
  setRequestProject,
  updateProject,
  type ProjectStatus,
} from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'

type Result = { ok: true } | { ok: false; error: string }
type Editor = Awaited<ReturnType<typeof requireUser>>

/** What the project form sends. The browser decides when the day it is due ends. */
export interface ProjectFields {
  name: string
  notes: string
  status: ProjectStatus
  dueAt: string | null
}

async function requireEditor(): Promise<Editor> {
  const user = await requireUser()
  assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'project:edit')
  return user
}

const toInput = ({ dueAt, name, notes, status }: ProjectFields) => ({
  name,
  notes,
  status,
  dueAt: dueAt ? new Date(dueAt) : null,
})

export async function create(
  fields: ProjectFields,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  try {
    const user = await requireEditor()
    const { id } = await createProject(getDb(), toInput(fields), user.id)
    await audit(user, 'project.created', { type: 'project', id, label: fields.name.trim() })
    revalidatePath('/projects')
    return { ok: true, id }
  } catch (error) {
    return fail(error, 'Could not create the project.')
  }
}

export async function update(projectId: string, fields: ProjectFields): Promise<Result> {
  return change(projectId, {}, () => updateProject(getDb(), projectId, toInput(fields)))
}

export async function remove(projectId: string): Promise<Result> {
  try {
    const user = await requireEditor()
    const project = await getProject(getDb(), projectId)
    await deleteProject(getDb(), projectId)
    if (project) {
      await audit(user, 'project.deleted', { type: 'project', id: projectId, label: project.name })
    }
    revalidatePath('/projects')
    return { ok: true }
  } catch (error) {
    return fail(error, 'Could not delete the project.')
  }
}

export async function setModel(
  projectId: string,
  modelId: string,
  member: boolean,
): Promise<Result> {
  return change(projectId, { model: member ? 'added' : 'removed' }, () =>
    setProjectModel(getDb(), projectId, modelId, member),
  )
}

/* `add` and `remove` apart as well, because a client component is handed one bound to its project. */
export async function addModel(projectId: string, modelId: string): Promise<Result> {
  return setModel(projectId, modelId, true)
}

export async function addPrint(projectId: string, printId: string): Promise<Result> {
  return setPrint(projectId, printId, true)
}

export async function addRequestToProject(projectId: string, requestId: string): Promise<Result> {
  return change(projectId, { request: 'added' }, () =>
    setRequestProject(getDb(), requestId, projectId),
  )
}

export async function setPrint(
  projectId: string,
  printId: string,
  member: boolean,
): Promise<Result> {
  return change(projectId, { print: member ? 'added' : 'removed' }, () =>
    setPrintProject(getDb(), printId, member ? projectId : null),
  )
}

export async function setMaterial(
  projectId: string,
  filamentId: string,
  plannedG: number | null,
): Promise<Result> {
  return change(projectId, { material: 'planned' }, () =>
    setProjectMaterial(getDb(), projectId, filamentId, plannedG),
  )
}

export async function removeMaterial(projectId: string, filamentId: string): Promise<Result> {
  return change(projectId, { material: 'removed' }, () =>
    removeProjectMaterial(getDb(), projectId, filamentId),
  )
}

/* ------------------------------------------------ what could still be added */

export interface Candidate {
  id: string
  label: string
  detail: string | null
}

const OFFERED = 20

export async function findModelsToAdd(projectId: string, query: string): Promise<Candidate[]> {
  await requireEditor()
  const db = getDb()
  // Searched with the command palette's search, so the two rank alike.
  const [hits, members] = await Promise.all([
    quickSearch(db, query, 40),
    listModelPage(db, { limit: 1000, filter: { projectId } }),
  ])
  const already = new Set(members.rows.map((row) => row.id))
  return hits
    .filter((hit) => hit.kind === 'model' && !already.has(hit.id))
    .slice(0, OFFERED)
    .map((hit) => ({ id: hit.id, label: hit.label, detail: hit.detail }))
}

export async function findRequestsToAdd(query: string): Promise<Candidate[]> {
  await requireEditor()
  const requests = await listRequests(getDb(), { projectId: null, query, limit: OFFERED })
  return requests.map((request) => ({
    id: request.id,
    label: `${request.reference} ${request.title}`,
    detail: request.requestedBy,
  }))
}

export async function findPrintsToAdd(query: string): Promise<Candidate[]> {
  await requireEditor()
  const prints = await listPrints(getDb(), { projectId: null, query, limit: OFFERED })
  return prints.map((print) => ({
    id: print.id,
    label: print.modelName,
    detail: [
      (print.startedAt ?? print.createdAt).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }),
      print.printerName,
    ]
      .filter(Boolean)
      .join(' · '),
  }))
}

async function change(
  projectId: string,
  detail: Record<string, string>,
  work: () => Promise<void>,
): Promise<Result> {
  try {
    const user = await requireEditor()
    await work()
    const project = await getProject(getDb(), projectId)
    await audit(
      user,
      'project.updated',
      { type: 'project', id: projectId, label: project?.name },
      detail,
    )
    revalidatePath('/projects')
    return { ok: true }
  } catch (error) {
    return fail(error, 'Could not change the project.')
  }
}

function fail(error: unknown, fallback: string): { ok: false; error: string } {
  if (error instanceof ProjectError) return { ok: false, error: error.message }
  if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
  console.error('[projects]', error)
  return { ok: false, error: fallback }
}

'use server'

import { revalidatePath } from 'next/cache'
import {
  PolicyError,
  RequesterError,
  addRequester,
  assertCan,
  deleteRequester,
  mergeRequester,
  renameRequester,
} from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'

type Result = { ok: true } | { ok: false; error: string }
type User = Awaited<ReturnType<typeof requireUser>>

async function asManager(work: (user: User) => Promise<void>): Promise<Result> {
  try {
    const user = await requireUser()
    assertCan(
      { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
      'request:manage',
    )
    await work(user)
    // Names show on the queue, the dashboard and here.
    revalidatePath('/', 'layout')
    return { ok: true }
  } catch (error) {
    if (error instanceof RequesterError) return { ok: false, error: error.message }
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    console.error('[people]', error)
    return { ok: false, error: 'Could not save that change.' }
  }
}

export async function addPerson(name: string): Promise<Result> {
  return asManager(async (user) => {
    const added = await addRequester(getDb(), name)
    await audit(user, 'request.person_added', {
      type: 'requester',
      id: added.id,
      label: added.name,
    })
  })
}

export async function renamePerson(id: string, name: string): Promise<Result> {
  return asManager(async (user) => {
    const { from, to } = await renameRequester(getDb(), id, name)
    await audit(user, 'request.person_renamed', { type: 'requester', id, label: to }, { from, to })
  })
}

export async function mergePerson(id: string, intoId: string): Promise<Result> {
  return asManager(async (user) => {
    const { from, into, requests } = await mergeRequester(getDb(), id, intoId)
    await audit(
      user,
      'request.person_merged',
      { type: 'requester', id: intoId, label: into },
      { from, into, requests },
    )
  })
}

export async function removePerson(id: string, eraseName: boolean): Promise<Result> {
  return asManager(async (user) => {
    const { name } = await deleteRequester(getDb(), id, { eraseName })
    // Recording the name of someone whose name was just erased would undo it.
    await audit(user, 'request.person_removed', {
      type: 'requester',
      id,
      label: eraseName ? undefined : name,
    })
  })
}

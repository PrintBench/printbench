// @covers PROJECT-001 PROJECT-002
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createDb, schema } from '@pb/db'
import { createSpool } from './filament-service'
import { deletePrint, listPrints, logPrint, updatePrint } from './print-service'
import {
  ProjectError,
  createProject,
  deleteProject,
  getProject,
  listMaterialChoices,
  listProjectChoices,
  listProjectMaterials,
  mergeProjectModels,
  projectsForModel,
  setPrintProject,
  setProjectMaterial,
  setProjectModel,
  setRequestProject,
  updateProject,
} from './project-service'
import {
  RequestValidationError,
  createRequest,
  getRequest,
  listRequests,
  setRequestStatus,
  updateRequest,
} from './request-service'

const LIBRARY = '4e000000-0000-4000-8000-000000000301'
const HELMET = '4e000000-0000-4000-8000-000000000311'
const VISOR = '4e000000-0000-4000-8000-000000000312'
const GONE = '4e000000-0000-4000-8000-0000000003ff'
const TAG = 'project-service-test'

describe('grouping work into projects', { tags: ['integration'] }, () => {
  let pool: ReturnType<typeof createDb>['pool']
  let db: ReturnType<typeof createDb>['db']
  let project = ''
  let other = ''

  const cleanup = async () => {
    await db.execute(sql`DELETE FROM projects WHERE name LIKE ${`${TAG}%`}`)
    await db.execute(sql`DELETE FROM print_requests WHERE title LIKE ${`${TAG}%`}`)
    const ours = sql`SELECT s.id FROM filament_spools s JOIN filaments f ON f.id = s.filament_id
                     WHERE f.name LIKE ${`${TAG}%`}`
    await db.execute(sql`DELETE FROM print_runs WHERE model_id IN (${HELMET}, ${VISOR})`)
    await db.execute(sql`DELETE FROM filament_stock_changes WHERE spool_id IN (${ours})`)
    await db.execute(sql`DELETE FROM filament_spools WHERE id IN (${ours})`)
    await db.execute(sql`DELETE FROM filaments WHERE name LIKE ${`${TAG}%`}`)
    await db.execute(sql`DELETE FROM libraries WHERE id = ${LIBRARY}`)
  }

  const request = async (input: { projectId?: string } = {}) =>
    (await createRequest(db, { title: `${TAG} helmet`, modelId: HELMET, ...input }, null)).id
  const spool = (remainingG = 1000) =>
    createSpool(db, {
      filament: { name: `${TAG} PLA`, material: 'PLA', colorHex: '#112233' },
      nominalWeightG: 1000,
      remainingG,
      purchaseCost: 20,
    })
  const print = (spoolId: string, grams: number, status: 'success' | 'in_progress' = 'success') =>
    logPrint(db, {
      modelId: HELMET,
      projectId: project,
      status,
      durationMin: 60,
      filamentUsage: [{ spoolId, grams }],
    })

  beforeAll(() => {
    ;({ pool, db } = createDb())
  })
  afterAll(async () => {
    await cleanup()
    await pool.end()
  })
  beforeEach(async () => {
    await cleanup()
    await db
      .insert(schema.libraries)
      .values({ id: LIBRARY, name: TAG, kind: 'in_place', path: `/tmp/${TAG}` })
    for (const [id, name] of [
      [HELMET, 'Helmet'],
      [VISOR, 'Visor'],
    ] as const) {
      await db.insert(schema.models).values({
        id,
        libraryId: LIBRARY,
        name,
        slug: name,
        path: name,
        publicId: `${TAG}-${name}`,
      })
    }
    project = (await createProject(db, { name: `${TAG} costume` }, null)).id
    other = (await createProject(db, { name: `${TAG} stall` }, null)).id
  })

  it('files the print with the project its request was for, and moves it with the request', async () => {
    const id = await request({ projectId: project })
    await setRequestStatus(db, id, 'done')

    expect(await getProject(db, project)).toMatchObject({
      openRequests: 0,
      doneRequests: 1,
      printCount: 1,
    })

    await updateRequest(db, id, { projectId: other })
    expect(await getProject(db, project)).toMatchObject({ doneRequests: 0, printCount: 0 })
    expect(await getProject(db, other)).toMatchObject({ doneRequests: 1, printCount: 1 })
  })

  it('leaves a print where somebody filed it when its request moves', async () => {
    const id = await request({ projectId: project })
    await setRequestStatus(db, id, 'done')
    const [logged] = await listPrints(db, { projectId: project })
    await setPrintProject(db, logged!.id, other)

    await setRequestProject(db, id, null)
    expect((await listPrints(db, { projectId: other })).map((row) => row.id)).toEqual([logged!.id])
  })

  it('keeps a request in its project through an edit that does not mention it', async () => {
    const id = await request({ projectId: project })
    await updateRequest(db, id, { quantity: 3 })
    expect((await getRequest(db, id))?.project).toEqual({ id: project, name: `${TAG} costume` })
  })

  it('offers only requests and prints that are in no project', async () => {
    await request({ projectId: project })
    const loose = await request()
    const found = await listRequests(db, { projectId: null, query: TAG })
    expect(found.map((row) => row.id)).toEqual([loose])
  })

  it('deletes the grouping and nothing that was in it', async () => {
    const id = await request({ projectId: project })
    await setRequestStatus(db, id, 'done')
    await setProjectModel(db, project, HELMET, true)
    const spoolId = await spool()
    await print(spoolId, 50)
    await deleteProject(db, project)

    expect(await getProject(db, project)).toBeNull()
    expect(await getRequest(db, id)).toMatchObject({ status: 'done', project: null })
    expect(await listPrints(db, { modelId: HELMET })).toHaveLength(2)
    expect(await db.select().from(schema.models).where(eq(schema.models.id, HELMET))).toHaveLength(
      1,
    )
  })

  it('holds a model once, counts only those on disk, and follows it through a merge', async () => {
    await setProjectModel(db, project, HELMET, true)
    await setProjectModel(db, project, HELMET, true)
    await setProjectModel(db, project, VISOR, true)
    await setProjectModel(db, other, VISOR, true)
    expect((await getProject(db, project))?.modelCount).toBe(2)

    await mergeProjectModels(db, HELMET, [VISOR])
    await db.delete(schema.models).where(eq(schema.models.id, VISOR))
    expect((await projectsForModel(db, HELMET)).map((row) => row.id)).toEqual([project, other])

    await db
      .update(schema.models)
      .set({ missingAt: new Date() })
      .where(eq(schema.models.id, HELMET))
    expect((await getProject(db, project))?.modelCount).toBe(0)
  })

  it('compares what was planned with what finished prints took, across identical filaments', async () => {
    // The second spool is a second filament row, which is the same filament to everybody.
    const first = await spool()
    const second = await spool()
    const [choice, ...rest] = (await listMaterialChoices(db, project)).filter((row) =>
      row.name.startsWith(TAG),
    )
    expect(rest).toEqual([])
    await setProjectMaterial(db, project, choice!.id, 300)

    await print(first, 100)
    const removed = await print(second, 50)
    await print(second, 500, 'in_progress')

    const ours = async () => listProjectMaterials(db, project)
    expect(await ours()).toMatchObject([
      { planned: true, plannedG: 300, usedG: 150, onHandG: 1850 },
    ])
    expect(await getProject(db, project)).toMatchObject({
      printCount: 3,
      filamentG: 150,
      durationMin: 120,
      filamentCost: 3,
    })

    await deletePrint(db, removed.id)
    expect(await ours()).toMatchObject([{ usedG: 100 }])
  })

  it('replaces a plan rather than adding to it, and lists filament nobody planned', async () => {
    const spoolId = await spool()
    await print(spoolId, 40)
    const [used] = await listProjectMaterials(db, project)
    expect(used).toMatchObject({ planned: false, plannedG: null, usedG: 40 })

    await setProjectMaterial(db, project, used!.filamentId, 200)
    await setProjectMaterial(db, project, used!.filamentId, null)
    expect(await listProjectMaterials(db, project)).toMatchObject([
      { planned: true, plannedG: null, usedG: 40 },
    ])
    await expect(setProjectMaterial(db, project, used!.filamentId, 0)).rejects.toThrow(ProjectError)
  })

  it('keeps a print in its project when its settings are edited', async () => {
    const { id } = await print(await spool(), 10)
    await updatePrint(db, id, { rating: 5 })
    expect((await listPrints(db, { projectId: project })).map((row) => row.id)).toEqual([id])
  })

  it('stops offering a project that is done, and says so when one has gone', async () => {
    await updateProject(db, project, { status: 'done', dueAt: new Date('2020-01-01') })
    expect((await getProject(db, project))?.overdue).toBe(false)
    const choices = (await listProjectChoices(db)).map((row) => row.id)
    expect(choices).toContain(other)
    expect(choices).not.toContain(project)

    await expect(request({ projectId: GONE })).rejects.toThrow(RequestValidationError)
    await expect(setProjectModel(db, GONE, HELMET, true)).rejects.toThrow(ProjectError)
    await expect(createProject(db, { name: '  ' }, null)).rejects.toThrow(ProjectError)
  })
})

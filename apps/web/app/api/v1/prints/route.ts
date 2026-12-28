import { z } from 'zod'
import { ApiError, createPrint, decodeCursor, keysetPage, listPrints } from '@pb/api'
import {
  listPrints as readPrints,
  logPrint,
  modelIdByPublicId,
  modelNameByPublicId,
} from '@pb/core'
import { apiRoute, iso } from '@/lib/api/handler'
import { assertFileOfModel, printEntryFromBody } from '@/lib/api/prints'
import { printView } from '@/lib/api/serialise'

const printKey = z.tuple([z.iso.datetime(), z.iso.datetime(), z.uuid()])

export const GET = apiRoute(listPrints, async ({ db, query }) => {
  const modelId = query.modelPublicId ? await modelIdByPublicId(db, query.modelPublicId) : undefined
  if (modelId === null) throw new ApiError('not_found', 'No model has that publicId.')
  const after = query.cursor ? decodeCursor(query.cursor, printKey) : undefined
  const rows = await readPrints(db, {
    modelId,
    printerId: query.printerId,
    status: query.status,
    after: after && {
      sortAt: new Date(after[0]),
      createdAt: new Date(after[1]),
      id: after[2],
    },
    // One extra row says whether another page follows.
    limit: query.limit + 1,
  })
  const page = keysetPage(rows, query.limit, (row) => [
    iso(row.startedAt ?? row.createdAt),
    iso(row.createdAt),
    row.id,
  ])
  return { data: page.data.map(printView), nextCursor: page.nextCursor }
})

export const POST = apiRoute(createPrint, async ({ db, body, user, audit, setLocation }) => {
  const modelId = await modelIdByPublicId(db, body.modelPublicId)
  if (!modelId) throw new ApiError('validation_failed', 'No model has that publicId.')
  await assertFileOfModel(db, modelId, body.fileId)

  const { id } = await logPrint(db, {
    ...printEntryFromBody(body),
    status: body.status ?? 'success',
    modelId,
    userId: user!.id,
  })
  const [print] = await readPrints(db, { id, limit: 1 })
  if (!print) throw new ApiError('not_found')

  // A print logged as still running is not a completed print yet.
  await audit(
    print.status === 'in_progress' ? 'print.logged' : 'print.completed',
    {
      type: 'model',
      id: body.modelPublicId,
      label: await modelNameByPublicId(db, body.modelPublicId),
    },
    {
      status: print.status,
      printer: print.printerName ?? undefined,
      material: print.material ?? undefined,
    },
  )
  setLocation(`/prints/${id}`)
  return printView(print)
})

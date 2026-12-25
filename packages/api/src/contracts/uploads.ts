/**
 * Getting models in: uploading files, and importing from model sites.
 */

import { z } from 'zod'
import { defineContract } from '../contract'
import { uuidParam } from './common'

const upload = { scope: 'model:upload', action: 'file:upload' } as const

export const uploadSchema = z
  .object({
    id: z.uuid(),
    libraryId: z.uuid(),
    /** Where the file goes within the library. */
    path: z.string(),
    /** Bytes. */
    size: z.number().int(),
    /**
     * `pending` (ticket issued), `uploading`, `processing` (stored, waiting for a scan to
     * index it), `done` or `failed`. More may be added.
     */
    state: z.string(),
    error: z.string().nullable(),
    /** Once `done`: the model it became. */
    modelPublicId: z.string().nullable(),
    /** The ticket stops working at this time. */
    expiresAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'Upload' })

export const createUpload = defineContract({
  id: 'createUpload',
  method: 'POST',
  path: '/uploads',
  tag: 'Uploads',
  summary: 'Get a ticket to upload a file',
  description:
    'Then send the file with any tus 1.0 client (https://tus.io) to `uploadUrl`, declaring ' +
    'the same `size`. The ticket is good for one file and six hours, and needs no ' +
    'Authorization header. Uploads resume after a dropped connection. A `.zip` is unpacked ' +
    'into a folder named after it. Follow progress at `/uploads/{id}`.',
  access: upload,
  bodyExample: {
    libraryId: 'd0b1b7f3-0ada-4709-8a29-d8a296f6515f',
    path: 'dragons/red-dragon.stl',
    size: 5_242_880,
  },
  body: z.object({
    libraryId: z.uuid(),
    /** File name, optionally under folders, e.g. `dragons/red-dragon.stl`. */
    path: z.string().min(1).max(1000),
    /** Bytes. */
    size: z
      .number()
      .int()
      .positive()
      .max(8 * 1024 ** 3),
  }),
  response: uploadSchema.extend({
    /** Absolute URL to create the tus upload at. Signed: it needs no Authorization header. */
    uploadUrl: z.string(),
  }),
  status: 201,
  idempotent: true,
  audited: true,
})

export const getUpload = defineContract({
  id: 'getUpload',
  method: 'GET',
  path: '/uploads/{id}',
  tag: 'Uploads',
  summary: 'How an upload is going',
  description: 'Only your own uploads.',
  access: upload,
  params: uuidParam,
  response: uploadSchema,
})

export const importSchema = z
  .object({
    id: z.uuid(),
    /** `queued`, `importing`, `complete` or `failed`. More may be added. */
    state: z.string(),
    error: z.string().nullable(),
    /** Once complete: the model it became. */
    modelPublicId: z.string().nullable(),
  })
  .meta({ id: 'Import' })

export const createImport = defineContract({
  id: 'createImport',
  method: 'POST',
  path: '/imports',
  tag: 'Uploads',
  summary: 'Import a model from a link',
  description:
    'MakerWorld, Printables and Thingiverse model pages. MakerWorld and Thingiverse need the ' +
    "credentials saved in the token owner's account settings. Importing the same link into " +
    'the same library again returns the existing import.',
  access: upload,
  bodyExample: {
    libraryId: 'd0b1b7f3-0ada-4709-8a29-d8a296f6515f',
    url: 'https://www.printables.com/model/3161-3d-benchy',
  },
  body: z.object({ libraryId: z.uuid(), url: z.url().max(2000) }),
  response: importSchema,
  status: 202,
  idempotent: true,
  audited: true,
})

export const getImport = defineContract({
  id: 'getImport',
  method: 'GET',
  path: '/imports/{id}',
  tag: 'Uploads',
  summary: 'How an import is going',
  description: 'Only your own imports.',
  access: upload,
  params: uuidParam,
  response: importSchema,
})

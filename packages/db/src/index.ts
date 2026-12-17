export * as schema from './schema/index'
export {
  createDb,
  getDb,
  getPool,
  closeDb,
  WORD_SIMILARITY_THRESHOLD,
  type Database,
} from './client'

export type { FilamentSnapshot } from './schema/filaments'

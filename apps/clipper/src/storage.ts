import { browser } from './browser'
import type { Connection, ImportInput } from './client'

/** How many clips the popup remembers. Older ones are still in PrintBench. */
export const HISTORY_LIMIT = 10

export interface ClippedImport {
  /** Names the entry before PrintBench has given the import an ID. */
  key: string
  connectionId: string
  input: ImportInput
  /** The page title when it was clipped. Kept in this browser, never sent. */
  title: string
  id?: string
  submissionError?: string
}

export const CONNECTION = 'connection'
export const HISTORY = 'importHistory'
/** Where versions before the history kept their single import. */
const LATEST_IMPORT = 'latestImport'
export const LAST_LIBRARY = 'lastLibrary'

export async function readStorage<T>(key: string) {
  return (await browser.storage.local.get(key))[key] as T | undefined
}

export function readConnection() {
  return readStorage<Connection>(CONNECTION)
}

async function readAllImports(): Promise<ClippedImport[]> {
  const history = await readStorage<ClippedImport[]>(HISTORY)
  if (history) return history
  const latest = await readStorage<Omit<ClippedImport, 'key' | 'title'>>(LATEST_IMPORT)
  return latest ? [{ ...latest, key: 'latest', title: '' }] : []
}

/** This connection's clips, newest first. */
export async function readHistory(connection: Connection) {
  return (await readAllImports()).filter((entry) => entry.connectionId === connection.id)
}

let writing: Promise<unknown> = Promise.resolve()

/**
 * Changes the history one update at a time. Storage has no transactions, so two
 * clips sent together would otherwise each save a list without the other. Only
 * the background script may call this: the queue does not reach across pages.
 */
function updateHistory(change: (history: ClippedImport[]) => ClippedImport[]) {
  const update = writing.then(async () => {
    await browser.storage.local.set({ [HISTORY]: change(await readAllImports()) })
    await browser.storage.local.remove(LATEST_IMPORT)
  })
  writing = update.catch(() => undefined)
  return update
}

/** Puts a clip at the top. Sending a model again moves its entry, not adds one. */
export function addToHistory(added: ClippedImport) {
  return updateHistory((history) =>
    [
      added,
      ...history.filter(
        ({ connectionId, input }) =>
          connectionId === added.connectionId &&
          (input.url !== added.input.url || input.libraryId !== added.input.libraryId),
      ),
    ].slice(0, HISTORY_LIMIT),
  )
}

/** Records how a submission went. Does nothing if the entry has since gone. */
export function finishSubmission(
  key: string,
  result: Pick<ClippedImport, 'id' | 'submissionError'>,
) {
  return updateHistory((history) =>
    history.map((entry) => (entry.key === key ? { ...entry, ...result } : entry)),
  )
}

export async function forgetConnectionData() {
  for (const key of [HISTORY, LATEST_IMPORT, LAST_LIBRARY]) await browser.storage.local.remove(key)
}

export async function rememberLibrary(connection: Connection, libraryId: string) {
  const last = await readStorage<{ connectionId: string; libraryId: string }>(LAST_LIBRARY)
  if (last?.connectionId !== connection.id || last.libraryId !== libraryId) {
    await browser.storage.local.set({ [LAST_LIBRARY]: { connectionId: connection.id, libraryId } })
  }
}

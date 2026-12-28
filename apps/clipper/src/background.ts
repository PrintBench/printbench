import { browser } from './browser'
import {
  errorMessage,
  modelSource,
  submitImport,
  unsupportedSourceMessage,
  type ImportInput,
} from './client'
import { addToHistory, finishSubmission, readConnection, rememberLibrary } from './storage'

type SendMessage = ImportInput & { connectionId: string; title: string }

async function sendImport({ libraryId, url, connectionId, title }: SendMessage) {
  const connection = await readConnection()
  if (!connection || connection.id !== connectionId) {
    throw new Error('The PrintBench connection changed. Reopen the popup and try again.')
  }
  // Recent imports can still offer to resend a link from a site that has since stopped working.
  const unsupported = unsupportedSourceMessage(url)
  if (unsupported) throw new Error(unsupported)
  const source = modelSource(url)
  if (!source || !libraryId) throw new Error('Choose a library and open a supported model page.')
  const input = { libraryId, url: source.sourceUrl }
  const key = crypto.randomUUID()
  // Saved before it is sent, so a clip that never arrives still shows up.
  await addToHistory({ key, connectionId, input, title })
  try {
    const { id } = await submitImport(connection, input)
    if (typeof id !== 'string' || !id) throw new Error('PrintBench did not return an import ID.')
    await finishSubmission(key, { id })
  } catch (error) {
    await finishSubmission(key, { submissionError: errorMessage(error) })
    return
  }
  // Chosen again next time, so clipping several models does not mean picking it for each.
  await rememberLibrary(connection, libraryId)
}

browser.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== browser.runtime.getURL('popup.html')) return false
  const input = message as Partial<SendMessage> | null
  if (
    typeof input?.libraryId !== 'string' ||
    typeof input.url !== 'string' ||
    typeof input.connectionId !== 'string' ||
    typeof input.title !== 'string'
  )
    return false
  void sendImport({
    libraryId: input.libraryId,
    url: input.url,
    connectionId: input.connectionId,
    title: input.title,
  }).then(
    () => respond({}),
    (error) => respond({ error: errorMessage(error) }),
  )
  return true
})

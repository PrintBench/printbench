import { browser } from './browser'
import {
  ApiError,
  clipTitle,
  errorMessage,
  fetchImport,
  fetchLibraries,
  hostPermission,
  modelSource,
  unsupportedSourceMessage,
  type Connection,
  type ImportInput,
  type ImportStatus,
  type Library,
} from './client'
import {
  CONNECTION,
  HISTORY,
  LAST_LIBRARY,
  readConnection,
  readHistory,
  readStorage,
  type ClippedImport,
} from './storage'

const settings = document.querySelector<HTMLButtonElement>('#settings')!
const note = document.querySelector<HTMLParagraphElement>('#page-note')!
const form = document.querySelector<HTMLFormElement>('#send-form')!
const library = document.querySelector<HTMLSelectElement>('#library')!
const send = document.querySelector<HTMLButtonElement>('#send')!
const requestError = document.querySelector<HTMLParagraphElement>('#request-error')!
const historySection = document.querySelector<HTMLElement>('#history')!
const historyError = document.querySelector<HTMLParagraphElement>('#history-error')!
const list = document.querySelector<HTMLUListElement>('#imports')!
const rowTemplate = document.querySelector<HTMLTemplateElement>('#import-row')!
const refresh = document.querySelector<HTMLButtonElement>('#refresh')!

let connection: Connection | undefined
let source: ReturnType<typeof modelSource>
let pageTitle: string | undefined
let libraries: Library[] = []
let history: ClippedImport[] = []
/** What PrintBench last said about each import, by its ID, while this popup is open. */
const statuses = new Map<string, ImportStatus | 'missing' | 'unknown'>()
const rows = new Map<string, HTMLLIElement>()
/** Entries this popup is sending now, by library and URL: a resend gets a new key. */
const sending = new Set<string>()
let revision = 0
let pollTimer: ReturnType<typeof setTimeout> | undefined

function showError(error: unknown) {
  requestError.textContent = errorMessage(error)
  requestError.hidden = false
}

function inputKey({ libraryId, url }: ImportInput) {
  return libraryId + ' ' + url
}

async function submit(input: ImportInput, title: string) {
  if (!connection || sending.has(inputKey(input))) return
  sending.add(inputKey(input))
  requestError.hidden = true
  render()
  try {
    const result = (await browser.runtime.sendMessage({
      ...input,
      title,
      connectionId: connection.id,
    })) as { error?: string } | undefined
    if (!result) throw new Error('Could not confirm the submission. Try again.')
    if (result.error) throw new Error(result.error)
  } catch (error) {
    showError(error)
  } finally {
    sending.delete(inputKey(input))
    // The same import can be queued again, so what was known about it is out of date.
    const sent = (await readHistory(connection)).find(
      (entry) => inputKey(entry.input) === inputKey(input),
    )
    if (sent?.id) statuses.delete(sent.id)
    await updateHistory()
  }
}

interface RowView {
  state: 'pending' | 'complete' | 'failed'
  status: string
  detail?: string
  publicId?: string
  /** Offer to send it again. */
  retry?: boolean
  /** Point at Account settings, where tokens and model-site logins are fixed. */
  settings?: boolean
}

function describe(entry: ClippedImport): RowView {
  if (sending.has(inputKey(entry.input))) return { state: 'pending', status: 'Sending…' }
  if (!entry.id) {
    return entry.submissionError
      ? {
          state: 'failed',
          status: 'Could not send',
          detail: entry.submissionError,
          retry: true,
          settings: true,
        }
      : { state: 'pending', status: 'Waiting for confirmation', retry: true }
  }
  const result = statuses.get(entry.id)
  if (!result) return { state: 'pending', status: 'Checking…' }
  if (result === 'unknown') return { state: 'pending', status: 'Status unavailable' }
  if (result === 'missing') {
    return { state: 'failed', status: 'PrintBench no longer has this import', retry: true }
  }
  switch (result.state) {
    case 'queued':
      return { state: 'pending', status: 'Queued' }
    case 'importing':
      return { state: 'pending', status: 'Importing…' }
    case 'complete':
      return result.publicId
        ? { state: 'complete', status: 'Imported', publicId: result.publicId }
        : { state: 'failed', status: 'Imported, but the model has since been deleted', retry: true }
    case 'failed':
      return {
        state: 'failed',
        status: 'Import failed',
        detail: result.error ?? 'Try importing this model again.',
        retry: true,
        settings: true,
      }
    default:
      return { state: 'pending', status: 'Status unavailable' }
  }
}

function setText(element: Element, text: string) {
  // Rewriting the same text would make screen readers announce it on every poll.
  if (element.textContent !== text) element.textContent = text
}

function renderRow(entry: ClippedImport, connected: Connection) {
  let row = rows.get(entry.key)
  if (!row) {
    row = (rowTemplate.content.cloneNode(true) as DocumentFragment).querySelector('li')!
    row.querySelector('.retry')!.addEventListener('click', () => {
      void submit(entry.input, entry.title).catch(showError)
    })
    rows.set(entry.key, row)
  }
  const view = describe(entry)
  const title = row.querySelector<HTMLAnchorElement>('.title')!
  const name = clipTitle(entry.title, entry.input.url)
  const detail = row.querySelector<HTMLParagraphElement>('.detail')!
  const openModel = row.querySelector<HTMLAnchorElement>('.open-model')!
  const retry = row.querySelector<HTMLButtonElement>('.retry')!
  const accountSettings = row.querySelector<HTMLAnchorElement>('.account-settings')!

  row.dataset.state = view.state
  setText(title, name)
  title.title = name
  title.href = entry.input.url
  setText(row.querySelector('.status')!, view.status)
  setText(detail, view.detail ?? '')
  detail.hidden = !view.detail
  openModel.hidden = !view.publicId
  if (view.publicId) {
    openModel.href = connected.origin + '/models/' + encodeURIComponent(view.publicId)
  }
  openModel.setAttribute('aria-label', 'Open model: ' + name)
  retry.hidden = !view.retry || !libraries.some(({ id }) => id === entry.input.libraryId)
  retry.setAttribute('aria-label', 'Send again: ' + name)
  accountSettings.hidden = !view.settings
  accountSettings.href = connected.origin + '/settings'
  return row
}

function render() {
  if (!connection) return
  const connected = connection
  send.disabled = Boolean(
    source && sending.has(inputKey({ libraryId: library.value, url: source.sourceUrl })),
  )
  historySection.hidden = history.length === 0
  refresh.hidden = !history.some(({ id }) => id && statuses.get(id) === 'unknown')
  const current = history.map((entry) => renderRow(entry, connected))
  // Moving a row drops keyboard focus from it, so only touch the list when it changed.
  if (current.length !== list.children.length || current.some((row, i) => row !== list.children[i]))
    list.replaceChildren(...current)
}

function unsettled({ id }: ClippedImport) {
  if (!id) return false
  const status = statuses.get(id)
  return !status || (typeof status === 'object' && ['queued', 'importing'].includes(status.state))
}

/** Shows the history, asks about every import still under way, and comes back for them. */
async function updateHistory() {
  clearTimeout(pollTimer)
  const current = ++revision
  const connected = connection
  if (!connected) return
  const entries = await readHistory(connected)
  if (current !== revision) return
  history = entries
  render()

  await Promise.all(
    entries.filter(unsettled).map(async (entry) => {
      const id = entry.id!
      let result: ImportStatus | 'missing' | 'unknown'
      try {
        result = await fetchImport(connected, id)
      } catch (error) {
        const missing = error instanceof ApiError && error.status === 404
        result = missing ? 'missing' : 'unknown'
        // Said once: an unreachable server fails the same way for every import.
        if (!missing && current === revision) {
          historyError.textContent = errorMessage(error)
          // Loading the libraries may have reported the same thing already.
          historyError.hidden =
            !requestError.hidden && requestError.textContent === historyError.textContent
        }
      }
      if (current !== revision) return
      statuses.set(id, result)
      render()
    }),
  )
  if (current !== revision) return
  const waiting = entries.filter(unsettled).length
  // At most a request a second however many are waiting: tokens have a request limit.
  if (waiting) {
    pollTimer = setTimeout(
      () => void updateHistory().catch(showError),
      Math.max(2000, waiting * 1000),
    )
  }
}

async function initialize() {
  connection = await readConnection()
  if (!connection) {
    note.textContent = 'Open Settings to connect this browser to PrintBench.'
    return
  }
  if (!(await browser.permissions.contains(hostPermission(connection.origin)))) {
    note.textContent = 'Open Settings, then disconnect and reconnect to restore server access.'
    return
  }
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true })
  source = modelSource(tab?.url)
  pageTitle = tab?.title
  note.textContent = source
    ? 'Loading libraries…'
    : (unsupportedSourceMessage(tab?.url) ??
      'Open a supported MakerWorld or Thingiverse model page to send it.')
  // Not awaited: the history should not wait for the libraries, nor they for it.
  void updateHistory().catch(showError)
  try {
    libraries = await fetchLibraries(connection)
    render()
    if (source) {
      note.textContent = libraries.length
        ? new URL(source.sourceUrl).hostname.replace(/^www\./, '')
        : 'No libraries are available. Ask a PrintBench administrator to configure writable storage and enable scanning.'
      const last = await readStorage<{ connectionId: string; libraryId: string }>(LAST_LIBRARY)
      library.replaceChildren(
        ...(libraries.length > 1 ? [new Option('Choose a library', '')] : []),
        ...libraries.map(
          ({ id, name, backend }) =>
            new Option(name + ' (' + (backend === 's3' ? 'S3' : 'Local') + ')', id),
        ),
      )
      if (
        last?.connectionId === connection.id &&
        libraries.some(({ id }) => id === last.libraryId)
      ) {
        library.value = last.libraryId
      }
      form.hidden = libraries.length === 0
    }
  } catch (error) {
    if (source) note.textContent = 'Could not load libraries.'
    showError(error)
    if (historyError.textContent === requestError.textContent) historyError.hidden = true
  }
}

settings.addEventListener('click', () => void browser.runtime.openOptionsPage().catch(showError))
form.addEventListener('submit', (event) => {
  event.preventDefault()
  if (source && library.value) {
    const input = { libraryId: library.value, url: source.sourceUrl }
    void submit(input, clipTitle(pageTitle, source.sourceUrl)).catch(showError)
  }
})
library.addEventListener('change', render)
// A server that could not be reached did not list its libraries either, so start over.
refresh.addEventListener('click', () => window.location.reload())
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  if (CONNECTION in changes) window.location.reload()
  else if (HISTORY in changes) void updateHistory().catch(showError)
})

void initialize().catch(showError)

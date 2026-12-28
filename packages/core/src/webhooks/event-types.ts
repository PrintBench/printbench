/**
 * The events PrintBench sends to webhooks, and what each one means.
 *
 * Events are "thin": `data` names the resource (its ids, plus a few fields
 * that say which one it is) and gives `href`, the API path that returns it in
 * full. A receiver that needs more fetches it with a token, and so always
 * sees the current state rather than a copy that may already be stale.
 *
 * Likes, accounts and the audit trail are deliberately absent: they are
 * personal or sensitive, and a webhook is instance-wide.
 *
 * Framework-free and dependency-free, so the web tier, the worker and the API
 * contracts all read the same list.
 */

export const WEBHOOK_EVENTS = {
  'model.created': 'A model was added: found by a scan, uploaded or imported.',
  'model.updated': 'A model’s details were changed.',
  'model.deleted': 'A model was removed from PrintBench.',
  'upload.completed': 'An upload made through the API was stored and indexed.',
  'upload.failed': 'An upload made through the API could not be stored.',
  'import.completed': 'An import from a model site finished.',
  'import.failed': 'An import from a model site failed.',
  'library.created': 'A library was added.',
  'library.updated': 'A library’s settings were changed.',
  'library.removed': 'A library was removed.',
  'scan.completed': 'A library scan finished.',
  'scan.failed': 'A library scan failed or was stopped to protect metadata.',
  'queue.created': 'A print request was added to the queue.',
  'queue.updated': 'A print request was changed.',
  'queue.status_changed': 'A print request moved to another status.',
  'queue.deleted': 'A print request was deleted.',
  'print.logged': 'A print was logged.',
  'print.updated': 'A logged print was changed.',
  'print.deleted': 'A logged print was deleted.',
  'printer.job_sent': 'A file was sent from PrintBench to a printer.',
  'printer.print_started': 'A printer followed through Bambu Cloud started a print.',
  'printer.print_paused': 'A printer followed through Bambu Cloud paused its print.',
  'printer.print_resumed': 'A printer followed through Bambu Cloud resumed a paused print.',
  'printer.print_completed': 'A printer followed through Bambu Cloud completed a print.',
  // Bambu gives a cancelled print the same state as a failed one.
  'printer.print_failed':
    'A print failed or was cancelled on a printer followed through Bambu Cloud.',
  'filament.created': 'A filament was added.',
  'filament.updated': 'A filament was changed.',
  'filament.archived': 'A filament was archived.',
  'spool.updated': 'A spool was added, changed, weighed or archived.',
  'spool.low': 'A spool’s remaining filament fell to its low-stock warning.',
  'problems.changed':
    'A health check found new library problems, such as missing files or duplicates, or found that earlier ones were fixed.',
  'settings.updated': 'System settings were changed.',
  'webhook.ping': 'A test event, sent when an admin presses Ping.',
} as const

export type WebhookEventType = keyof typeof WEBHOOK_EVENTS

export const WEBHOOK_EVENT_TYPES = Object.keys(WEBHOOK_EVENTS) as WebhookEventType[]

export function isWebhookEventType(value: string): value is WebhookEventType {
  return Object.hasOwn(WEBHOOK_EVENTS, value)
}

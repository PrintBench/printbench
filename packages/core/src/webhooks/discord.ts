/**
 * Webhook deliveries to a Discord channel.
 *
 * Discord's webhooks are not general receivers: they accept only Discord's own
 * message format and answer 400 to anything else, including our event JSON. An
 * address that is a Discord webhook is therefore sent the event as a message.
 *
 * It is read by a person, who cannot follow an `href`, so the message names
 * the model, request or filament where the event itself only carries its id.
 */

import { sql } from 'drizzle-orm'
import type { Database } from '@pb/db'
import { WEBHOOK_EVENTS, isWebhookEventType } from './event-types'

const DISCORD_HOST = /^(?:(?:canary|ptb)\.)?discord(?:app)?\.com$/
/** Ends at the token: Discord's own /slack and /github variants expect other formats. */
const DISCORD_PATH = /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[^/]+\/?$/

export function isDiscordWebhook(address: string): boolean {
  if (!URL.canParse(address)) return false
  const url = new URL(address)
  return DISCORD_HOST.test(url.hostname) && DISCORD_PATH.test(url.pathname)
}

/** The event fields worth showing a person, in order. Ids and hrefs are left out. */
const FIELDS: Record<string, string> = {
  reference: 'Reference',
  from: 'From',
  to: 'To',
  status: 'Status',
  printerName: 'Printer',
  filename: 'File',
  remainingG: 'Remaining (g)',
  lowStockG: 'Low-stock warning (g)',
  modelsCreated: 'Models added',
  modelsUpdated: 'Models updated',
  modelsMissing: 'Models missing',
  raised: 'Raised',
  resolved: 'Resolved',
  changed: 'Changed',
  detail: 'Details',
  error: 'Error',
}

/**
 * Discord refuses a whole message when a field is over 1024 characters. Cut
 * before escaping, which can at most double the length.
 */
const MAX_TEXT = 500

/** Plain text for Discord: a file called `my_part_v2` must not turn italic. */
function plain(value: string): string {
  const text = value.length > MAX_TEXT ? value.slice(0, MAX_TEXT - 1) + '…' : value
  return text.replace(/[\\*_~`|[\]<>]/g, '\\$&')
}

interface DiscordEvent {
  type: string
  occurredAt: Date
  data: unknown
}

/** The event as a Discord message. `subject` names what it is about, when known. */
export function discordBody(event: DiscordEvent, subject: string | null): string {
  const data = (event.data ?? {}) as Record<string, unknown>
  const fields = Object.entries(FIELDS).flatMap(([key, name]) => {
    const value = Array.isArray(data[key]) ? data[key].join(', ') : data[key]
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return []
    return [{ name, value: plain(String(value)), inline: key !== 'detail' && key !== 'error' }]
  })
  return JSON.stringify({
    embeds: [
      {
        title: isWebhookEventType(event.type) ? WEBHOOK_EVENTS[event.type] : event.type,
        ...(subject?.trim() ? { description: `**${plain(subject.trim())}**` } : {}),
        fields,
        footer: { text: event.type },
        timestamp: event.occurredAt.toISOString(),
      },
    ],
    // A model called "@everyone" must not notify the whole server.
    allowed_mentions: { parse: [] },
  })
}

/**
 * The name of what an event is about. Looked up when the event does not carry
 * it, and null when there is none or the thing has since been deleted.
 */
export async function eventSubject(
  db: Pick<Database, 'execute'>,
  event: Pick<DiscordEvent, 'type' | 'data'>,
): Promise<string | null> {
  const data = (event.data ?? {}) as Record<string, unknown>
  const given = data.name ?? data.title ?? data.jobName
  if (typeof given === 'string') return given

  const [kind] = event.type.split('.')
  const query =
    typeof data.modelPublicId === 'string'
      ? sql`SELECT name FROM models WHERE public_id = ${data.modelPublicId}`
      : kind === 'queue'
        ? sql`SELECT title AS name FROM print_requests WHERE id = ${data.id}`
        : kind === 'filament'
          ? sql`SELECT concat_ws(' ', brand, name) AS name FROM filaments WHERE id = ${data.id}`
          : kind === 'spool'
            ? sql`SELECT concat_ws(' ', f.brand, f.name, '(' || s.label || ')') AS name
                  FROM filament_spools s JOIN filaments f ON f.id = s.filament_id
                  WHERE s.id = ${data.id}`
            : kind === 'scan' && data.libraryId
              ? sql`SELECT name FROM libraries WHERE id = ${data.libraryId}`
              : null
  if (!query) return null
  const { rows } = await db.execute<{ name: string }>(query)
  return rows[0]?.name ?? null
}

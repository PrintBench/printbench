'use client'

import { useState, useTransition, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import {
  KeyRound,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Trash2,
  Webhook,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { EmptyState } from '@/components/ui/empty-state'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import {
  addWebhook,
  changeWebhook,
  redeliver,
  removeWebhook,
  rotateSecret,
  sendPing,
  showWebhookSecret,
} from './actions'

interface DeliveryRow {
  id: string
  status: 'pending' | 'succeeded' | 'failed'
  attempts: number
  event: { id: string; type: string; occurredAt: string }
  nextAttemptAt: string | null
  lastStatus: number | null
  lastError: string | null
  createdAt: string
}

export interface WebhookRow {
  id: string
  url: string
  description: string | null
  events: string[]
  active: boolean
  disabledReason: string | null
  failingSince: string | null
  rotationEndsAt: string | null
  deliveries: DeliveryRow[]
}

function when(value: string) {
  return new Date(value).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })
}

/** A secret on screen: shown once after it is made, or on request. */
function SecretPanel({ secret, onClose }: { secret: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  return (
    <div className="grid gap-2 rounded-md border border-[var(--color-border)] p-3">
      <label className="grid gap-1 text-sm">
        Signing secret
        <input
          value={secret}
          readOnly
          autoComplete="off"
          spellCheck={false}
          onFocus={(event) => event.target.select()}
          className="w-full rounded-md border border-[var(--color-border)] bg-transparent p-2 font-mono text-xs"
        />
      </label>
      <p className="text-xs text-[var(--color-ink-muted)]">
        Give this to the receiver so it can check each event really came from PrintBench.
      </p>
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="secondary"
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(secret)
              setCopied(true)
              setFailed(false)
            } catch {
              // Clipboard access needs HTTPS or localhost; plenty of LAN installs have neither.
              setCopied(false)
              setFailed(true)
            }
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button size="sm" variant="ghost" type="button" onClick={onClose}>
          Hide
        </Button>
      </div>
      {failed && (
        <p role="status" className="text-xs">
          Select the secret and copy it using your browser.
        </p>
      )}
    </div>
  )
}

export function WebhookList({
  webhooks,
  events,
}: {
  webhooks: WebhookRow[]
  events: { type: string; description: string }[]
}) {
  const router = useRouter()
  const [adding, setAdding] = useState(false)
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [pending, startTransition] = useTransition()

  function run(
    id: string,
    action: () => Promise<{ ok: true; secret?: string } | { ok: false; error: string }>,
    done?: string,
  ) {
    startTransition(async () => {
      const result = await action()
      if (!result.ok) setNotes((current) => ({ ...current, [id]: result.error }))
      else {
        if (result.secret) setSecrets((current) => ({ ...current, [id]: result.secret! }))
        setNotes((current) => ({ ...current, [id]: done ?? '' }))
      }
      router.refresh()
    })
  }

  return (
    <div className="space-y-4">
      {!adding && (
        <Button size="sm" onClick={() => setAdding(true)}>
          <Plus />
          Add a webhook
        </Button>
      )}

      {adding && (
        <Card>
          <CardContent className="p-4">
            <WebhookForm
              events={events}
              onCancel={() => setAdding(false)}
              onCreated={(secret) => {
                setAdding(false)
                setSecrets((current) => ({ ...current, new: secret }))
                router.refresh()
              }}
            />
          </CardContent>
        </Card>
      )}

      {secrets.new && (
        <Card>
          <CardContent className="grid gap-2 p-4">
            <p className="text-sm font-medium">Webhook added</p>
            <SecretPanel
              secret={secrets.new}
              onClose={() => setSecrets(({ new: _new, ...rest }) => rest)}
            />
          </CardContent>
        </Card>
      )}

      {webhooks.length === 0 && !adding ? (
        <EmptyState
          icon={<Webhook className="size-6" />}
          title="No webhooks yet"
          description="Add an address, such as a Home Assistant, n8n or Discord webhook, and choose which events to send it."
        />
      ) : (
        <div className="grid gap-3">
          {webhooks.map((webhook) => (
            <Card key={webhook.id} className="min-w-0">
              <CardContent className="grid gap-3 p-4">
                <div className="flex flex-wrap items-start gap-3">
                  <div className="min-w-0 flex-1 basis-60">
                    <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                      <span className="truncate font-mono text-xs">{webhook.url}</span>
                      {!webhook.active && (
                        <Badge tone={webhook.disabledReason ? 'danger' : 'neutral'}>
                          {webhook.disabledReason ? 'Turned off' : 'Paused'}
                        </Badge>
                      )}
                      {webhook.active && webhook.failingSince && (
                        <Badge tone="danger">Failing since {when(webhook.failingSince)}</Badge>
                      )}
                    </p>
                    {webhook.description && <p className="text-sm">{webhook.description}</p>}
                    <p className="text-xs break-words text-[var(--color-ink-muted)]">
                      {webhook.events.includes('*') ? 'All events' : webhook.events.join(', ')}
                    </p>
                    {webhook.disabledReason && (
                      <p className="text-xs text-[var(--color-danger)]">
                        {webhook.disabledReason} Resume it once the receiver is fixed.
                      </p>
                    )}
                    {webhook.rotationEndsAt && (
                      <p className="text-xs text-[var(--color-ink-muted)]">
                        The previous secret also signs until {when(webhook.rotationEndsAt)}.
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending || !webhook.active}
                      onClick={() =>
                        run(webhook.id, () => sendPing(webhook.id), 'Test event sent.')
                      }
                    >
                      <Send />
                      Ping
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={() =>
                        run(webhook.id, () =>
                          changeWebhook(webhook.id, { active: !webhook.active }),
                        )
                      }
                    >
                      {webhook.active ? <Pause /> : <Play />}
                      {webhook.active ? 'Pause' : 'Resume'}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={() => run(webhook.id, () => showWebhookSecret(webhook.id))}
                    >
                      <KeyRound />
                      Secret
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={() => {
                        if (
                          confirm(
                            'Make a new signing secret? The current one keeps working for 24 hours while you update the receiver.',
                          )
                        )
                          run(webhook.id, () => rotateSecret(webhook.id))
                      }}
                    >
                      <RefreshCw />
                      Rotate
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove the webhook to ${webhook.url}`}
                      disabled={pending}
                      onClick={() => {
                        if (confirm(`Remove the webhook to ${webhook.url} and its delivery log?`))
                          run(webhook.id, () => removeWebhook(webhook.id))
                      }}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>

                {secrets[webhook.id] && (
                  <SecretPanel
                    secret={secrets[webhook.id]!}
                    onClose={() => setSecrets(({ [webhook.id]: _gone, ...rest }) => rest)}
                  />
                )}
                {notes[webhook.id] && (
                  <p role="status" className="text-xs">
                    {notes[webhook.id]}
                  </p>
                )}

                <Deliveries
                  rows={webhook.deliveries}
                  pending={pending}
                  onRetry={(delivery) =>
                    run(webhook.id, () => redeliver(webhook.id, delivery.id), 'Sending again.')
                  }
                />
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  )
}

function Deliveries({
  rows,
  pending,
  onRetry,
}: {
  rows: DeliveryRow[]
  pending: boolean
  onRetry: (delivery: DeliveryRow) => void
}) {
  if (rows.length === 0) {
    return <p className="text-xs text-[var(--color-ink-faint)]">Nothing sent yet.</p>
  }
  return (
    <details>
      <summary className="cursor-pointer text-xs text-[var(--color-ink-muted)]">
        Recent deliveries
      </summary>
      <ul className="mt-2 divide-y divide-[var(--color-border)] text-xs">
        {rows.map((delivery) => (
          <li key={delivery.id} className="flex flex-wrap items-center gap-2 py-1.5">
            <Badge
              tone={
                delivery.status === 'succeeded'
                  ? 'accent'
                  : delivery.status === 'failed'
                    ? 'danger'
                    : 'neutral'
              }
            >
              {delivery.status === 'pending' && delivery.attempts > 0
                ? 'retrying'
                : delivery.status}
            </Badge>
            <span className="font-mono">{delivery.event.type}</span>
            <span className="text-[var(--color-ink-muted)]">{when(delivery.event.occurredAt)}</span>
            <span className="min-w-0 flex-1 truncate text-[var(--color-ink-muted)]">
              {delivery.lastStatus !== null ? `HTTP ${delivery.lastStatus}` : ''}
              {delivery.lastError ? ` ${delivery.lastError}` : ''}
              {delivery.status === 'pending' && delivery.nextAttemptAt && delivery.attempts > 0
                ? ` · next try ${when(delivery.nextAttemptAt)}`
                : ''}
            </span>
            {delivery.status !== 'succeeded' && (
              <Button
                size="sm"
                variant="ghost"
                disabled={pending}
                onClick={() => onRetry(delivery)}
              >
                Retry now
              </Button>
            )}
          </li>
        ))}
      </ul>
    </details>
  )
}

function WebhookForm({
  events,
  onCancel,
  onCreated,
}: {
  events: { type: string; description: string }[]
  onCancel: () => void
  onCreated: (secret: string) => void
}) {
  const [url, setUrl] = useState('')
  const [description, setDescription] = useState('')
  const [all, setAll] = useState(false)
  const [chosen, setChosen] = useState<Set<string>>(new Set(['print.logged']))
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    startTransition(async () => {
      const result = await addWebhook({
        url,
        description,
        events: all ? ['*'] : [...chosen],
      })
      if (result.ok) onCreated(result.secret)
      else setError(result.error)
    })
  }

  const groups = new Map<string, { type: string; description: string }[]>()
  for (const event of events) {
    const area = event.type.split('.')[0]!
    groups.set(area, [...(groups.get(area) ?? []), event])
  }

  return (
    <form onSubmit={submit} className="grid gap-4">
      <Field
        label="Address"
        htmlFor="webhook-url"
        hint="Where events are POSTed, as https://… or http://…."
      >
        <Input
          id="webhook-url"
          type="url"
          required
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://homeassistant.local:8123/api/webhook/printbench"
        />
      </Field>
      <Field label="Description" htmlFor="webhook-description" hint="Optional: what receives it.">
        <Input
          id="webhook-description"
          maxLength={200}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      <fieldset className="grid gap-2">
        <legend className="text-sm font-medium">Events</legend>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          All events, including ones added in later versions
        </label>
        {!all && (
          <div className="grid gap-3 sm:grid-cols-2">
            {[...groups.entries()].map(([area, items]) => (
              <div key={area} className="grid content-start gap-2">
                {items.map((item) => (
                  <label key={item.type} className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={chosen.has(item.type)}
                      onChange={(e) => {
                        const next = new Set(chosen)
                        if (e.target.checked) next.add(item.type)
                        else next.delete(item.type)
                        setChosen(next)
                      }}
                    />
                    <span className="min-w-0">
                      <span className="font-mono text-xs leading-6 break-words">{item.type}</span>
                      <span className="block text-xs text-[var(--color-ink-muted)]">
                        {item.description}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            ))}
          </div>
        )}
      </fieldset>
      {error && <p className="text-sm text-[var(--color-danger)]">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" disabled={pending || !url || (!all && chosen.size === 0)}>
          {pending && <Loader2 className="animate-spin" />}
          Add webhook
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

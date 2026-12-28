'use client'

import { useState, useTransition, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { KeyRound, Loader2, Plus, Trash2 } from 'lucide-react'
import { SCOPES, SCOPE_PRESETS, type Scope, type ScopePreset } from '@pb/api/scopes'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { EmptyState } from '@/components/ui/empty-state'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { createToken, revokeToken } from './actions'

export interface TokenRow {
  id: string
  name: string
  displayPrefix: string
  scopes: string[]
  createdVia: string
  createdAt: string
  expiresAt: string | null
  expired: boolean
  lastUsedAt: string | null
  lastUsedFrom: string | null
  /** Set only on other people's tokens. */
  owner?: { name: string; email: string }
  /** Why this token would not be allowed today; empty when it would, or for a non-admin. */
  exceptions: string[]
}

type ExpiryChoice = '30' | '90' | '365' | 'never'

const EXPIRY_LABELS: Record<ExpiryChoice, string> = {
  '30': '30 days',
  '90': '90 days',
  '365': '1 year',
  never: 'Never',
}

/** How a token came to be, where that was not this page. */
const ORIGIN_LABELS: Record<string, string> = {
  clipper: 'Browser clipper',
  'migration:clipper': 'Browser clipper',
  api: 'Made over the API',
}

type ScopeResource = Scope extends `${infer Resource}:${string}` ? Resource : never

const SCOPE_GROUPS = {
  model: 'Models',
  library: 'Libraries',
  like: 'Likes',
  queue: 'Print queue',
  print: 'Print history',
  filament: 'Filament',
  printer: 'Printers',
  health: 'Library health',
  user: 'Accounts',
  settings: 'System settings',
  diagnostics: 'Diagnostics',
  webhook: 'Webhooks',
} satisfies Record<ScopeResource, string>

// A fixed zone, so the server and the browser render the same day.
const DATE = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' })

function Day({ value }: { value: string }) {
  return <time dateTime={value}>{DATE.format(new Date(value))}</time>
}

export function ApiTokens({
  own,
  others,
  availableScopes,
  expiryChoices,
}: {
  own: TokenRow[]
  /** Everyone else's tokens; undefined unless the reader is an admin. */
  others?: TokenRow[]
  availableScopes: Scope[]
  expiryChoices: ExpiryChoice[]
}) {
  const router = useRouter()
  const [adding, setAdding] = useState(false)
  const [created, setCreated] = useState<{ id: string; token: string }>()
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [pending, startTransition] = useTransition()
  const flagged = others?.filter((token) => token.exceptions.length > 0).length ?? 0

  function revoke(token: TokenRow) {
    const whose = token.owner ? `, which belongs to ${token.owner.name}` : ''
    if (!confirm(`Revoke "${token.name}"${whose}? Anything using it stops working at once.`)) return
    setError('')
    setMessage('')
    startTransition(async () => {
      const result = await revokeToken(token.id)
      if (result.ok) {
        setCreated((current) => (current?.id === token.id ? undefined : current))
        setMessage(`Revoked ${token.name}.`)
      } else setError(result.error)
      router.refresh()
    })
  }

  return (
    <div className="space-y-8">
      <section aria-labelledby="your-tokens" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="your-tokens" className="text-base font-semibold tracking-tight">
            Your tokens
          </h2>
          {!adding && (
            <Button
              size="sm"
              onClick={() => {
                setCreated(undefined)
                setMessage('')
                setError('')
                setAdding(true)
              }}
            >
              <Plus />
              New token
            </Button>
          )}
        </div>

        {adding && (
          <Card>
            <CardContent className="p-4">
              <TokenForm
                availableScopes={availableScopes}
                expiryChoices={expiryChoices}
                onCancel={() => setAdding(false)}
                onCreated={(result) => {
                  setAdding(false)
                  setCreated(result)
                  router.refresh()
                }}
              />
            </CardContent>
          </Card>
        )}

        {created && (
          <NewToken key={created.id} token={created.token} onClose={() => setCreated(undefined)} />
        )}
        {message && (
          <p role="status" className="text-sm">
            {message}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-[var(--color-danger)]">
            {error}
          </p>
        )}

        {own.length > 0 ? (
          <TokenList tokens={own} pending={pending} onRevoke={revoke} />
        ) : (
          !adding && (
            <EmptyState
              icon={<KeyRound />}
              title="No tokens yet"
              description="Make one for each script or app that should use PrintBench as you, such as Home Assistant."
            />
          )
        )}
      </section>

      {others && (
        <section aria-labelledby="other-tokens" className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="other-tokens" className="text-base font-semibold tracking-tight">
              Other people’s tokens
            </h2>
            {flagged > 0 && <Badge tone="danger">{flagged} outside the policy</Badge>}
          </div>
          {others.length > 0 ? (
            <TokenList tokens={others} pending={pending} onRevoke={revoke} />
          ) : (
            <p className="text-sm text-[var(--color-ink-muted)]">Nobody else has a token.</p>
          )}
        </section>
      )}
    </div>
  )
}

function TokenList({
  tokens,
  pending,
  onRevoke,
}: {
  tokens: TokenRow[]
  pending: boolean
  onRevoke: (token: TokenRow) => void
}) {
  return (
    <Card>
      <ul className="divide-y divide-[var(--color-border)]">
        {tokens.map((token) => (
          <li key={token.id} className="flex items-start justify-between gap-3 p-4">
            <div className="min-w-0 space-y-1">
              <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                <span className="break-words">{token.name}</span>
                <code className="font-mono text-xs font-normal text-[var(--color-ink-muted)]">
                  {token.displayPrefix}…
                </code>
                {ORIGIN_LABELS[token.createdVia] && (
                  <Badge>{ORIGIN_LABELS[token.createdVia]}</Badge>
                )}
                {token.expired && <Badge tone="danger">Expired</Badge>}
              </p>
              {token.owner && (
                <p className="text-sm">
                  {token.owner.name}{' '}
                  <span className="break-all text-xs text-[var(--color-ink-faint)]">
                    {token.owner.email}
                  </span>
                </p>
              )}
              <p className="text-xs text-[var(--color-ink-muted)]">
                Made <Day value={token.createdAt} />
                {' · '}
                {token.expiresAt ? (
                  <>
                    {token.expired ? 'Expired' : 'Expires'} <Day value={token.expiresAt} />
                  </>
                ) : (
                  'Never expires'
                )}
                {' · '}
                {token.lastUsedAt ? (
                  <>
                    Last used <Day value={token.lastUsedAt} />
                    {token.lastUsedFrom && ` from ${token.lastUsedFrom}`}
                  </>
                ) : (
                  'Never used'
                )}
              </p>
              <p className="break-words font-mono text-xs text-[var(--color-ink-faint)]">
                {token.scopes.join(', ')}
              </p>
              {token.exceptions.length > 0 && (
                <p className="text-xs text-[var(--color-danger)]">
                  Outside the policy: {token.exceptions.join('; ')}
                </p>
              )}
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0"
              disabled={pending}
              aria-label={`Revoke ${token.name}`}
              onClick={() => onRevoke(token)}
            >
              <Trash2 />
              Revoke
            </Button>
          </li>
        ))}
      </ul>
    </Card>
  )
}

/** The scopes offered are only those the reader's role can use; the server checks again. */
function TokenForm({
  availableScopes,
  expiryChoices,
  onCancel,
  onCreated,
}: {
  availableScopes: Scope[]
  expiryChoices: ExpiryChoice[]
  onCancel: () => void
  onCreated: (created: { id: string; token: string }) => void
}) {
  const presetFor = (preset: ScopePreset) =>
    SCOPE_PRESETS[preset].scopes.filter((scope) => availableScopes.includes(scope))

  const [name, setName] = useState('')
  const [expiry, setExpiry] = useState<ExpiryChoice | undefined>(
    expiryChoices.includes('90') ? '90' : expiryChoices[0],
  )
  const [selected, setSelected] = useState<Set<Scope>>(() => new Set(presetFor('read')))
  const [error, setError] = useState('')
  const [pending, startTransition] = useTransition()

  function toggle(scope: Scope, on: boolean) {
    setSelected((current) => {
      const next = new Set(current)
      if (on) next.add(scope)
      else next.delete(scope)
      return next
    })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!expiry) return
    setError('')
    startTransition(async () => {
      const result = await createToken({ name, expiry, scopes: [...selected] })
      if (result.ok) onCreated({ id: result.id, token: result.token })
      else setError(result.error)
    })
  }

  return (
    <form onSubmit={submit} className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-[1fr_12rem]">
        <Field label="Token name" htmlFor="token-name" hint="What will use it.">
          <Input
            id="token-name"
            required
            maxLength={80}
            autoComplete="off"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Home Assistant"
          />
        </Field>
        <Field
          label="Expires after"
          htmlFor="token-expiry"
          error={
            expiryChoices.length === 0
              ? 'This instance’s token policy allows none of the lifetimes offered here.'
              : undefined
          }
        >
          <Select
            id="token-expiry"
            value={expiry ?? ''}
            disabled={expiryChoices.length === 0}
            onChange={(event) => setExpiry(event.target.value as ExpiryChoice)}
          >
            {expiryChoices.map((choice) => (
              <option key={choice} value={choice}>
                {EXPIRY_LABELS[choice]}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <fieldset className="grid gap-3">
        <legend className="mb-2 text-sm font-medium">Scopes</legend>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(SCOPE_PRESETS) as ScopePreset[]).map((preset) => (
            <Button
              key={preset}
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setSelected(new Set(presetFor(preset)))}
            >
              {SCOPE_PRESETS[preset].label}
            </Button>
          ))}
        </div>
        <div className="grid items-start gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {Object.entries(SCOPE_GROUPS).map(([resource, label]) => {
            const scopes = availableScopes.filter((scope) => scope.startsWith(resource + ':'))
            if (scopes.length === 0) return null
            return (
              <fieldset
                key={resource}
                className="grid gap-2 rounded-[var(--radius-control)] border border-[var(--color-border)] px-3 pb-3"
              >
                <legend className="px-1 text-sm font-medium">{label}</legend>
                {scopes.map((scope) => (
                  <label key={scope} className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={selected.has(scope)}
                      onChange={(event) => toggle(scope, event.target.checked)}
                    />
                    <span>
                      <code className="font-mono text-xs">{scope}</code>
                      <span className="block text-xs text-[var(--color-ink-muted)]">
                        {SCOPES[scope].description}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
            )
          })}
        </div>
      </fieldset>

      {error && (
        <p role="alert" className="text-sm text-[var(--color-danger)]">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={pending || !name.trim() || selected.size === 0 || !expiry}>
          {pending && <Loader2 className="animate-spin" />}
          Create token
        </Button>
        {/* Closing mid-request would let the late result close, and empty, a form opened since. */}
        <Button type="button" variant="ghost" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

function NewToken({ token, onClose }: { token: string; onClose: () => void }) {
  const [copyStatus, setCopyStatus] = useState('')

  async function copy() {
    try {
      await navigator.clipboard.writeText(token)
      setCopyStatus('Token copied.')
    } catch {
      setCopyStatus('Select the token and copy it using your browser.')
    }
  }

  return (
    <Card>
      <CardContent className="grid gap-3 p-4">
        <Field
          label="New token"
          htmlFor="new-token"
          hint="Copy this token now. PrintBench only shows it once."
        >
          <Input
            id="new-token"
            value={token}
            readOnly
            autoComplete="off"
            spellCheck={false}
            onFocus={(event) => event.target.select()}
            className="font-mono text-xs"
          />
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="secondary" onClick={copy}>
            Copy token
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            Hide
          </Button>
          <p role="status" className="text-sm">
            {copyStatus}
          </p>
        </div>
      </CardContent>
    </Card>
  )
}

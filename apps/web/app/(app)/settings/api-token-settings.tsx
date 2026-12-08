'use client'

import { useState, useTransition, type FormEvent } from 'react'
import { SCOPES, SCOPE_PRESETS, type Scope, type ScopePreset } from '@pb/api/scopes'
import { createApiTokenAction, revokeApiTokenAction } from './api-token-actions'

interface TokenEntry {
  id: string
  name: string
  displayPrefix: string
  scopes: string[]
  createdAt: Date
  expiresAt: Date | null
  lastUsedAt: Date | null
}

type ExpiryChoice = '30' | '90' | '365' | 'never'

const EXPIRY_LABELS: Record<ExpiryChoice, string> = {
  '30': '30 days',
  '90': '90 days',
  '365': '1 year',
  never: 'Never',
}

const buttonClass =
  'rounded-md border border-[var(--color-border)] px-3 py-2 text-sm font-medium disabled:opacity-50'
const fieldClass = 'rounded-md border border-[var(--color-border)] bg-transparent px-3 py-2'

function day(date: Date) {
  return <time dateTime={date.toISOString()}>{date.toISOString().slice(0, 10)}</time>
}

/**
 * Personal API tokens. A token acts as its owner, limited to the scopes ticked
 * here; the scopes offered are only those the owner's role can use.
 */
export function ApiTokenSettings({
  initialTokens,
  availableScopes,
  expiryChoices,
}: {
  initialTokens: TokenEntry[]
  availableScopes: Scope[]
  expiryChoices: ExpiryChoice[]
}) {
  const presetFor = (preset: ScopePreset) =>
    SCOPE_PRESETS[preset].scopes.filter((scope) => availableScopes.includes(scope))

  const [tokens, setTokens] = useState(initialTokens)
  const [name, setName] = useState('')
  const defaultExpiry = expiryChoices.includes('90') ? '90' : expiryChoices[0]
  const [expiry, setExpiry] = useState<ExpiryChoice | undefined>(defaultExpiry)
  const [selected, setSelected] = useState<Set<Scope>>(() => new Set(presetFor('read')))
  const [created, setCreated] = useState<{ id: string; token: string }>()
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [pending, startTransition] = useTransition()
  // Read once: whether a token has expired only needs to be right as of page load.
  const [now] = useState(() => Date.now())

  function toggle(scope: Scope, on: boolean) {
    setSelected((current) => {
      const next = new Set(current)
      if (on) next.add(scope)
      else next.delete(scope)
      return next
    })
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!expiry) return
    setError('')
    setMessage('')
    startTransition(async () => {
      const result = await createApiTokenAction({ name, expiry, scopes: [...selected] })
      if ('error' in result) {
        setError(result.error ?? '')
        return
      }
      setTokens((current) => [result.entry, ...current])
      setCreated({ id: result.entry.id, token: result.token })
      setName('')
    })
  }

  function revoke(entry: TokenEntry) {
    setError('')
    setMessage('')
    startTransition(async () => {
      const result = await revokeApiTokenAction(entry.id)
      if ('error' in result) {
        setError(result.error ?? '')
        return
      }
      setTokens((current) => current.filter((token) => token.id !== entry.id))
      setCreated((current) => (current?.id === entry.id ? undefined : current))
      setMessage(`Revoked ${entry.name}.`)
    })
  }

  return (
    <section
      id="api-tokens"
      aria-labelledby="api-tokens-heading"
      className="space-y-4 rounded-lg border border-[var(--color-border)] p-4"
    >
      <h2 id="api-tokens-heading" className="text-lg font-semibold">
        API tokens
      </h2>
      <p className="text-sm">
        Let scripts and other apps use PrintBench as you. Send a token as{' '}
        <code className="font-mono">Authorization: Bearer &lt;token&gt;</code> to{' '}
        <code className="font-mono">/api/v1</code>. A token can only do what both its scopes and
        your role allow. The API is described at{' '}
        <a className="underline" href="/api/v1/openapi.json">
          /api/v1/openapi.json
        </a>
        .
      </p>

      <form onSubmit={create} className="grid gap-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="grid min-w-40 flex-1 gap-1 text-sm">
            Token name
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Home Assistant"
              autoComplete="off"
              maxLength={80}
              required
              className={fieldClass}
            />
          </label>
          <label className="grid gap-1 text-sm">
            Expires after
            <select
              value={expiry ?? ''}
              onChange={(event) => setExpiry(event.target.value as ExpiryChoice)}
              className={fieldClass}
            >
              {expiryChoices.map((choice) => (
                <option key={choice} value={choice}>
                  {EXPIRY_LABELS[choice]}
                </option>
              ))}
            </select>
          </label>
        </div>

        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm font-medium">Scopes</legend>
          <div className="flex flex-wrap gap-2">
            {(Object.keys(SCOPE_PRESETS) as ScopePreset[]).map((preset) => (
              <button
                key={preset}
                type="button"
                className={buttonClass}
                onClick={() => setSelected(new Set(presetFor(preset)))}
              >
                {SCOPE_PRESETS[preset].label}
              </button>
            ))}
          </div>
          <div className="grid gap-1 sm:grid-cols-2">
            {availableScopes.map((scope) => (
              <label key={scope} className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={selected.has(scope)}
                  onChange={(event) => toggle(scope, event.target.checked)}
                />
                <span>
                  <code className="font-mono">{scope}</code>
                  <span className="block text-[var(--color-ink-muted)]">
                    {SCOPES[scope].description}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <button
          className={buttonClass + ' justify-self-start'}
          disabled={pending || !name.trim() || selected.size === 0 || !expiry}
        >
          Create token
        </button>
      </form>

      {created && (
        <div className="grid gap-2">
          <label className="grid gap-1 text-sm">
            New token
            <input
              value={created.token}
              readOnly
              autoComplete="off"
              spellCheck={false}
              onFocus={(event) => event.target.select()}
              className="w-full rounded-md border border-[var(--color-border)] bg-transparent p-2 font-mono"
            />
          </label>
          <p className="text-sm">Copy this token now. PrintBench only shows it once.</p>
          <button
            type="button"
            className={buttonClass + ' justify-self-start'}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(created.token)
                setMessage('Token copied.')
              } catch {
                setMessage('Select the token and copy it using your browser.')
              }
            }}
          >
            Copy token
          </button>
        </div>
      )}

      {tokens.length > 0 && (
        <ul className="divide-y divide-[var(--color-border)]">
          {tokens.map((entry) => {
            const expired = entry.expiresAt !== null && entry.expiresAt.getTime() <= now
            return (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {entry.name}{' '}
                    <code className="font-mono text-[var(--color-ink-muted)]">
                      {entry.displayPrefix}…
                    </code>
                  </p>
                  <p className="text-sm">
                    {entry.expiresAt ? (
                      <>
                        {expired ? 'Expired ' : 'Expires '}
                        {day(entry.expiresAt)}
                      </>
                    ) : (
                      'Never expires'
                    )}
                    {' · '}
                    {entry.lastUsedAt ? <>Last used {day(entry.lastUsedAt)}</> : 'Never used'}
                  </p>
                  <p className="text-sm break-words text-[var(--color-ink-muted)]">
                    {entry.scopes.join(', ')}
                  </p>
                </div>
                <button
                  type="button"
                  className={buttonClass}
                  disabled={pending}
                  aria-label={'Revoke ' + entry.name}
                  onClick={() => revoke(entry)}
                >
                  Revoke
                </button>
              </li>
            )
          })}
        </ul>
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
    </section>
  )
}

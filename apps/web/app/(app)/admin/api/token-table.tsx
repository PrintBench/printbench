'use client'

import { useState, useTransition } from 'react'
import { revokeTokenAsAdmin } from './actions'

export interface AdminTokenRow {
  id: string
  name: string
  displayPrefix: string
  scopes: string[]
  createdVia: string
  createdAt: string
  expiresAt: string | null
  lastUsedAt: string | null
  lastUsedFrom: string | null
  owner: { id: string; name: string; email: string }
  /** Why this token would not be allowed today; empty when it would. */
  exceptions: string[]
}

const buttonClass =
  'rounded-md border border-[var(--color-border)] px-3 py-1.5 text-sm font-medium disabled:opacity-50'

function day(value: string) {
  return <time dateTime={value}>{value.slice(0, 10)}</time>
}

/** Every live token on the instance, with what an admin needs to decide whether it should be. */
export function TokenTable({ tokens: initial }: { tokens: AdminTokenRow[] }) {
  const [tokens, setTokens] = useState(initial)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [now] = useState(() => Date.now())
  const flagged = tokens.filter((token) => token.exceptions.length > 0).length

  function revoke(token: AdminTokenRow) {
    const ok = window.confirm(
      `Revoke "${token.name}", which belongs to ${token.owner.name}? Anything using it stops working at once.`,
    )
    if (!ok) return
    setError(null)
    startTransition(async () => {
      const result = await revokeTokenAsAdmin(token.id)
      if ('error' in result) setError(result.error)
      else setTokens((current) => current.filter((entry) => entry.id !== token.id))
    })
  }

  return (
    <section className="grid gap-3">
      <h2 className="text-base font-semibold">
        Tokens <span className="font-normal text-[var(--color-ink-muted)]">({tokens.length})</span>
      </h2>
      {flagged > 0 && (
        <p className="text-sm">
          {flagged === 1 ? '1 token is' : `${flagged} tokens are`} outside the current policy.
        </p>
      )}
      {tokens.length === 0 ? (
        <p className="text-sm text-[var(--color-ink-muted)]">Nobody has made an API token yet.</p>
      ) : (
        <ul className="divide-y divide-[var(--color-border)]">
          {tokens.map((token) => {
            const expired = token.expiresAt !== null && Date.parse(token.expiresAt) <= now
            return (
              <li key={token.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
                <div className="min-w-0 grid gap-0.5">
                  <p className="text-sm font-medium">
                    {token.name}{' '}
                    <code className="font-mono text-[var(--color-ink-muted)]">
                      {token.displayPrefix}…
                    </code>
                    {token.createdVia !== 'ui' && (
                      <span className="text-[var(--color-ink-muted)]"> · {token.createdVia}</span>
                    )}
                  </p>
                  <p className="text-sm">
                    {token.owner.name}{' '}
                    <span className="text-[var(--color-ink-muted)]">{token.owner.email}</span>
                  </p>
                  <p className="text-sm">
                    Made {day(token.createdAt)}
                    {' · '}
                    {token.expiresAt ? (
                      <>
                        {expired ? 'Expired ' : 'Expires '}
                        {day(token.expiresAt)}
                      </>
                    ) : (
                      'Never expires'
                    )}
                    {' · '}
                    {token.lastUsedAt ? (
                      <>
                        Last used {day(token.lastUsedAt)}
                        {token.lastUsedFrom && <> from {token.lastUsedFrom}</>}
                      </>
                    ) : (
                      'Never used'
                    )}
                  </p>
                  <p className="text-sm break-words text-[var(--color-ink-muted)]">
                    {token.scopes.join(', ')}
                  </p>
                  {token.exceptions.length > 0 && (
                    <ul className="text-sm text-[var(--color-danger)]">
                      {token.exceptions.map((reason) => (
                        <li key={reason}>{reason}</li>
                      ))}
                    </ul>
                  )}
                </div>
                <button
                  type="button"
                  className={buttonClass}
                  disabled={pending}
                  aria-label={'Revoke ' + token.name}
                  onClick={() => revoke(token)}
                >
                  Revoke
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {error && (
        <p role="alert" className="text-sm text-[var(--color-danger)]">
          {error}
        </p>
      )}
    </section>
  )
}

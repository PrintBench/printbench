'use client'

import { useState, useTransition } from 'react'
import type { readBambuMonitorSettings } from '@pb/core/bambu-monitor'
import type { BambuMonitorSignIn } from '@pb/core/bambu-monitor-sign-in'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import {
  cancelBambuCloudSignIn,
  chooseBambuPrinter,
  connectBambuCloud,
  disconnectBambuCloud,
  verifyBambuCloud,
} from './bambu-actions'

type Settings = Awaited<ReturnType<typeof readBambuMonitorSettings>>
type Challenge = Extract<BambuMonitorSignIn, { state: 'verification' }>

export function BambuCloudSettings({ settings }: { settings: Settings }) {
  const [showForm, setShowForm] = useState(!settings.connected)
  const [challenge, setChallenge] = useState<Challenge | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function run(action: () => Promise<{ ok: true } | { ok: false; error: string }>) {
    setError(null)
    startTransition(async () => {
      try {
        const result = await action()
        if (!result.ok) setError(result.error)
      } catch {
        setError('Could not update Bambu Cloud. Try again.')
      }
    })
  }

  function signIn(data: FormData) {
    run(async () => {
      const result = challenge
        ? await verifyBambuCloud(challenge.challengeId, String(data.get('code') ?? '').trim())
        : await connectBambuCloud(
            String(data.get('email') ?? ''),
            String(data.get('password') ?? ''),
          )
      if (result.ok) {
        if (result.state.state === 'verification') setChallenge(result.state)
        else {
          setChallenge(null)
          setShowForm(false)
        }
      }
      return result
    })
  }

  return (
    <Card className="mb-6">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>Bambu Cloud</CardTitle>
          <Badge>Beta</Badge>
        </div>
        <CardDescription>
          Show live print status on Home using a Global Bambu account.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {settings.connected && (
          <div className="flex flex-wrap items-center gap-2">
            {settings.signInRequired ? (
              <Badge tone="danger">Sign-in required</Badge>
            ) : (
              <Badge tone="accent">Account connected</Badge>
            )}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => {
                setError(null)
                setShowForm(true)
              }}
            >
              Reconnect
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() =>
                run(async () => {
                  const result = await disconnectBambuCloud()
                  if (result.ok) {
                    setChallenge(null)
                    setShowForm(true)
                  }
                  return result
                })
              }
            >
              Disconnect
            </Button>
          </div>
        )}
        {(showForm || !settings.connected) && (
          <form action={signIn} className="space-y-3" key={challenge?.challengeId ?? 'signin'}>
            {challenge ? (
              <label className="block max-w-xs space-y-1 text-sm font-medium">
                <span>
                  {challenge.method === 'email' ? 'Code from your email' : 'Authenticator code'}
                </span>
                <Input
                  name="code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  minLength={6}
                  maxLength={6}
                  required
                  disabled={pending}
                />
              </label>
            ) : (
              <div className="grid max-w-2xl gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-sm font-medium">
                  <span>Bambu account email</span>
                  <Input
                    name="email"
                    type="email"
                    autoComplete="username"
                    maxLength={254}
                    required
                    disabled={pending}
                  />
                </label>
                <label className="space-y-1 text-sm font-medium">
                  <span>Bambu password</span>
                  <Input
                    name="password"
                    type="password"
                    autoComplete="current-password"
                    maxLength={1024}
                    required
                    disabled={pending}
                  />
                </label>
              </div>
            )}
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={pending}>
                {pending ? 'Connecting…' : challenge ? 'Verify code' : 'Connect Bambu account'}
              </Button>
              {(challenge || settings.connected) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    run(async () => {
                      const result = challenge
                        ? await cancelBambuCloudSignIn(challenge.challengeId)
                        : ({ ok: true } as const)
                      if (result.ok) {
                        setChallenge(null)
                        setShowForm(!settings.connected)
                      }
                      return result
                    })
                  }
                >
                  Cancel
                </Button>
              )}
            </div>
          </form>
        )}
        {error && (
          <p role="alert" className="text-sm text-[var(--color-danger)]">
            {error}
          </p>
        )}
        {settings.connected &&
          (settings.devices.length > 0 ? (
            <fieldset
              disabled={pending}
              className="max-w-xl"
              aria-describedby="bambu-printer-visibility"
            >
              <legend className="mb-2 text-sm font-medium">Show on Home</legend>
              <p
                className="mb-2 text-xs text-[var(--color-ink-muted)]"
                id="bambu-printer-visibility"
              >
                Members and admins can see the selected printers and their current jobs.
              </p>
              <ul className="divide-y divide-[var(--color-border)] rounded-[var(--radius-control)] border border-[var(--color-border)]">
                {settings.devices.map((printer) => (
                  <li key={printer.id}>
                    <label className="flex items-center gap-3 px-3 py-2.5 text-sm">
                      <input
                        type="checkbox"
                        checked={printer.selected}
                        className="size-4 accent-[var(--color-accent)]"
                        onChange={(event) => {
                          const selected = event.currentTarget.checked
                          run(() => chooseBambuPrinter(printer.id, selected))
                        }}
                      />
                      <span className="min-w-0 break-words">{printer.name}</span>
                      {printer.model && printer.model !== printer.name && (
                        <span className="ml-auto text-xs text-[var(--color-ink-muted)]">
                          {printer.model}
                        </span>
                      )}
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
          ) : (
            <p className="text-sm text-[var(--color-ink-muted)]">
              No printers are bound to this Bambu account.
            </p>
          ))}
        <p className="text-xs text-[var(--color-ink-muted)]">
          Cloud monitoring verified on A1 mini with firmware 01.09.00.00.
        </p>
      </CardContent>
    </Card>
  )
}

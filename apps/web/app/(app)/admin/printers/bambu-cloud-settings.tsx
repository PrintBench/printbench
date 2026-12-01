'use client'

import { useEffect, useState, useTransition } from 'react'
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

const brokerLabels = {
  inactive: 'Account saved',
  waiting: 'Waiting for printer status',
  connected: 'Broker connected',
  unreachable: 'Broker unreachable',
  reconnecting: 'Connection lost',
  'worker-stopped': 'Worker not responding',
  'not-reporting': 'Status not updating',
} as const

const REFRESH_MS = 10_000
const REFRESH_TIMEOUT_MS = 8_000

type BrokerState = Pick<Settings, 'brokerStatus' | 'signInRequired'>

/**
 * The connection state, kept current while the page is open, or null if the latest check failed.
 * It is fetched as JSON because a failed `router.refresh()` reloads the page, which would lose a
 * half-finished sign-in.
 */
function useBrokerState(settings: Settings, paused: boolean): BrokerState | null {
  // Remembers which settings it followed, so newer ones from the server take over.
  const [latest, setLatest] = useState<{ since: Settings; state: BrokerState | null }>()

  useEffect(() => {
    if (paused) return
    let stopped = false
    let pending: AbortController | undefined
    async function refresh() {
      if (document.visibilityState !== 'visible' || pending) return
      const request = new AbortController()
      pending = request
      const timeout = window.setTimeout(() => request.abort(), REFRESH_TIMEOUT_MS)
      try {
        const response = await fetch('/api/admin/bambu-status', {
          cache: 'no-store',
          signal: request.signal,
        })
        if (!response.ok) throw new Error('Bambu Cloud status unavailable')
        const state = (await response.json()) as BrokerState
        if (!stopped) setLatest({ since: settings, state })
      } catch {
        if (!stopped) setLatest({ since: settings, state: null })
      } finally {
        window.clearTimeout(timeout)
        pending = undefined
      }
    }
    const interval = window.setInterval(() => void refresh(), REFRESH_MS)
    const visibilityChanged = () => void refresh()
    document.addEventListener('visibilitychange', visibilityChanged)
    return () => {
      stopped = true
      pending?.abort()
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', visibilityChanged)
    }
  }, [paused, settings])

  return latest?.since === settings ? latest.state : settings
}

export function BambuCloudSettings({ settings }: { settings: Settings }) {
  const [showForm, setShowForm] = useState(!settings.connected)
  const [challenge, setChallenge] = useState<Challenge | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const broker = useBrokerState(settings, pending)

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
          Show live print status on the Dashboard using a Global Bambu account.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {settings.connected && (
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              role="status"
              tone={
                broker?.signInRequired ||
                broker?.brokerStatus === 'unreachable' ||
                broker?.brokerStatus === 'worker-stopped' ||
                broker?.brokerStatus === 'not-reporting'
                  ? 'danger'
                  : broker?.brokerStatus === 'connected'
                    ? 'accent'
                    : 'neutral'
              }
            >
              {!broker
                ? 'Status unavailable'
                : broker.signInRequired
                  ? 'Sign-in required'
                  : brokerLabels[broker.brokerStatus]}
            </Badge>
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
              onClick={() => {
                const warning =
                  'Disconnect Bambu Cloud? The saved sign-in and your printer selections are removed.'
                if (!confirm(warning)) return
                run(async () => {
                  const result = await disconnectBambuCloud()
                  if (result.ok) {
                    setChallenge(null)
                    setShowForm(true)
                  }
                  return result
                })
              }}
            >
              Disconnect
            </Button>
          </div>
        )}
        {broker?.brokerStatus === 'unreachable' && (
          <p className="text-sm text-[var(--color-danger)]">
            The worker is retrying its connection to Bambu Cloud. Check that it can reach{' '}
            <code>{settings.brokerAddress}</code> over outbound TLS.
          </p>
        )}
        {broker?.brokerStatus === 'reconnecting' && (
          <p className="text-sm text-[var(--color-ink-muted)]">
            The worker reached Bambu Cloud but lost the connection, and is retrying.
          </p>
        )}
        {broker?.brokerStatus === 'worker-stopped' && (
          <p className="text-sm text-[var(--color-danger)]">
            The background worker isn’t responding, so printer status won’t appear. Check that it is
            running, and look at its log.
          </p>
        )}
        {broker?.brokerStatus === 'not-reporting' && (
          <p className="text-sm text-[var(--color-danger)]">
            The background worker is running but isn’t recording printer status. Look in its log for
            Bambu Cloud messages, and check that it runs the same version as this page.
          </p>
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
              <legend className="mb-2 text-sm font-medium">Show on Dashboard</legend>
              <p
                className="mb-2 text-xs text-[var(--color-ink-muted)]"
                id="bambu-printer-visibility"
              >
                Members and admins can see the selected printers and their current jobs.
              </p>
              <ul className="divide-y divide-[var(--color-border)] rounded-[var(--radius-control)] border border-[var(--color-border)]">
                {settings.devices.map((printer) => (
                  <li key={printer.id}>
                    <label className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-sm">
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
                      {printer.missing && (
                        <span className="basis-full pl-7 text-xs text-[var(--color-ink-muted)]">
                          Not in Bambu’s list at the last sign-in. Untick to remove it.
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

'use client'

import { useEffect, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { AgentSetup, type AgentStatus } from './agent-setup'
import { BatteryWarning } from 'lucide-react'
import type { BlinkSettings } from '@pb/core/blink-monitor'
import type { BlinkMonitorSignIn } from '@pb/core/blink-monitor-sign-in'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { LocalTime } from '@/components/ui/local-time'
import { Select } from '@/components/ui/select'
import {
  cancelBlinkConnect,
  chooseCameraInterval,
  chooseCameraPrinter,
  chooseCameraRetention,
  connectBlink,
  disconnectBlinkCameras,
  takeTestPicture,
  verifyBlink,
} from './blink-actions'

type Challenge = Extract<BlinkMonitorSignIn, { state: 'verification' }>
type Result = { ok: true } | { ok: false; error: string }

const INTERVALS = [5, 10, 15, 30, 60]
/** How long the page keeps checking for a picture someone asked for. */
const PENDING_REFRESH_MS = 5_000

const statusLabels = {
  ok: 'Connected',
  'sign-in-required': 'Sign-in required',
  unreachable: 'Blink unreachable',
  'worker-stopped': 'Worker not responding',
} as const

function codeLabel(challenge: Challenge) {
  const to = challenge.destination ? ` to ${challenge.destination}` : ''
  switch (challenge.channel) {
    case 'sms':
      return `Code Blink sent by text${to}`
    case 'email':
      return `Code Blink sent by email${to}`
    case 'whatsapp':
      return `Code Blink sent by WhatsApp${to}`
    case 'voice':
      return `Code from Blink’s phone call${to}`
    default:
      return 'Code from Blink'
  }
}

export function BlinkCameraSettings({
  settings,
  retentionDays,
  agent,
}: {
  agent: AgentStatus
  settings: BlinkSettings
  retentionDays: number
}) {
  const router = useRouter()
  const [viaAgent, setViaAgent] = useState(Boolean(settings.agentId))
  const [showForm, setShowForm] = useState(!settings.connected)
  const [challenge, setChallenge] = useState<Challenge | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [retention, setRetention] = useState(String(retentionDays))
  const [pending, startTransition] = useTransition()
  const waiting = settings.cameras.some((camera) => camera.snapPending)

  // A test picture takes the worker a few seconds; follow it until it lands.
  useEffect(() => {
    if (!waiting) return
    const timer = window.setInterval(() => router.refresh(), PENDING_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [waiting, router])

  function run(action: () => Promise<Result>) {
    setError(null)
    startTransition(async () => {
      try {
        const result = await action()
        if (!result.ok) setError(result.error)
      } catch {
        setError('Could not update Blink. Try again.')
      }
    })
  }

  function signIn(data: FormData) {
    run(async () => {
      const result = challenge
        ? await verifyBlink(challenge.challengeId, String(data.get('code') ?? '').trim())
        : await connectBlink(
            String(data.get('blink-email') ?? ''),
            String(data.get('blink-password') ?? ''),
            viaAgent ? (agent?.id ?? '') : null,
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

  const noPrinters = settings.printers.length === 0

  return (
    <Card className="mb-6" id="blink-cameras">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>Blink cameras</CardTitle>
          <Badge>Beta</Badge>
        </div>
        <CardDescription>
          Show a picture of each Bambu printer beside its job on the Dashboard, and keep the
          pictures taken during a print with its history.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!challenge && (
          <AgentSetup
            agent={agent}
            connectedId={settings.agentId}
            editing={showForm || !settings.connected}
            viaAgent={viaAgent}
            onSelect={setViaAgent}
            disabled={pending}
          />
        )}
        {noPrinters && !settings.connected ? (
          <p className="text-sm text-[var(--color-ink-muted)]">
            Choose a Bambu printer to show on the Dashboard first. A camera watches one of those
            printers.
          </p>
        ) : (
          <>
            {settings.connected && settings.status && (
              <div className="flex flex-wrap items-center gap-2">
                <Badge role="status" tone={settings.status === 'ok' ? 'accent' : 'danger'}>
                  {statusLabels[settings.status]}
                </Badge>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    setError(null)
                    setViaAgent(Boolean(settings.agentId))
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
                    if (
                      !confirm(
                        'Disconnect Blink? The saved sign-in and camera choices are removed. Pictures already taken stay with their prints.',
                      )
                    )
                      return
                    run(async () => {
                      const result = await disconnectBlinkCameras()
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
            {settings.status === 'worker-stopped' && (
              <p className="text-sm text-[var(--color-danger)]">
                The background worker isn’t responding, so no pictures are being taken. Check that
                it is running, and look at its log.
              </p>
            )}
            {settings.connected && settings.lastError && settings.status !== 'ok' && (
              <p className="text-sm text-[var(--color-danger)]">{settings.lastError}</p>
            )}

            {(showForm || !settings.connected) && (
              <form action={signIn} className="space-y-3" key={challenge?.challengeId ?? 'signin'}>
                {challenge ? (
                  <label className="block max-w-xs space-y-1 text-sm font-medium">
                    <span>{codeLabel(challenge)}</span>
                    <Input
                      name="code"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="[0-9]{4,8}"
                      minLength={4}
                      maxLength={8}
                      required
                      disabled={pending}
                    />
                  </label>
                ) : (
                  <div className="grid max-w-2xl gap-3 sm:grid-cols-2">
                    <label className="space-y-1 text-sm font-medium">
                      <span>Blink account email</span>
                      <Input
                        name="blink-email"
                        type="email"
                        autoComplete="off"
                        maxLength={254}
                        required
                        disabled={pending}
                      />
                    </label>
                    <label className="space-y-1 text-sm font-medium">
                      <span>Blink password</span>
                      <Input
                        name="blink-password"
                        type="password"
                        autoComplete="off"
                        maxLength={1024}
                        required
                        disabled={pending}
                      />
                    </label>
                  </div>
                )}
                <div className="flex gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    disabled={pending || (!challenge && viaAgent && !agent?.online)}
                  >
                    {pending ? 'Connecting…' : challenge ? 'Verify code' : 'Connect Blink account'}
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
                            ? await cancelBlinkConnect(challenge.challengeId)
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
                {!challenge && (
                  <p className="text-xs text-[var(--color-ink-muted)]">
                    PrintBench uses Blink’s unofficial app API, which Blink can change without
                    notice. Blink may list PrintBench as a new phone signed in to your account. The
                    password is used only for sign-in.{' '}
                    {viaAgent && 'Your paired agent receives the sign-in details over HTTPS.'}
                  </p>
                )}
              </form>
            )}
          </>
        )}

        {error && (
          <p role="alert" className="text-sm text-[var(--color-danger)]">
            {error}
          </p>
        )}

        {settings.connected &&
          (settings.cameras.length > 0 ? (
            <fieldset disabled={pending} className="max-w-3xl space-y-2">
              <legend className="mb-2 text-sm font-medium">Cameras</legend>
              <p className="mb-2 text-xs text-[var(--color-ink-muted)]">
                Each printer can have one camera in this beta. While a print runs, its camera takes
                a picture a minute in, then at the interval you choose, when the print pauses, and
                when it ends.
              </p>
              <ul className="divide-y divide-[var(--color-border)] rounded-[var(--radius-control)] border border-[var(--color-border)]">
                {settings.cameras.map((camera) => (
                  <li key={camera.id} className="flex flex-wrap gap-3 px-3 py-3 text-sm">
                    <div className="h-[72px] w-32 shrink-0 overflow-hidden rounded-[var(--radius-control)] bg-[var(--color-surface-2)]">
                      {camera.hasPicture && (
                        // eslint-disable-next-line @next/next/no-img-element -- served by our own route, already sized
                        <img
                          src={`/api/camera-pictures/camera/${camera.id}/thumb?t=${encodeURIComponent(camera.lastSnapAt ?? '')}`}
                          alt={`Latest picture from ${camera.name}`}
                          className="h-full w-full object-cover"
                        />
                      )}
                    </div>
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-medium break-words">{camera.name}</span>
                        <span className="text-xs text-[var(--color-ink-muted)]">
                          {camera.productType}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="flex items-center gap-2 text-xs">
                          <span className="sr-only">Printer watched by {camera.name}</span>
                          <Select
                            className="h-9 w-48"
                            value={camera.printerId ?? ''}
                            onChange={(event) => {
                              const value = event.currentTarget.value
                              run(() => chooseCameraPrinter(camera.id, value || null))
                            }}
                          >
                            <option value="">Not watching a printer</option>
                            {settings.printers.map((printer) => (
                              <option key={printer.id} value={printer.id}>
                                {printer.name}
                              </option>
                            ))}
                          </Select>
                        </label>
                        <label className="flex items-center gap-2 text-xs">
                          <span>Every</span>
                          <Select
                            className="h-9 w-28"
                            value={String(camera.intervalMin)}
                            onChange={(event) => {
                              const minutes = Number(event.currentTarget.value)
                              run(() => chooseCameraInterval(camera.id, minutes))
                            }}
                            aria-label={`Minutes between pictures from ${camera.name}`}
                          >
                            {INTERVALS.map((minutes) => (
                              <option key={minutes} value={minutes}>
                                {minutes} min
                              </option>
                            ))}
                          </Select>
                        </label>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={pending || camera.snapPending || camera.missing}
                          onClick={() => run(() => takeTestPicture(camera.id))}
                        >
                          {camera.snapPending ? 'Taking a picture…' : 'Take a test picture'}
                        </Button>
                      </div>
                      {camera.onBattery && (
                        <p className="flex items-start gap-1.5 text-xs text-[var(--color-warning)]">
                          <BatteryWarning aria-hidden="true" className="mt-px size-3.5 shrink-0" />
                          <span>
                            This camera is running on batteries. Each picture wakes it, so frequent
                            pictures during long prints drain them faster. Plug it in by USB or
                            choose a longer interval.
                          </span>
                        </p>
                      )}
                      {camera.missing && (
                        <p className="text-xs text-[var(--color-ink-muted)]">
                          Not on the Blink account at the last sign-in. Choose “Not watching a
                          printer” to remove it.
                        </p>
                      )}
                      {camera.lastError ? (
                        <p className="text-xs text-[var(--color-danger)]">{camera.lastError}</p>
                      ) : (
                        camera.lastSnapAt && (
                          <p className="text-xs text-[var(--color-ink-muted)]">
                            Last picture <LocalTime value={camera.lastSnapAt} />
                          </p>
                        )
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </fieldset>
          ) : (
            <p className="text-sm text-[var(--color-ink-muted)]">
              No cameras on this Blink account. Doorbells are not listed.
            </p>
          ))}

        {settings.connected && (
          <form
            className="flex max-w-xl flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              run(() => chooseCameraRetention(Number(retention)))
            }}
          >
            <label className="space-y-1 text-sm font-medium">
              <span>Keep pictures not attached to a print for</span>
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={1}
                  max={365}
                  required
                  className="w-24"
                  value={retention}
                  onChange={(event) => setRetention(event.currentTarget.value)}
                  disabled={pending}
                />
                <span className="font-normal">days</span>
              </div>
            </label>
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              disabled={pending || retention === String(retentionDays)}
            >
              Save
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  )
}

'use client'

import { useEffect, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/select'
import { createAgentCommand, removeAgent } from './blink-actions'

export type AgentStatus = { version: string | null; id: string; online: boolean } | null
type Invite = { image: string; id: string; secret: string; expiresAt: string }

function commandFor(invite: Invite) {
  // Do not interpolate a user-provided hostname or arbitrary shell input.
  const origin = window.location.origin
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(origin)) return null
  const name = 'printbench-agent-' + invite.id.slice(0, 8)
  return `docker run -d --name ${name} --restart unless-stopped --stop-timeout 65 -v ${name}:/data -e PRINTBENCH_URL=${origin} -e PRINTBENCH_PAIR=${invite.secret} ${invite.image} agent`
}

export function AgentSetup({
  agent,
  connectedId,
  editing,
  viaAgent,
  onSelect,
  disabled,
}: {
  agent: AgentStatus
  connectedId: string | null
  editing: boolean
  viaAgent: boolean
  onSelect: (value: boolean) => void
  disabled: boolean
}) {
  const router = useRouter()
  const [invite, setInvite] = useState<Invite | null>(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [busy, start] = useTransition()
  const command = invite && !agent ? commandFor(invite) : null
  useEffect(() => {
    if (!agent && !invite) return
    const timer = setInterval(
      () => {
        if (!document.hidden && !disabled) router.refresh()
      },
      agent ? 20000 : 3000,
    )
    return () => clearInterval(timer)
  }, [agent, invite, disabled, router])
  useEffect(() => {
    if (!invite) return
    const timer = setTimeout(
      () => {
        setInvite(null)
        if (!agent) setError('The pairing command expired. Create a new one.')
      },
      agent ? 0 : Math.max(0, Date.parse(invite.expiresAt) - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [agent, invite])
  function create() {
    if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(window.location.origin)) {
      setError('Open PrintBench at its HTTPS address to pair an agent.')
      return
    }
    start(async () => {
      try {
        const result = await createAgentCommand()
        if (!result.ok) {
          setError(result.error)
          return
        }
        if (!commandFor(result.invitation)) {
          setError('Open PrintBench using a valid HTTPS hostname.')
          return
        }
        setError('')
        setCopied(false)
        setInvite(result.invitation)
      } catch {
        setError('Could not create a pairing command. Try again.')
      }
    })
  }
  function remove(id: string) {
    if (
      agent &&
      !confirm(
        'Remove this agent? Any Blink connection using it will need to sign in again. Stop the local container when finished.',
      )
    )
      return
    start(async () => {
      try {
        const result = await removeAgent(id)
        if (!result.ok) {
          setError(result.error)
          return
        }
        setInvite(null)
        setError('')
        router.refresh()
      } catch {
        setError('Could not remove the agent. Try again.')
      }
    })
  }
  if (!editing && !agent && !connectedId && !invite) return null
  return (
    <div className="space-y-3 text-sm">
      {editing && (
        <label className="block max-w-xs space-y-1 font-medium">
          <span>Connection</span>
          <Select
            disabled={disabled || busy || !!command}
            value={viaAgent ? 'agent' : 'direct'}
            onChange={(e) => {
              setError('')
              onSelect(e.target.value === 'agent')
            }}
          >
            <option value="direct">Direct</option>
            <option value="agent">PrintBench Agent</option>
          </Select>
        </label>
      )}
      {agent && (
        <div className="flex flex-wrap items-center gap-2">
          <span>PrintBench Agent</span>
          <Badge role="status" tone={agent.online ? 'accent' : 'danger'}>
            {agent.online ? 'Online' : 'Offline'}
          </Badge>
          {agent.version && <span>v{agent.version}</span>}
          {connectedId === agent.id && <span>Used by Blink</span>}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy || disabled}
            onClick={() => remove(agent.id)}
          >
            Remove agent
          </Button>
        </div>
      )}
      {agent?.online && agent.version !== process.env.NEXT_PUBLIC_APP_VERSION && (
        <p role="status">
          Agent version {agent.version ?? 'unknown'} differs from PrintBench{' '}
          {process.env.NEXT_PUBLIC_APP_VERSION}. Recreate the agent container with the matching
          image and keep its volume <code>printbench-agent-{agent.id.slice(0, 8)}</code> to stay
          paired.
        </p>
      )}
      {agent && !agent.online && (
        <p>Check that the agent container is running and can reach PrintBench over HTTPS.</p>
      )}
      {editing && viaAgent && !agent && (
        <div
          className="space-y-3 rounded-lg border border-[var(--color-border)] p-4"
          id="agent-setup"
        >
          <p>
            Use a computer on your home network that stays on and runs Docker. It connects to
            PrintBench over HTTPS. No incoming ports or VPN required.
          </p>
          {command && invite ? (
            <>
              <p role="status">
                Waiting for the agent. Run this private command once within 30 minutes, then sign in
                below.
              </p>
              <textarea
                aria-label="Agent Docker command"
                className="w-full rounded-md bg-[var(--color-surface)] p-2 font-mono text-xs"
                rows={5}
                readOnly
                value={command}
                onFocus={(e) => e.target.select()}
              />
              <div className="flex gap-2">
                <Button
                  size="sm"
                  type="button"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(command)
                      setCopied(true)
                    } catch {
                      setError('Select the command above and copy it manually.')
                    }
                  }}
                >
                  {copied ? 'Copied' : 'Copy command'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => remove(invite.id)}
                >
                  Cancel pairing
                </Button>
              </div>
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy || disabled}
              onClick={create}
            >
              Add agent
            </Button>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-[var(--color-danger)]">
          {error}
        </p>
      )}
    </div>
  )
}

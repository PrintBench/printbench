'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { Check, ClipboardList, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { QuantityStepper } from '@/components/ui/quantity-stepper'
import { addRequest } from '../../queue/actions'
import { PersonInput } from '../../queue/person-input'

/**
 * Queues this model from its own page.
 *
 * The reverse of the queue's link picker, and the direction people actually
 * travel most: you are already looking at the thing when you decide it needs
 * printing, and going to another page to retype its name is how a queue stops
 * being used.
 */
export function QueueButton({
  modelId,
  modelName,
  openCount,
  people,
}: {
  modelId: string
  modelName: string
  /** Requests already open against this model. */
  openCount: number
  /** Names already used, to pick from. */
  people: string[]
}) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [requestedBy, setRequestedBy] = useState('')
  const [quantity, setQuantity] = useState(1)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function submit() {
    setError(null)
    startTransition(async () => {
      const result = await addRequest({
        modelId,
        title: modelName,
        quantity,
        requestedBy,
      })

      if (!result.ok) {
        setError(result.error)
        return
      }

      setOpen(false)
      setRequestedBy('')
      setQuantity(1)
      router.refresh()
    })
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label={
            openCount > 0
              ? `Print queue: ${openCount} open for this model`
              : 'Add this model to the print queue'
          }
        >
          <ClipboardList />
          <span className="hidden sm:inline">
            {/* The count is the useful part when there is one: it says someone
                is already waiting, which changes whether you add another. */}
            {openCount > 0 ? `Queued (${openCount})` : 'Queue'}
          </span>
        </Button>
      </PopoverTrigger>

      <PopoverContent className="w-72 p-3">
        <div className="space-y-3">
          <p className="text-sm font-medium">Add to the print queue</p>

          {openCount > 0 && (
            <p className="text-xs text-[var(--color-ink-muted)]">
              {openCount === 1 ? 'One request is' : `${openCount} requests are`} already open for
              this model.{' '}
              <Link href="/queue" className="text-[var(--color-accent)] hover:underline">
                See the queue
              </Link>
            </p>
          )}

          <div className="grid grid-cols-[1fr_7.5rem] gap-2">
            <Field label="Requested by" htmlFor="queue-model-requester">
              <PersonInput
                id="queue-model-requester"
                autoFocus
                people={people}
                value={requestedBy}
                onChange={setRequestedBy}
                onKeyDown={(event) => event.key === 'Enter' && submit()}
                placeholder="Optional"
              />
            </Field>

            <Field label="How many" htmlFor="queue-model-quantity">
              <QuantityStepper id="queue-model-quantity" value={quantity} onChange={setQuantity} />
            </Field>
          </div>

          {quantity > 1 && (
            <p className="text-xs text-[var(--color-ink-muted)]">Each gets its own request.</p>
          )}

          {error && <p className="text-xs text-[var(--color-danger)]">{error}</p>}

          <Button size="sm" disabled={pending} onClick={submit} className="w-full">
            {pending ? <Loader2 className="animate-spin" /> : <Check />}
            {quantity > 1 ? `Add ${quantity} to queue` : 'Add to queue'}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

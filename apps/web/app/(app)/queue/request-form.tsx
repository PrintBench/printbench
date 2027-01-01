'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Check, Loader2, Plus, X } from 'lucide-react'
import {
  MAX_NOTES,
  MAX_TITLE,
  type PrintRequestPriority,
  type ShopifyChange,
} from '@pb/core/requests'
import { materialLabel, type FilamentOnHand } from '@pb/core/filaments'
import type { ProjectChoice, QueuePrinter } from '@pb/core'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { QuantityStepper } from '@/components/ui/quantity-stepper'
import { Select } from '@/components/ui/select'
import { cn } from '@/lib/cn'
import { addRequest, editRequest, type RequestFields } from './actions'
import { dayOf, endOfDay } from './due-date'
import { MaterialInput } from './material-input'
import { ModelPicker, type PickedModel } from './model-picker'
import { PersonInput } from './person-input'

export interface FormOptions {
  /** Everyone who has asked for something before, most frequent first. */
  people: string[]
  /** Empty when none is set up, or when this person may not choose one. */
  printers: QueuePrinter[]
  /** What there is to print with, offered as the material. */
  filaments: FilamentOnHand[]
  /** Empty when there are none, or when this person may not edit them. */
  projects: ProjectChoice[]
}

/** A request as the form starts from it when editing. */
export interface EditableRequest {
  id: string
  reference: string
  title: string
  model: PickedModel | null
  notes: string | null
  requestedBy: string | null
  quantity: number
  priority: PrintRequestPriority
  material: string | null
  colorHex: string | null
  dueAt: string | null
  printer: { id: string | null; name: string } | null
  project: ProjectChoice | null
  /** The Shopify order it came from, and what has changed there since. */
  shopify: { orderName: string; wanted: number; change: ShopifyChange | null } | null
}

/**
 * Everything about one request, for adding and for editing.
 *
 * The first question is whether the thing exists yet, because the answer
 * changes what is worth asking next: a model in the library is picked, and
 * anything else has to be described well enough to find or design.
 */
export function RequestForm({
  request,
  options,
  initialProjectId = '',
  onClose,
}: {
  request?: EditableRequest
  options: FormOptions
  /** Where a new request starts out, when it is added from a project. */
  initialProjectId?: string
  onClose: () => void
}) {
  const router = useRouter()
  const prefix = request ? `request-${request.id}` : 'new-request'

  const [inLibrary, setInLibrary] = useState(request ? request.model !== null : true)
  const [model, setModel] = useState<PickedModel | null>(request?.model ?? null)
  const [title, setTitle] = useState(request?.title ?? '')
  const [notes, setNotes] = useState(request?.notes ?? '')
  const [quantity, setQuantity] = useState(request?.quantity ?? 1)
  const [requestedBy, setRequestedBy] = useState(request?.requestedBy ?? '')
  const [due, setDue] = useState(dayOf(request?.dueAt ?? null))
  const [priority, setPriority] = useState<PrintRequestPriority>(request?.priority ?? 'normal')
  const [material, setMaterial] = useState(request?.material ?? '')
  const [colorHex, setColorHex] = useState<string | null>(request?.colorHex ?? null)
  const [printerId, setPrinterId] = useState(request?.printer?.id ?? '')

  const startProjectId = request ? (request.project?.id ?? '') : ''
  const [projectId, setProjectId] = useState(request ? startProjectId : initialProjectId)

  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  // A new request for a model is called what the model is called.
  const finalTitle = (inLibrary && !request ? (model?.name ?? '') : title).trim()
  const ready = finalTitle.length > 0 && (!inLibrary || model !== null)

  function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!ready) return
    setError(null)
    setNotice(null)

    const fields: RequestFields = {
      title: finalTitle,
      modelId: inLibrary ? model!.id : null,
      notes,
      requestedBy,
      quantity,
      priority,
      material,
      colorHex,
      // Untouched means unchanged: a time set through the API survives an edit here.
      dueAt: request && due === dayOf(request.dueAt) ? request.dueAt : endOfDay(due),
      // Sent only if it moved, so saving does not disturb a printer that has since been removed.
      ...(printerId !== (request?.printer?.id ?? '') && { printerId: printerId || null }),
      ...(projectId !== startProjectId && { projectId: projectId || null }),
    }

    startTransition(async () => {
      if (request) {
        const result = await editRequest(request.id, fields)
        if (!result.ok) return setError(result.error)
        onClose()
      } else {
        const result = await addRequest(fields)
        if (!result.ok) return setError(result.error)
        const { references, linkedTo } = result
        const added =
          references.length === 1
            ? references[0]
            : `${references.length} requests, ${references[0]} to ${references.at(-1)},`
        setNotice(
          linkedTo
            ? `Added ${added} and linked ${references.length === 1 ? 'it' : 'them'} to ${linkedTo}.`
            : `Added ${added} to the queue.`,
        )
        // Who asked and when they need it are kept: one person often wants several things.
        setModel(null)
        setTitle('')
        setNotes('')
        setQuantity(1)
        setMaterial('')
        setColorHex(null)
      }
      router.refresh()
    })
  }

  return (
    <form onSubmit={submit} className="space-y-4 p-4">
      <div className="flex items-start justify-between gap-3">
        <h2 className="text-sm font-semibold">
          {request ? `Edit ${request.reference}` : 'New request'}
        </h2>
        <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={onClose}>
          <X />
        </Button>
      </div>

      <fieldset className="space-y-2">
        <legend className="mb-1.5 text-sm font-medium">What needs printing</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          <Choice
            name={`${prefix}-source`}
            checked={inLibrary}
            onChange={() => setInLibrary(true)}
            label="In the library"
            hint="Pick the model to print."
          />
          <Choice
            name={`${prefix}-source`}
            checked={!inLibrary}
            onChange={() => setInLibrary(false)}
            label="Not in the library yet"
            hint="Describe it, to be found or designed."
          />
        </div>
      </fieldset>

      {inLibrary && (
        <Field label="Model" htmlFor={`${prefix}-model`}>
          <ModelPicker
            id={`${prefix}-model`}
            value={model}
            initialQuery={request?.title}
            onChange={setModel}
          />
        </Field>
      )}

      {(!inLibrary || request) && (
        <Field label={inLibrary ? 'Title' : 'What is it?'} htmlFor={`${prefix}-title`}>
          <Input
            value={title}
            maxLength={MAX_TITLE}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Kitchen roll holder"
          />
        </Field>
      )}

      <Field label="Notes" htmlFor={`${prefix}-notes`}>
        <textarea
          rows={3}
          value={notes}
          maxLength={MAX_NOTES}
          onChange={(event) => setNotes(event.target.value)}
          placeholder={
            inLibrary
              ? 'Anything to know before printing it'
              : 'Size, what it has to fit, a link to something similar'
          }
          className="w-full rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-ink)] placeholder:text-[var(--color-ink-faint)] transition-colors focus:border-[var(--color-accent)]"
        />
      </Field>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {/*
         * A request is for one copy, so an existing one has no quantity to change.
         * The exceptions follow a Shopify order, or are older than that rule.
         */}
        {(!request || request.quantity > 1 || request.shopify) && (
          <Field
            label="Quantity"
            htmlFor={`${prefix}-quantity`}
            hint={!request && quantity > 1 ? 'Each gets its own request.' : undefined}
          >
            <QuantityStepper id={`${prefix}-quantity`} value={quantity} onChange={setQuantity} />
          </Field>
        )}

        <Field label="Requested by" htmlFor={`${prefix}-person`}>
          <PersonInput
            id={`${prefix}-person`}
            people={options.people}
            value={requestedBy}
            onChange={setRequestedBy}
          />
        </Field>

        <Field label="Needed by" htmlFor={`${prefix}-due`}>
          <Input type="date" value={due} onChange={(event) => setDue(event.target.value)} />
        </Field>

        <Field label="Priority" htmlFor={`${prefix}-priority`}>
          <PrioritySelect value={priority} onChange={setPriority} />
        </Field>

        <Field label="Material" htmlFor={`${prefix}-material`} className="sm:col-span-2">
          <MaterialInput
            id={`${prefix}-material`}
            filaments={options.filaments}
            value={material}
            onChange={setMaterial}
            onPick={(filament) => {
              setMaterial(materialLabel(filament))
              setColorHex(filament.colorHex)
            }}
          />
        </Field>

        <Field label="Colour" htmlFor={`${prefix}-colour`}>
          <ColourInput id={`${prefix}-colour`} value={colorHex} onChange={setColorHex} />
        </Field>

        {options.printers.length > 0 && (
          <Field label="Printer" htmlFor={`${prefix}-printer`}>
            <PrinterSelect
              printers={options.printers}
              current={request?.printer ?? null}
              value={printerId}
              onChange={(event) => setPrinterId(event.target.value)}
            />
          </Field>
        )}

        {options.projects.length > 0 && (
          <Field label="Project" htmlFor={`${prefix}-project`} className="sm:col-span-2">
            <Select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
              <option value="">None</option>
              {/* One that is done is no longer on offer, but this may still be in it. */}
              {request?.project &&
                !options.projects.some((project) => project.id === request.project!.id) && (
                  <option value={request.project.id}>{request.project.name}</option>
                )}
              {options.projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </div>

      {error && <p className="text-sm text-[var(--color-danger)]">{error}</p>}
      {notice && (
        <p role="status" className="text-sm text-[var(--color-success)]">
          {notice}
        </p>
      )}

      <div className="flex items-center gap-2">
        <Button type="submit" disabled={pending || !ready}>
          {pending ? <Loader2 className="animate-spin" /> : request ? <Check /> : <Plus />}
          {request ? 'Save changes' : quantity > 1 ? `Add ${quantity} to queue` : 'Add to queue'}
        </Button>
        <Button type="button" variant="ghost" onClick={onClose}>
          {request ? 'Cancel' : 'Done'}
        </Button>
      </div>
    </form>
  )
}

function Choice({
  name,
  checked,
  onChange,
  label,
  hint,
}: {
  name: string
  checked: boolean
  onChange: () => void
  label: string
  hint: string
}) {
  return (
    <label
      className={cn(
        'flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-control)] border px-3 py-2.5',
        checked
          ? 'border-[var(--color-accent)] bg-[var(--color-accent-soft)]'
          : 'border-[var(--color-border)] hover:bg-[var(--color-surface-2)]',
      )}
    >
      <input type="radio" name={name} checked={checked} onChange={onChange} className="mt-1" />
      <span>
        <span className="block text-sm font-medium">{label}</span>
        <span className="block text-xs text-[var(--color-ink-muted)]">{hint}</span>
      </span>
    </label>
  )
}

export function PrioritySelect({
  value,
  onChange,
  ...props
}: Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'onChange' | 'value'> & {
  value: PrintRequestPriority
  onChange: (value: PrintRequestPriority) => void
}) {
  return (
    <Select
      {...props}
      value={value}
      onChange={(event) => onChange(event.target.value as PrintRequestPriority)}
    >
      <option value="high">Urgent</option>
      <option value="normal">Normal</option>
      <option value="low">Whenever</option>
    </Select>
  )
}

export function PrinterSelect({
  printers,
  current,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & {
  printers: QueuePrinter[]
  /** What the request is assigned to now, which may no longer be on offer. */
  current: { id: string | null; name: string } | null
}) {
  const gone = current !== null && !printers.some((printer) => printer.id === current.id)
  return (
    <Select {...props}>
      <option value="">{gone && !current.id ? `${current.name} (removed)` : 'Not assigned'}</option>
      {gone && current.id && <option value={current.id}>{current.name}</option>}
      {printers.map((printer) => (
        <option key={printer.id} value={printer.id}>
          {printer.name}
        </option>
      ))}
    </Select>
  )
}

/** A colour input cannot be empty, and "any colour" is the usual answer. */
function ColourInput({
  id,
  value,
  onChange,
}: {
  id: string
  value: string | null
  onChange: (value: string | null) => void
}) {
  return (
    <div className="flex h-10 items-center gap-2">
      <input
        id={id}
        type="color"
        value={value ?? '#808080'}
        onChange={(event) => onChange(event.target.value)}
        className={cn(
          'h-10 w-14 cursor-pointer rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface)] p-1',
          !value && 'opacity-40',
        )}
      />
      {value ? (
        <Button type="button" variant="ghost" size="sm" onClick={() => onChange(null)}>
          Any colour
        </Button>
      ) : (
        <span className="text-sm text-[var(--color-ink-faint)]">Any colour</span>
      )}
    </div>
  )
}

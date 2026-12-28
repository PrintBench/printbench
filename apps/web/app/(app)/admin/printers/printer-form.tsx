'use client'

import { useState, useTransition } from 'react'
import { Loader2, Network } from 'lucide-react'
import type { PrintHostProtocol } from '@pb/core'
import {
  BAMBU_MANUFACTURER,
  MAX_PRINTER_NAME,
  MAX_PRINTERS_AT_ONCE,
  PRINTER_CATALOG,
  PRINTER_CATALOG_SOURCE,
  findCatalogPrinter,
  freeName,
  numberedNames,
  type PrinterTechnology,
} from '@pb/core/printers'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Field } from '@/components/ui/field'
import { QuantityStepper } from '@/components/ui/quantity-stepper'
import { addPrinters, mergePrinter, savePrinter, type PrinterFormInput } from './actions'
import type { PrinterView } from './printer-list'

export const PROTOCOLS: { value: PrintHostProtocol; label: string; short: string; hint: string }[] =
  [
    {
      value: 'octoprint',
      label: 'OctoPrint',
      short: 'OctoPrint',
      hint: 'The API key is under Settings → Application Keys.',
    },
    {
      value: 'moonraker',
      label: 'Moonraker (Klipper / Fluidd / Mainsail)',
      short: 'Moonraker',
      hint: 'Usually needs no key on a trusted LAN.',
    },
    {
      value: 'prusalink',
      label: 'PrusaLink (Prusa MK4, XL, Mini)',
      short: 'PrusaLink',
      hint: 'The key is on the printer under Settings → Network.',
    },
  ]

const TECHNOLOGIES: { value: PrinterTechnology; label: string }[] = [
  { value: 'FDM', label: 'Filament' },
  { value: 'SLA', label: 'Resin' },
  { value: 'SLS', label: 'Powder' },
]

const MANUFACTURERS = [...new Set(PRINTER_CATALOG.map((entry) => entry.manufacturer))]
/** The option that swaps a list for a text box. Not a name anybody could have typed. */
const OTHER = '\0other'

/** Short models such as "2.4" or "A1" say little on their own, except to a Bambu owner. */
function suggestedName(manufacturer: string, model: string): string {
  if (!model) return ''
  const clear = manufacturer === BAMBU_MANUFACTURER || (model.length > 3 && /[a-z]/i.test(model))
  return clear || !manufacturer ? model : `${manufacturer} ${model}`
}

export function PrinterForm({
  printer,
  printers,
  canConnect,
  onDone,
  onCancel,
}: {
  printer: PrinterView | null
  /** Every printer, to keep names apart. */
  printers: PrinterView[]
  /** Whether to offer an address at all. */
  canConnect: boolean
  onDone: () => void
  onCancel: () => void
}) {
  const listed = findCatalogPrinter(printer?.manufacturer, printer?.model)
  const knownMaker = MANUFACTURERS.find((name) => name === printer?.manufacturer)
  const [maker, setMaker] = useState(
    listed?.manufacturer ?? knownMaker ?? (printer?.manufacturer ? OTHER : ''),
  )
  const [model, setModel] = useState(listed?.model ?? (printer?.model ? OTHER : ''))
  const [typedMaker, setTypedMaker] = useState(printer?.manufacturer ?? '')
  const [typedModel, setTypedModel] = useState(printer?.model ?? '')
  /** Null until typed in, so the suggestion follows the model until then. */
  const [typedName, setTypedName] = useState<string | null>(printer?.name ?? null)
  const [quantity, setQuantity] = useState(1)

  const [connect, setConnect] = useState(Boolean(printer?.endpoint))
  const [protocol, setProtocol] = useState<PrintHostProtocol>(printer?.protocol ?? 'octoprint')
  const [endpoint, setEndpoint] = useState(printer?.endpoint ?? '')
  const [apiKey, setApiKey] = useState('')
  const [clearKey, setClearKey] = useState(false)

  const [sameAs, setSameAs] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  const manufacturer = maker === OTHER ? typedMaker.trim() : maker
  const chosenModel = model === OTHER || maker === OTHER ? typedModel.trim() : model
  const models = PRINTER_CATALOG.filter((entry) => entry.manufacturer === maker)
  const groups = TECHNOLOGIES.map((technology) => ({
    ...technology,
    models: models.filter((entry) => entry.technology === technology.value),
  })).filter((group) => group.models.length > 0)

  const taken = printers.filter((entry) => entry.id !== printer?.id).map((entry) => entry.name)
  const suggestion = suggestedName(manufacturer, chosenModel)
  const name =
    typedName ?? (suggestion && (quantity === 1 ? freeName(suggestion, taken) : suggestion))
  const several = quantity > 1
  const names = several && name.trim() ? numberedNames(name, quantity, taken) : []

  // Followed through Bambu Cloud, and not already known to be another printer on the list.
  const monitored =
    printer && !printer.monitored && manufacturer === BAMBU_MANUFACTURER
      ? printers.filter((entry) => entry.kind === 'bambu')
      : []

  function submit(event: React.FormEvent) {
    event.preventDefault()
    setError(null)

    /*
     * The stored key is never sent to the browser, so a blank field means "keep
     * what is there" rather than "remove it" — otherwise renaming a printer
     * would silently wipe its credential. Removing takes an explicit tick, or
     * taking the address away.
     */
    const address = connect && !several ? endpoint.trim() : ''
    const input: PrinterFormInput = {
      name,
      manufacturer: manufacturer || null,
      model: chosenModel || null,
      endpoint: address || null,
      protocol: address ? protocol : null,
      apiKey: clearKey || !connect || several ? '' : apiKey || (printer ? undefined : ''),
    }

    startTransition(async () => {
      const result = printer
        ? await savePrinter(printer.id, input)
        : await addPrinters(input, quantity)
      if (!result.ok) setError(result.error)
      else onDone()
    })
  }

  function merge() {
    const other = printers.find((entry) => entry.id === sameAs)
    if (!printer || !other) return
    if (
      !confirm(
        `Combine ${other.name} into ${printer.name}? Its queue requests and prints move across, and ${other.name} is taken off the list.`,
      )
    )
      return
    setError(null)
    startTransition(async () => {
      const result = await mergePrinter(printer.id, other.id)
      if (!result.ok) setError(result.error)
      else onDone()
    })
  }

  const selected = PROTOCOLS.find((option) => option.value === protocol)!

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-2">
          <Field label="Manufacturer" htmlFor="printer-maker">
            <Select
              value={maker}
              onChange={(event) => {
                setMaker(event.target.value)
                setModel('')
                setTypedModel('')
              }}
            >
              <option value="">Not recorded</option>
              {MANUFACTURERS.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
              <option value={OTHER}>Not in this list…</option>
            </Select>
          </Field>
          {maker === OTHER && (
            <Input
              aria-label="Manufacturer name"
              value={typedMaker}
              onChange={(event) => setTypedMaker(event.target.value)}
              maxLength={MAX_PRINTER_NAME}
              placeholder="Who makes it"
            />
          )}
        </div>

        <div className="space-y-2">
          {maker === OTHER ? (
            <Field label="Model" htmlFor="printer-model">
              <Input
                value={typedModel}
                onChange={(event) => setTypedModel(event.target.value)}
                maxLength={MAX_PRINTER_NAME}
              />
            </Field>
          ) : (
            <Field label="Model" htmlFor="printer-model">
              <Select
                value={model}
                disabled={!maker}
                onChange={(event) => setModel(event.target.value)}
              >
                <option value="">{maker ? 'Not recorded' : 'Choose a manufacturer first'}</option>
                {groups.map((group) => {
                  const options = group.models.map((entry) => (
                    <option key={entry.model} value={entry.model}>
                      {entry.model}
                    </option>
                  ))
                  return groups.length > 1 ? (
                    <optgroup key={group.value} label={group.label}>
                      {options}
                    </optgroup>
                  ) : (
                    options
                  )
                })}
                <option value={OTHER}>Not in this list…</option>
              </Select>
            </Field>
          )}
          {maker !== OTHER && model === OTHER && (
            <Input
              aria-label="Model name"
              value={typedModel}
              onChange={(event) => setTypedModel(event.target.value)}
              maxLength={MAX_PRINTER_NAME}
              placeholder="As the manufacturer calls it"
            />
          )}
        </div>

        <Field
          label="Name"
          htmlFor="printer-name"
          hint={
            names.length > 0
              ? `Adds ${names[0]} to ${names.at(-1)}. Rename any of them later.`
              : 'What you call it. The queue and print history use this name.'
          }
        >
          <Input
            value={name}
            onChange={(event) => setTypedName(event.target.value)}
            maxLength={MAX_PRINTER_NAME}
            placeholder="Workshop MK4"
          />
        </Field>

        {!printer && (
          <div className="space-y-1.5">
            <label htmlFor="printer-quantity" className="block text-sm font-medium">
              How many
            </label>
            <QuantityStepper
              id="printer-quantity"
              value={quantity}
              max={MAX_PRINTERS_AT_ONCE}
              onChange={setQuantity}
            />
          </div>
        )}
      </div>

      {canConnect && several && (
        <p className="text-xs text-[var(--color-ink-faint)]">
          To send files to one of these, edit it afterwards and add its address.
        </p>
      )}
      {canConnect && !several && (
        <div className="space-y-3 rounded-[var(--radius-control)] border border-[var(--color-border)] p-3">
          <label className="flex items-start gap-2.5 text-sm">
            <input
              type="checkbox"
              checked={connect}
              onChange={(event) => setConnect(event.target.checked)}
              className="mt-0.5 size-4 accent-[var(--color-accent)]"
            />
            <span>
              <span className="flex items-center gap-1.5 font-medium">
                <Network className="size-3.5" />
                Send files to it over the network
              </span>
              <span className="text-xs text-[var(--color-ink-muted)]">
                Optional. Needs OctoPrint, Moonraker or PrusaLink. Without it you can still queue
                work for this printer and log prints against it.
              </span>
            </span>
          </label>

          {connect && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Type" htmlFor="host-protocol" hint={selected.hint}>
                <Select
                  value={protocol}
                  onChange={(event) => setProtocol(event.target.value as PrintHostProtocol)}
                >
                  {PROTOCOLS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </Field>

              <Field
                label="Address"
                htmlFor="host-endpoint"
                hint="Include http://, for example http://octopi.local or http://192.168.1.42"
              >
                <Input
                  value={endpoint}
                  onChange={(event) => setEndpoint(event.target.value)}
                  placeholder="http://octopi.local"
                  autoComplete="off"
                  required
                />
              </Field>

              <Field
                label="API key"
                htmlFor="host-key"
                hint={
                  printer?.hasApiKey
                    ? 'Leave blank to keep the stored key.'
                    : 'Optional on a trusted LAN.'
                }
              >
                <Input
                  type="password"
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  disabled={clearKey}
                  autoComplete="new-password"
                  placeholder={printer?.hasApiKey ? '••••••••' : ''}
                />
              </Field>

              {printer?.hasApiKey && (
                <label className="flex items-center gap-2 self-center text-sm text-[var(--color-ink-muted)]">
                  <input
                    type="checkbox"
                    checked={clearKey}
                    onChange={(event) => setClearKey(event.target.checked)}
                  />
                  Remove the stored API key
                </label>
              )}
            </div>
          )}
        </div>
      )}

      {monitored.length > 0 && (
        <div className="flex flex-wrap items-end gap-2">
          <Field
            label="Same printer as"
            htmlFor="printer-same-as"
            hint="If Bambu Cloud added this machine to the list a second time, combine the two."
            className="min-w-52 flex-1"
          >
            <Select value={sameAs} onChange={(event) => setSameAs(event.target.value)}>
              <option value="">None of these</option>
              {monitored.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </Select>
          </Field>
          <Button
            type="button"
            variant="secondary"
            className="mb-5"
            disabled={!sameAs || pending}
            onClick={merge}
          >
            Combine
          </Button>
        </div>
      )}

      {error && (
        <p role="alert" className="text-sm text-[var(--color-danger)]">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={pending || !name.trim()}>
          {pending && <Loader2 className="animate-spin" />}
          {printer ? 'Save' : several ? `Add ${quantity} printers` : 'Add printer'}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
        <p className="ml-auto text-xs text-[var(--color-ink-faint)]">
          Models from the{' '}
          <a
            href={PRINTER_CATALOG_SOURCE.url}
            target="_blank"
            rel="noopener noreferrer"
            className="underline hover:text-[var(--color-ink)]"
          >
            {PRINTER_CATALOG_SOURCE.name}
          </a>{' '}
          (CC BY 4.0), adapted.
        </p>
      </div>
    </form>
  )
}

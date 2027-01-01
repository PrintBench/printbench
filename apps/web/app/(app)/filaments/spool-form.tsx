'use client'
import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import type { Filament, FilamentLookup, FilamentMatch, Spool } from '@pb/core'
import {
  prefillFromCatalog,
  remainingFromMeasurement,
  type CatalogPick,
  type FilamentInput,
  type SpoolInput,
} from '@pb/core/filaments'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Field } from '@/components/ui/field'
import { addSpool, lookupCode, saveFilament, saveSpool } from './actions'
import { CatalogPicker } from './catalog-picker'
import { formatWeight } from '@/components/filament/format'

const DEFAULT_MATERIALS = ['PLA', 'PLA+', 'PETG', 'ABS', 'ASA', 'TPU', 'PA', 'PC']

export function FilamentFields({
  initial,
  materials,
  catalogVariantUuid,
}: {
  initial?: FilamentInput
  /** Material suggestions, from the catalogue when it is loaded. */
  materials?: string[]
  /**
   * Rendered as a hidden field only when given. Forms that leave it out (editing
   * an existing filament) send no value, which keeps the stored link as it is.
   */
  catalogVariantUuid?: string
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {catalogVariantUuid !== undefined && (
        <input type="hidden" name="catalogVariantUuid" value={catalogVariantUuid} />
      )}
      <Field label="Product / display name" htmlFor="filament-name">
        <Input
          id="filament-name"
          name="name"
          required
          defaultValue={initial?.name}
          placeholder="PolyLite PETG"
        />
      </Field>
      <Field label="Material" htmlFor="filament-material">
        <Input
          id="filament-material"
          name="material"
          required
          defaultValue={initial?.material}
          list="filament-materials"
          placeholder="PETG"
        />
      </Field>
      <datalist id="filament-materials">
        {(materials?.length ? materials : DEFAULT_MATERIALS).map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
      <Field label="Brand" htmlFor="filament-brand">
        <Input
          id="filament-brand"
          name="brand"
          defaultValue={initial?.brand ?? ''}
          placeholder="Polymaker"
        />
      </Field>
      <Field label="Colour name" htmlFor="filament-colour-name">
        <Input
          id="filament-colour-name"
          name="colorName"
          defaultValue={initial?.colorName ?? ''}
          placeholder="Black"
        />
      </Field>
      <Field label="Colour swatch (optional hex)" htmlFor="filament-colour">
        <Input
          id="filament-colour"
          name="colorHex"
          pattern="#[0-9a-fA-F]{6}"
          defaultValue={initial?.colorHex ?? ''}
          placeholder="#222222"
        />
      </Field>
      <Field label="Diameter (mm)" htmlFor="filament-diameter">
        <Input
          id="filament-diameter"
          name="diameterMm"
          type="number"
          min="0.01"
          max="10"
          step="0.01"
          required
          defaultValue={initial?.diameterMm ?? 1.75}
        />
      </Field>
      <Field label="Recommended nozzle (°C)" htmlFor="filament-nozzle">
        <Input
          id="filament-nozzle"
          name="nozzleTempC"
          type="number"
          min="0"
          max="500"
          step="1"
          defaultValue={initial?.nozzleTempC ?? ''}
        />
      </Field>
      <Field label="Recommended bed (°C)" htmlFor="filament-bed">
        <Input
          id="filament-bed"
          name="bedTempC"
          type="number"
          min="0"
          max="500"
          step="1"
          defaultValue={initial?.bedTempC ?? ''}
        />
      </Field>
      <Field label="Filament notes" htmlFor="filament-notes">
        <Input id="filament-notes" name="filamentNotes" defaultValue={initial?.notes ?? ''} />
      </Field>
    </div>
  )
}
export function filamentInput(data: FormData): FilamentInput {
  return {
    name: String(data.get('name') ?? ''),
    material: String(data.get('material') ?? ''),
    brand: String(data.get('brand') ?? ''),
    colorName: String(data.get('colorName') ?? ''),
    colorHex: String(data.get('colorHex') ?? ''),
    diameterMm: Number(data.get('diameterMm')),
    nozzleTempC: nullable(data, 'nozzleTempC'),
    bedTempC: nullable(data, 'bedTempC'),
    notes: String(data.get('filamentNotes') ?? ''),
    catalogVariantUuid: data.has('catalogVariantUuid')
      ? String(data.get('catalogVariantUuid')) || null
      : undefined,
  }
}
function nullable(data: FormData, key: string) {
  const value = data.get(key)
  return value === null || value === '' ? null : Number(value)
}
function StartingWeights({
  editing,
  duplicate,
  nominal,
  emptyWeight,
}: {
  editing: boolean
  duplicate: boolean
  nominal: number
  emptyWeight?: number | null
}) {
  const [includesSpool, setIncludesSpool] = useState(false)
  const [direct, setDirect] = useState(duplicate ? '' : String(nominal))
  const [whole, setWhole] = useState('')
  const [empty, setEmpty] = useState(emptyWeight?.toString() ?? '')
  let measured: number | undefined
  let error: string | undefined
  if (includesSpool && whole !== '' && empty !== '') {
    try {
      measured = remainingFromMeasurement(Number(whole), Number(empty))
    } catch {
      error = 'Check the weights. The scale reading must be at least the empty spool weight.'
    }
  }
  return (
    <>
      {!editing && (
        <div className="space-y-2">
          <Field
            label={includesSpool ? 'Whole spool weight (g)' : 'Starting filament remaining (g)'}
            htmlFor="spool-remaining"
            error={error}
            hint={
              includesSpool
                ? measured == null
                  ? 'Enter the scale reading and the empty spool weight.'
                  : `${measured} g filament remaining`
                : duplicate
                  ? 'Enter the starting weight of this new roll.'
                  : 'For a partially used roll, enter what is left.'
            }
          >
            <Input
              id="spool-remaining"
              type="number"
              min={includesSpool && empty ? empty : '0'}
              max="99999999"
              step="0.01"
              required
              value={includesSpool ? whole : direct}
              onChange={(e) => (includesSpool ? setWhole : setDirect)(e.target.value)}
            />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={includesSpool}
              onChange={(e) => setIncludesSpool(e.target.checked)}
            />
            Weight includes the spool
          </label>
          <input
            type="hidden"
            name="remainingG"
            value={includesSpool ? (measured ?? '') : direct}
          />
        </div>
      )}
      <Field label="Empty spool weight (g)" htmlFor="spool-empty">
        <Input
          id="spool-empty"
          name="emptyWeightG"
          type="number"
          min="0"
          max="99999999"
          step="0.01"
          required={includesSpool}
          value={empty}
          onChange={(e) => setEmpty(e.target.value)}
        />
      </Field>
    </>
  )
}

/**
 * The barcode on a roll's box. A USB scanner types it and presses Enter, which
 * looks it up rather than saving a half-filled form.
 */
function BarcodeField({
  initial,
  lookup,
  onFound,
}: {
  initial: string
  /** Off when editing, where the barcode is a detail to correct and fills in nothing. */
  lookup: boolean
  onFound: (found: FilamentLookup) => void
}) {
  const [value, setValue] = useState(initial)
  const [found, setFound] = useState<FilamentLookup | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  function find() {
    if (!value.trim()) return
    setError(null)
    setFound(null)
    startTransition(async () => {
      try {
        const result = await lookupCode(value)
        setFound(result)
        onFound(result)
      } catch {
        setError('Could not look that barcode up. Try again, or fill in the details by hand.')
      }
    })
  }
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2">
        {/* Only the input inside: Field gives its id to whatever it wraps. */}
        <Field
          label="Barcode"
          htmlFor="spool-barcode"
          className="flex-1"
          hint={lookup ? 'Scan or type the number on the box to fill in the rest.' : undefined}
        >
          <Input
            id="spool-barcode"
            name="barcode"
            value={value}
            autoComplete="off"
            maxLength={200}
            // So that the answer is always for what the field says.
            readOnly={pending}
            onChange={(e) => {
              setValue(e.target.value)
              setFound(null)
            }}
            onKeyDown={(e) => {
              if (!lookup || e.key !== 'Enter') return
              e.preventDefault()
              find()
            }}
          />
        </Field>
        {lookup && (
          <Button
            type="button"
            variant="secondary"
            className="mt-6.5 h-10"
            disabled={pending || !value.trim()}
            onClick={find}
          >
            {pending ? 'Looking…' : 'Look up'}
          </Button>
        )}
      </div>
      <div role="status" className="text-sm text-[var(--color-ink-muted)]">
        {found?.kind === 'unknown' &&
          (found.barcode
            ? 'Not in the catalogue. Fill in the details once and this barcode will be remembered.'
            : 'That is not a barcode that can be saved. Try the one with a number under it.')}
        {found?.kind === 'unused_label' &&
          'That looks like a PrintBench label. Use the barcode on the box instead.'}
        {found?.kind === 'product' &&
          found.spool?.filament.archived &&
          found.matches.length === 0 && (
            <>
              Your last roll with this barcode was{' '}
              <Link
                href={`/filaments/${found.spool.id}`}
                className="text-[var(--color-accent)] hover:underline"
              >
                {found.spool.filament.name}
              </Link>
              , which is archived. Restore that filament to add a roll of it, or fill in the details
              below.
            </>
          )}
        {found?.kind === 'spool' && (
          <>
            That label is on{' '}
            <Link
              href={`/filaments/${found.spool.id}`}
              className="text-[var(--color-accent)] hover:underline"
            >
              {found.spool.label || found.spool.filament.name}
            </Link>
            . Use the barcode on the box to add another roll.
          </>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-[var(--color-danger)]">
          {error}
        </p>
      )}
    </div>
  )
}

export function SpoolForm({
  filaments,
  initial,
  duplicate = false,
  materials,
  initialPick = null,
  initialSizeUuid = null,
  initialFilamentId = '',
  code = null,
  onCancel,
}: {
  filaments: Filament[]
  initial?: Spool
  duplicate?: boolean
  materials?: string[]
  initialPick?: CatalogPick | null
  initialSizeUuid?: string | null
  /** A filament you already have, to add a spool of it. */
  initialFilamentId?: string
  /** The code on a printed label that is going on this roll. Left out, it is given a new one. */
  code?: string | null
  onCancel: () => void
}) {
  const router = useRouter()
  const [filamentId, setFilamentId] = useState(initial?.filamentId ?? initialFilamentId)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [pick, setPick] = useState<CatalogPick | null>(initialPick)
  const [sizeUuid, setSizeUuid] = useState<string | null>(
    initialPick?.sizes.some((s) => s.uuid === initialSizeUuid) ? initialSizeUuid : null,
  )
  /** The last roll with the scanned barcode, whose details suit the next one. */
  const [last, setLast] = useState<Spool | null>(null)
  const [matches, setMatches] = useState<FilamentMatch[]>([])
  const editing = initial && !duplicate
  function choose(match: FilamentMatch) {
    setLast(null)
    setPick(match.pick)
    setSizeUuid(match.sizeUuid)
    setFilamentId(match.filamentId ?? '')
  }
  function fillFrom(found: FilamentLookup) {
    if (found.kind !== 'product') {
      // What an earlier scan filled in is not this roll, and saving it would
      // teach this barcode the wrong filament. Choices made by hand are kept.
      if (!last && matches.length === 0) return
      setMatches([])
      setPick(null)
      setSizeUuid(null)
      setLast(null)
      setFilamentId('')
      return
    }
    const reusable = found.spool && !found.spool.filament.archived ? found.spool : null
    setMatches(found.matches)
    setPick(null)
    setSizeUuid(null)
    setLast(reusable)
    setFilamentId(reusable?.filamentId ?? '')
    if (!reusable && found.matches.length === 1) choose(found.matches[0]!)
  }
  const prefill = pick ? prefillFromCatalog(pick, sizeUuid) : null
  // Remounting the uncontrolled fields is what applies a new prefill to them.
  const prefillKey = `${pick?.variantUuid ?? 'manual'}:${sizeUuid ?? ''}:${last?.id ?? ''}`
  // Picking a colour you already own offers that filament rather than a duplicate.
  const owned = pick
    ? filaments.find((f) => !f.archived && f.catalogVariantUuid === pick.variantUuid)
    : undefined
  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const input: SpoolInput = {
      filamentId: filamentId || undefined,
      filament: filamentId ? undefined : filamentInput(data),
      label: String(data.get('label') ?? ''),
      nominalWeightG: Number(data.get('nominalWeightG')),
      remainingG: nullable(data, 'remainingG') ?? undefined,
      emptyWeightG: nullable(data, 'emptyWeightG'),
      purchaseCost: nullable(data, 'purchaseCost'),
      location: String(data.get('location') ?? ''),
      notes: String(data.get('notes') ?? ''),
      lowStockG: Number(data.get('lowStockG')),
      catalogSizeUuid: editing ? undefined : String(data.get('catalogSizeUuid') ?? '') || null,
      barcode: String(data.get('barcode') ?? ''),
      ...(code ? { code } : {}),
    }
    setError(null)
    startTransition(async () => {
      const result = editing ? await saveSpool(initial.id, input) : await addSpool(input)
      if (!result.ok) {
        setError(result.error)
        return
      }
      router.refresh()
      onCancel()
    })
  }
  return (
    <form
      onSubmit={submit}
      className="space-y-4 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-4"
    >
      <h2 className="font-semibold">
        {editing ? 'Edit spool' : duplicate ? 'Duplicate spool' : 'Add spool'}
      </h2>
      {code && (
        <p className="text-sm text-[var(--color-ink-muted)]">
          Label <span className="font-mono">{code}</span> will open this spool.
        </p>
      )}
      <BarcodeField
        initial={initial?.barcode ?? ''}
        lookup={!editing && !duplicate}
        onFound={fillFrom}
      />
      {last && filamentId === last.filamentId && (
        <p className="text-sm text-[var(--color-ink-muted)]">
          Same as your last roll of {last.filament.name}. Its weights, cost and location are filled
          in below.
        </p>
      )}
      {matches.length > 0 && owned && filamentId === owned.id && (
        <p className="text-sm text-[var(--color-ink-muted)]">
          You already have “{owned.name}”. This roll will be added to it.
        </p>
      )}
      {matches.length > 1 && (
        <div className="space-y-2">
          <p className="text-sm text-[var(--color-ink-muted)]">
            {last
              ? 'This barcode is also used for other rolls. Choose another if this is not the one.'
              : 'This barcode is used for more than one roll. Choose yours.'}
          </p>
          <ul aria-label="Rolls with this barcode" className="flex flex-wrap gap-2">
            {matches.map((match) => {
              const size = match.pick.sizes.find((s) => s.uuid === match.sizeUuid)
              return (
                <li key={match.sizeUuid}>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    aria-pressed={!last && sizeUuid === match.sizeUuid}
                    onClick={() => choose(match)}
                  >
                    {[
                      `${match.pick.brandName} ${match.pick.filamentName}`,
                      match.pick.variantName,
                      formatWeight(size?.filamentWeightG ?? null),
                      size?.spoolRefill && 'refill',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Button>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      {!editing && !filamentId && (
        <CatalogPicker
          pick={pick}
          sizeUuid={sizeUuid}
          onPick={(p) => {
            setPick(p)
            setSizeUuid(p.sizes.length === 1 ? p.sizes[0]!.uuid : null)
          }}
          onSize={setSizeUuid}
          onClear={() => {
            setPick(null)
            setSizeUuid(null)
          }}
        />
      )}
      {!editing && owned && filamentId !== owned.id && (
        <p className="flex flex-wrap items-center gap-2 text-sm text-[var(--color-ink-muted)]">
          You already have “{owned.name}”.
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={() => setFilamentId(owned.id)}
          >
            Add another spool of it
          </Button>
        </p>
      )}
      {!editing && (
        <Field label="Filament" htmlFor="spool-filament">
          <Select
            id="spool-filament"
            value={filamentId}
            onChange={(e) => setFilamentId(e.target.value)}
          >
            <option value="">Create new filament…</option>
            {filaments
              .filter((f) => !f.archived)
              .map((f) => (
                <option key={f.id} value={f.id}>
                  {[f.brand, f.name, f.colorName].filter(Boolean).join(' · ')}
                </option>
              ))}
          </Select>
        </Field>
      )}
      {!filamentId && (
        <FilamentFields
          key={`filament:${prefillKey}`}
          initial={prefill?.filament}
          materials={materials}
          catalogVariantUuid={pick?.variantUuid ?? ''}
        />
      )}
      {!editing && (
        <input
          type="hidden"
          name="catalogSizeUuid"
          value={prefill?.spool.catalogSizeUuid ?? last?.catalogSizeUuid ?? ''}
        />
      )}
      <div key={`spool:${prefillKey}`} className="grid gap-3 sm:grid-cols-2">
        <Field label="Spool label" htmlFor="spool-label">
          <Input
            id="spool-label"
            name="label"
            defaultValue={duplicate ? '' : (initial?.label ?? '')}
            placeholder="Roll 2"
          />
        </Field>
        <Field label="Nominal filament weight (g)" htmlFor="spool-nominal">
          <Input
            id="spool-nominal"
            name="nominalWeightG"
            type="number"
            min="0.01"
            step="0.01"
            required
            defaultValue={
              initial?.nominalWeightG ??
              prefill?.spool.nominalWeightG ??
              last?.nominalWeightG ??
              1000
            }
          />
        </Field>
        <StartingWeights
          editing={!!editing}
          duplicate={duplicate}
          nominal={prefill?.spool.nominalWeightG ?? last?.nominalWeightG ?? 1000}
          emptyWeight={initial?.emptyWeightG ?? prefill?.spool.emptyWeightG ?? last?.emptyWeightG}
        />
        <Field label="Purchase cost" htmlFor="spool-cost">
          <Input
            id="spool-cost"
            name="purchaseCost"
            type="number"
            min="0"
            step="0.01"
            defaultValue={initial?.purchaseCost ?? last?.purchaseCost ?? ''}
          />
        </Field>
        <Field label="Storage location" htmlFor="spool-location">
          <Input
            id="spool-location"
            name="location"
            defaultValue={initial?.location ?? last?.location ?? ''}
            placeholder="Dry box 1"
          />
        </Field>
        <Field label="Low stock threshold (g)" htmlFor="spool-low">
          <Input
            id="spool-low"
            name="lowStockG"
            type="number"
            min="0"
            step="0.01"
            required
            defaultValue={initial?.lowStockG ?? last?.lowStockG ?? 100}
          />
        </Field>
        <Field label="Spool notes" htmlFor="spool-notes">
          <Input id="spool-notes" name="notes" defaultValue={initial?.notes ?? ''} />
        </Field>
      </div>
      {error && (
        <p role="alert" className="text-sm text-[var(--color-danger)]">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button disabled={pending}>{pending ? 'Saving…' : 'Save spool'}</Button>
        <Button type="button" variant="secondary" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
export function EditFilamentForm({
  filament,
  onCancel,
}: {
  filament: Filament
  onCancel: () => void
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  return (
    <form
      className="space-y-4 rounded-[var(--radius-card)] border border-[var(--color-border)] p-4"
      onSubmit={(e) => {
        e.preventDefault()
        const data = new FormData(e.currentTarget)
        startTransition(async () => {
          const result = await saveFilament(filament.id, filamentInput(data))
          if (!result.ok) {
            setError(result.error)
            return
          }
          router.refresh()
          onCancel()
        })
      }}
    >
      <h2 className="font-semibold">Edit filament details</h2>
      <p className="text-sm text-[var(--color-ink-muted)]">
        These details apply to every spool of this filament. Historical print details stay as
        recorded.
      </p>
      <FilamentFields initial={filament} />
      {error && <p role="alert">{error}</p>}
      <div className="flex gap-2">
        <Button disabled={pending}>Save filament</Button>
        <Button variant="secondary" type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

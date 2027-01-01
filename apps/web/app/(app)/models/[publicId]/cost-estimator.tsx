'use client'

import { useRef, useState } from 'react'
import { Plus, X } from 'lucide-react'
import type { GcodeMetadata, Spool } from '@pb/core'
import { estimatePrintCost, spoolPricePerKg } from '@pb/core/print-cost'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { readSlicerSettings } from './print-actions'

export interface ElectricityDefaults {
  /** Zero when no price has been set. */
  pricePerKwh: number
  powerWatts: number
}

interface FilamentRow {
  spoolId: string
  grams: string
  /** Typed in. Only used when the spool does not say what it cost. */
  pricePerKg: string
}

/**
 * What a print will cost, before it is started.
 *
 * A calculator: nothing here is saved, so every figure can be tried and
 * changed. A sliced file supplies the weight and time; without one, both can be
 * copied across from the slicer.
 */
export function CostEstimator({
  publicId,
  files,
  spools,
  electricity,
  onClose,
}: {
  publicId: string
  /** Only the sliced files whose settings can be read. */
  files: { id: string; filename: string }[]
  spools: Spool[]
  electricity: ElectricityDefaults
  onClose: () => void
}) {
  const [rows, setRows] = useState<FilamentRow[]>([{ spoolId: '', grams: '', pricePerKg: '' }])
  const [hours, setHours] = useState('')
  const [minutes, setMinutes] = useState('')
  const [power, setPower] = useState(String(electricity.powerWatts))
  const [pricePerKwh, setPricePerKwh] = useState(
    electricity.pricePerKwh > 0 ? String(electricity.pricePerKwh) : '',
  )

  const [fileId, setFileId] = useState('')
  const [reading, setReading] = useState(false)
  const [fileNote, setFileNote] = useState<string | null>(null)
  const fileRequest = useRef(0)

  const spoolPrice = (row: FilamentRow) => {
    const spool = spools.find((entry) => entry.id === row.spoolId)
    return spool ? spoolPricePerKg(spool) : null
  }

  const estimate = estimatePrintCost({
    filaments: rows.map((row) => ({
      grams: amount(row.grams),
      pricePerKg: spoolPrice(row) ?? amount(row.pricePerKg),
    })),
    durationMin:
      hours === '' && minutes === '' ? null : (amount(hours) ?? 0) * 60 + (amount(minutes) ?? 0),
    powerWatts: amount(power),
    electricityPricePerKwh: amount(pricePerKwh),
  })

  function change(index: number, patch: Partial<FilamentRow>) {
    setRows(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)))
  }

  function applyFile(settings: GcodeMetadata) {
    const { filamentUsedG: grams, filamentCost, durationMin, multiMaterial } = settings
    // The file gives one weight for everything, so it goes in one row.
    setRows(([first]) => [
      {
        spoolId: first!.spoolId,
        grams: grams?.toString() ?? '',
        // The slicer's own price, for anyone who keeps prices there and not on spools.
        pricePerKg:
          grams && filamentCost && !multiMaterial
            ? String(Number(((filamentCost / grams) * 1000).toFixed(2)))
            : first!.pricePerKg,
      },
    ])
    setHours(durationMin == null ? '' : String(Math.floor(durationMin / 60)))
    setMinutes(durationMin == null ? '' : String(durationMin % 60))

    const missing = [grams == null && 'weight', durationMin == null && 'time'].filter(Boolean)
    setFileNote(
      missing.length > 0
        ? `That file does not give a ${missing.join(' or ')}. Enter it below.`
        : multiMaterial
          ? 'That file lists more than one filament. Check the weight, and add a row for each one the print uses.'
          : null,
    )
  }

  function chooseFile(id: string) {
    setFileId(id)
    setFileNote(null)
    // Only the last file chosen may fill the form in, however slowly it is read.
    const request = ++fileRequest.current
    setReading(id !== '')
    if (!id) return

    void readSlicerSettings(publicId, id)
      .then((result) => {
        if (request !== fileRequest.current) return
        if (result.ok) applyFile(result.settings)
        else {
          // Nothing was read, so the last file's figures must not stand in for this one's.
          applyFile({})
          setFileNote(`${result.error} Enter the weight and time below.`)
        }
      })
      .catch(() => {
        if (request === fileRequest.current) setFileNote('Could not read that file. Try again.')
      })
      .finally(() => {
        if (request === fileRequest.current) setReading(false)
      })
  }

  return (
    <section aria-labelledby="cost-estimate-heading" className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 id="cost-estimate-heading" className="text-sm font-medium">
            Cost estimate
          </h3>
          <p className="text-xs text-[var(--color-ink-muted)]">
            Filament and electricity for one print. Nothing here is saved.
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClose}
          aria-label="Close the cost estimate"
        >
          <X />
        </Button>
      </div>

      {files.length > 0 && (
        <Field
          label="Sliced file"
          htmlFor="cost-file"
          hint={reading ? 'Reading the file…' : 'Fills in the weight and print time'}
        >
          <Select value={fileId} onChange={(event) => chooseFile(event.target.value)}>
            <option value="">Enter the figures by hand</option>
            {files.map((file) => (
              <option key={file.id} value={file.id}>
                {file.filename}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {fileNote && (
        <p role="status" className="text-sm text-[var(--color-warning)]">
          {fileNote}
        </p>
      )}

      <div className="space-y-3">
        {rows.map((row, index) => {
          const price = spoolPrice(row)
          const number = rows.length > 1 ? ` ${index + 1}` : ''
          return (
            <div key={index} className="grid items-start gap-3 sm:grid-cols-[1fr_7rem_8rem_auto]">
              <Field label={`Filament${number}`} htmlFor={`cost-spool-${index}`}>
                <Select
                  value={row.spoolId}
                  onChange={(event) => change(index, { spoolId: event.target.value })}
                >
                  <option value="">Not one of my spools</option>
                  {spools.map((spool) => (
                    <option key={spool.id} value={spool.id}>
                      {[
                        spool.label,
                        spool.filament.brand,
                        spool.filament.name,
                        spool.filament.colorName,
                      ]
                        .filter(Boolean)
                        .join(' · ')}{' '}
                      ({spool.remainingG} g)
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={`Weight${number} (g)`} htmlFor={`cost-grams-${index}`}>
                <Input
                  type="number"
                  min="0"
                  step="any"
                  value={row.grams}
                  onChange={(event) => change(index, { grams: event.target.value })}
                />
              </Field>
              <Field
                label={`Price${number} per kg`}
                htmlFor={`cost-price-${index}`}
                hint={
                  price !== null
                    ? 'From the spool'
                    : row.spoolId
                      ? 'This spool has no cost'
                      : undefined
                }
              >
                <Input
                  type="number"
                  min="0"
                  step="any"
                  readOnly={price !== null}
                  value={price !== null ? price.toFixed(2) : row.pricePerKg}
                  onChange={(event) => change(index, { pricePerKg: event.target.value })}
                />
              </Field>
              {rows.length > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  className="sm:mt-6.5"
                  aria-label={`Remove filament ${index + 1}`}
                  onClick={() => setRows(rows.filter((_, at) => at !== index))}
                >
                  <X />
                </Button>
              )}
            </div>
          )
        })}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setRows([...rows, { spoolId: '', grams: '', pricePerKg: '' }])}
        >
          <Plus />
          Add filament
        </Button>
      </div>

      <div className="grid grid-cols-2 items-start gap-3 sm:grid-cols-4">
        <Field label="Print time (hours)" htmlFor="cost-hours">
          <Input
            type="number"
            min="0"
            value={hours}
            onChange={(event) => setHours(event.target.value)}
          />
        </Field>
        <Field label="and minutes" htmlFor="cost-minutes">
          <Input
            type="number"
            min="0"
            value={minutes}
            onChange={(event) => setMinutes(event.target.value)}
          />
        </Field>
        <Field label="Printer power (W)" htmlFor="cost-power" hint="Average over the print">
          <Input
            type="number"
            min="0"
            value={power}
            onChange={(event) => setPower(event.target.value)}
          />
        </Field>
        <Field
          label="Price per kWh"
          htmlFor="cost-kwh"
          hint={
            electricity.pricePerKwh > 0 ? undefined : 'An admin can set this in System settings'
          }
        >
          <Input
            type="number"
            min="0"
            step="any"
            value={pricePerKwh}
            onChange={(event) => setPricePerKwh(event.target.value)}
          />
        </Field>
      </div>

      <dl
        aria-live="polite"
        className="space-y-1.5 border-t border-[var(--color-border)] pt-3 text-sm"
      >
        <CostLine
          label="Filament"
          cost={estimate.filamentCost}
          missing="Needs a weight and price for each filament"
        />
        <CostLine
          label={
            estimate.electricityKwh === null
              ? 'Electricity'
              : `Electricity (${estimate.electricityKwh.toFixed(2)} kWh)`
          }
          cost={estimate.electricityCost}
          missing="Needs a print time, printer power and price per kWh"
        />
        <CostLine
          label="Estimated total"
          cost={estimate.total}
          missing="Needs both costs"
          className="font-semibold"
        />
      </dl>
    </section>
  )
}

function CostLine({
  label,
  cost,
  missing,
  className = '',
}: {
  label: string
  cost: number | null
  missing: string
  className?: string
}) {
  return (
    <div className={`flex items-baseline justify-between gap-3 ${className}`}>
      <dt>{label}</dt>
      <dd
        className={
          cost === null
            ? 'text-right text-xs font-normal text-[var(--color-ink-muted)]'
            : 'tabular-nums'
        }
      >
        {cost === null ? missing : cost.toFixed(2)}
      </dd>
    </div>
  )
}

function amount(value: string): number | null {
  return value.trim() === '' ? null : Number(value)
}

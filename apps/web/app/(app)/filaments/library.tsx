'use client'
import Link from 'next/link'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import type { Filament, Spool } from '@pb/core'
import type { CatalogPick } from '@pb/core/filaments'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { setFilamentArchived } from './actions'
import { EditFilamentForm, SpoolForm } from './spool-form'

type OpenForm = { mode: 'add'; filamentId?: string } | { mode: 'edit'; filament: Filament }
/** The form opens above the list, out of sight of the card that asked for it. */
function revealForm(element: HTMLDivElement | null) {
  element?.focus({ preventScroll: true })
  element?.scrollIntoView({ block: 'start' })
}
export function StockIndicator({ spool }: { spool: Spool }) {
  const percent = Math.max(0, Math.min(100, (spool.remainingG / spool.nominalWeightG) * 100))
  const label =
    spool.remainingG === 0
      ? 'Empty'
      : spool.remainingG <= spool.lowStockG
        ? 'Low stock'
        : 'In stock'
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="font-medium">{spool.remainingG.toLocaleString()} g remaining</span>
        <span
          className={
            spool.remainingG <= spool.lowStockG
              ? 'text-[var(--color-warning)]'
              : 'text-[var(--color-ink-muted)]'
          }
        >
          {spool.archived ? 'Archived · ' : ''}
          {label}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label="Filament remaining"
        aria-valuemin={0}
        aria-valuemax={spool.nominalWeightG}
        aria-valuenow={Math.max(0, Math.min(spool.remainingG, spool.nominalWeightG))}
        aria-valuetext={`${spool.remainingG} grams remaining`}
        className="h-2 overflow-hidden rounded-full bg-[var(--color-surface-2)]"
      >
        <div
          className="h-full rounded-full bg-[var(--color-accent)]"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  )
}
export function FilamentLibrary({
  spools,
  filaments,
  canManage,
  materials: catalogMaterials = [],
  initialPick = null,
  initialSizeUuid = null,
  initialStock = 'active',
  initialCode = null,
}: {
  spools: Spool[]
  filaments: Filament[]
  canManage: boolean
  materials?: string[]
  /** A catalogue colour to start a new spool from ("Add spool" in the catalogue). */
  initialPick?: CatalogPick | null
  initialSizeUuid?: string | null
  initialStock?: 'active' | 'empty'
  /** A printed label to put on a new spool. */
  initialCode?: string | null
}) {
  const router = useRouter()
  const [form, setForm] = useState<OpenForm | null>(
    initialPick || initialCode ? { mode: 'add' } : null,
  )
  function closeForm() {
    setForm(null)
    // Drop `?add=` or `?label=` so a reload does not reopen the form.
    if (initialPick || initialCode) router.replace('/filaments')
  }
  const [query, setQuery] = useState('')
  const [material, setMaterial] = useState('')
  const [location, setLocation] = useState('')
  const [state, setState] = useState<string>(initialStock)
  // A filament can exist before its first spool (Pocket and the API save them
  // separately) and outlive its last one. Listing only spools hid those here
  // while Pocket showed them. An archived filament that has spools is already
  // listed through them.
  const active = new Set(spools.filter((s) => !s.archived).map((s) => s.filamentId))
  const owned = new Set(spools.map((s) => s.filamentId))
  const spoolless = filaments.filter((f) => !(f.archived ? owned : active).has(f.id))
  const materials = [
    ...new Set([...spools.map((s) => s.filament), ...spoolless].map((f) => f.material)),
  ].sort()
  const locations = [...new Set(spools.map((s) => s.location).filter(Boolean))].sort()
  const matches = spools.filter((s) => {
    const haystack = [
      s.filament.brand,
      s.filament.name,
      s.filament.material,
      s.filament.colorName,
      s.label,
      s.code,
      s.barcode,
    ]
      .join(' ')
      .toLowerCase()
    return (
      haystack.includes(query.toLowerCase()) &&
      (!material || s.filament.material === material) &&
      (!location || s.location === location) &&
      (state === 'archived' ? s.archived : !s.archived) &&
      (state !== 'low' || s.remainingG <= s.lowStockG) &&
      (state !== 'empty' || s.remainingG === 0)
    )
  })
  // No spool means no location and no weight, so those filters leave these out.
  const spoollessMatches = spoolless.filter(
    (f) =>
      [f.brand, f.name, f.material, f.colorName]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase()) &&
      (!material || f.material === material) &&
      !location &&
      (state === 'active' ? !f.archived : state === 'archived' && f.archived),
  )
  const spoollessCount = spoolless.filter((f) => !f.archived).length
  const hasAny = spools.length > 0 || spoolless.length > 0
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-[var(--color-ink-muted)]">
          {spools.filter((s) => !s.archived).length} active spools
          {spoollessCount > 0 &&
            ` · ${spoollessCount} ${spoollessCount === 1 ? 'filament' : 'filaments'} without a spool`}
        </p>
        {canManage && (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" asChild>
              <Link href="/filaments/labels">Print labels</Link>
            </Button>
            <Button onClick={() => (form ? closeForm() : setForm({ mode: 'add' }))}>
              {form ? 'Close form' : 'Add spool'}
            </Button>
          </div>
        )}
      </div>
      {form?.mode === 'add' && !form.filamentId && (
        <SpoolForm
          filaments={filaments}
          materials={catalogMaterials}
          initialPick={initialPick}
          initialSizeUuid={initialSizeUuid}
          code={initialCode}
          onCancel={closeForm}
        />
      )}
      {form?.mode === 'add' && form.filamentId && (
        <div
          key={form.filamentId}
          ref={revealForm}
          tabIndex={-1}
          className="scroll-mt-20 outline-none"
        >
          <SpoolForm
            filaments={filaments}
            materials={catalogMaterials}
            initialFilamentId={form.filamentId}
            onCancel={closeForm}
          />
        </div>
      )}
      {form?.mode === 'edit' && (
        <div
          key={form.filament.id}
          ref={revealForm}
          tabIndex={-1}
          className="scroll-mt-20 outline-none"
        >
          <EditFilamentForm filament={form.filament} onCancel={closeForm} />
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Input
          aria-label="Search filaments"
          placeholder="Search brand, material, colour…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Select
          aria-label="Filter material"
          value={material}
          onChange={(e) => setMaterial(e.target.value)}
        >
          <option value="">All materials</option>
          {materials.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </Select>
        <Select
          aria-label="Filter location"
          value={location}
          onChange={(e) => setLocation(e.target.value)}
        >
          <option value="">All locations</option>
          {locations.map((l) => (
            <option key={l} value={l!}>
              {l}
            </option>
          ))}
        </Select>
        <Select aria-label="Filter stock" value={state} onChange={(e) => setState(e.target.value)}>
          <option value="active">Active</option>
          <option value="low">Low stock</option>
          <option value="empty">Empty</option>
          <option value="archived">Archived</option>
        </Select>
      </div>
      {matches.length + spoollessMatches.length === 0 ? (
        <div className="rounded-[var(--radius-card)] border border-dashed border-[var(--color-border)] p-10 text-center">
          <h2 className="font-semibold">
            {hasAny ? 'No matching filaments' : 'Start your filament library'}
          </h2>
          <p className="mt-2 text-sm text-[var(--color-ink-muted)]">
            {hasAny
              ? 'Try a different search or filter.'
              : 'Add a roll to track its remaining weight and use it in your print logs.'}
          </p>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {matches.map((s) => (
            <Link
              key={s.id}
              href={`/filaments/${s.id}`}
              className="space-y-4 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-4 transition-colors hover:border-[var(--color-accent)]"
            >
              <div className="flex items-start gap-3">
                <span
                  aria-hidden
                  className="mt-1 size-9 shrink-0 rounded-full border border-[var(--color-border)]"
                  style={{ background: s.filament.colorHex ?? 'var(--color-surface-2)' }}
                />
                <div className="min-w-0">
                  <h2 className="break-words font-semibold">{s.label || s.filament.name}</h2>
                  <p className="text-sm text-[var(--color-ink-muted)]">
                    {[s.filament.brand, s.filament.name, s.filament.material, s.filament.colorName]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
              </div>
              <StockIndicator spool={s} />
              <p className="text-xs text-[var(--color-ink-muted)]">
                {s.location || 'No location set'} · {s.filament.diameterMm} mm · {s.nominalWeightG}{' '}
                g roll
              </p>
            </Link>
          ))}
          {spoollessMatches.map((f) => (
            <SpoollessFilament
              key={f.id}
              filament={f}
              status={owned.has(f.id) ? 'No active spools' : 'No spools yet'}
              canManage={canManage}
              onAddSpool={() => setForm({ mode: 'add', filamentId: f.id })}
              onEdit={() => setForm({ mode: 'edit', filament: f })}
            />
          ))}
        </div>
      )}
    </div>
  )
}
/** There is no spool page to open for these, so what can be done with one is on its card. */
function SpoollessFilament({
  filament,
  status,
  canManage,
  onAddSpool,
  onEdit,
}: {
  filament: Filament
  status: string
  canManage: boolean
  onAddSpool: () => void
  onEdit: () => void
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  function archive() {
    setError(null)
    startTransition(async () => {
      const result = await setFilamentArchived(filament.id, !filament.archived)
      if (!result.ok) setError(result.error)
      else router.refresh()
    })
  }
  return (
    <article
      aria-label={filament.name}
      className="space-y-4 rounded-[var(--radius-card)] border border-dashed border-[var(--color-border)] bg-[var(--color-surface)] p-4"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className="mt-1 size-9 shrink-0 rounded-full border border-[var(--color-border)]"
          style={{ background: filament.colorHex ?? 'var(--color-surface-2)' }}
        />
        <div className="min-w-0">
          <h2 className="break-words font-semibold">{filament.name}</h2>
          <p className="text-sm text-[var(--color-ink-muted)]">
            {[filament.brand, filament.material, filament.colorName].filter(Boolean).join(' · ')}
          </p>
        </div>
      </div>
      <p className="text-sm font-medium">
        {filament.archived ? 'Archived · ' : ''}
        {status}
      </p>
      {canManage && (
        <div className="flex flex-wrap gap-2">
          {!filament.archived && (
            <>
              <Button size="sm" onClick={onAddSpool}>
                Add spool
              </Button>
              <Button size="sm" variant="secondary" onClick={onEdit}>
                Edit
              </Button>
            </>
          )}
          <Button size="sm" variant="ghost" disabled={pending} onClick={archive}>
            {filament.archived ? 'Restore' : 'Archive'}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-[var(--color-danger)]">
          {error}
        </p>
      )}
    </article>
  )
}

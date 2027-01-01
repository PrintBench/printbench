'use client'
import { useEffect, useState, useSyncExternalStore, useTransition } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { Printer } from 'lucide-react'
import {
  customLabelPaper,
  LABEL_MAX,
  LABEL_MIN,
  LABEL_PAPERS,
  layOutLabels,
} from '@pb/core/spool-labels'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { codesForBlanks, codesForSpools } from '../actions'
import { LabelSheets, type PrintedLabel } from './label-sheet'

interface SpoolChoice {
  id: string
  code: string | null
  name: string
  title: string
  details: string
}

const PAPER_KEY = 'pb-label-paper'
interface PaperChoice {
  id: string
  width: string
  height: string
}
const noSubscription = () => () => {}
function readSavedPaper(): string | null {
  try {
    return localStorage.getItem(PAPER_KEY)
  } catch {
    return null
  }
}
/** Storage may hold nothing, or a paper that has since gone. The first one will do. */
function parsePaper(saved: string | null): PaperChoice {
  const usual = { id: LABEL_PAPERS[0]!.id, width: '50', height: '30' }
  try {
    const { id, width, height } = JSON.parse(saved ?? '{}')
    if (id !== 'custom' && !LABEL_PAPERS.some((p) => p.id === id)) return usual
    return { id, width: String(width), height: String(height) }
  } catch {
    return usual
  }
}

/** CSS pixels in a millimetre. */
const MM = 96 / 25.4
const PREVIEW_WIDTH = 420

export function LabelPrinter({
  spools,
  initialChosen,
  origin,
  localOnly,
}: {
  spools: SpoolChoice[]
  initialChosen: string[]
  origin: string
  localOnly: boolean
}) {
  const [blank, setBlank] = useState(spools.length === 0)
  const [chosen, setChosen] = useState(() => new Set(initialChosen))
  const [query, setQuery] = useState('')
  const [count, setCount] = useState('21')
  // The paper in the printer is the same one next time, until another is chosen.
  const saved = parsePaper(useSyncExternalStore(noSubscription, readSavedPaper, () => null))
  const [change, setChange] = useState<Partial<PaperChoice>>({})
  const { id: paperId, width, height } = { ...saved, ...change }
  const [start, setStart] = useState('1')
  const [cutLines, setCutLines] = useState(false)
  const [codes, setCodes] = useState<Record<string, string>>({})
  const [printing, setPrinting] = useState<PrintedLabel[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  useEffect(() => {
    const done = () => setPrinting(null)
    window.addEventListener('afterprint', done)
    return () => window.removeEventListener('afterprint', done)
  }, [])

  const paper =
    paperId === 'custom'
      ? customLabelPaper(Number(width), Number(height))
      : LABEL_PAPERS.find((p) => p.id === paperId)!
  const perPage = paper ? paper.columns * paper.rows : 1
  const first = Math.min(Math.max(Math.trunc(Number(start)) || 1, 1), perPage)
  const sheet = perPage > 1
  const blanks = Math.min(Math.max(Math.trunc(Number(count)) || 0, 0), 500)
  const picked = spools.filter((spool) => chosen.has(spool.id))
  const shown = spools.filter((s) => s.name.toLowerCase().includes(query.trim().toLowerCase()))
  const labels: PrintedLabel[] = blank
    ? Array.from({ length: blanks }, (_, i) => ({ key: String(i), code: null }))
    : picked.map((s) => ({ ...s, key: s.id, code: codes[s.id] ?? s.code }))
  const pages = paper ? layOutLabels(labels, paper, first).length : 0
  const preview = paper ? labels.slice(0, perPage - (first - 1)) : []
  const scale = paper ? Math.min(1.6, PREVIEW_WIDTH / (paper.page.width * MM)) : 1

  function toggle(ids: string[], on: boolean) {
    const next = new Set(chosen)
    for (const id of ids) {
      if (on) next.add(id)
      else next.delete(id)
    }
    setChosen(next)
  }

  function print() {
    setError(null)
    startTransition(async () => {
      let ready: PrintedLabel[]
      if (blank) {
        // New codes every time: the same blank label twice would be one roll's label on two.
        const result = await codesForBlanks(blanks)
        if (!result.ok) return setError(result.error)
        ready = result.codes.map((code) => ({ key: code, code }))
      } else {
        const result = await codesForSpools(picked.map((s) => s.id))
        if (!result.ok) return setError(result.error)
        setCodes((old) => ({ ...old, ...result.codes }))
        ready = picked.map((s) => ({ ...s, key: s.id, code: result.codes[s.id] ?? null }))
        if (ready.some((label) => !label.code))
          return setError('One of these spools has been removed. Reload the page and try again.')
      }
      try {
        localStorage.setItem(PAPER_KEY, JSON.stringify({ id: paperId, width, height }))
      } catch {
        // Only a convenience.
      }
      // The browser prints what is on the page now, so the labels must be on it first.
      setTimeout(() => {
        flushSync(() => setPrinting(ready))
        window.print()
      })
    })
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_420px]">
      <div className="space-y-5">
        <fieldset className="flex flex-wrap gap-4 text-sm">
          <legend className="mb-2 font-semibold">What to print</legend>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="what"
              checked={!blank}
              disabled={spools.length === 0}
              onChange={() => setBlank(false)}
            />
            Labels for spools I have
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" name="what" checked={blank} onChange={() => setBlank(true)} />
            Blank labels for new rolls
          </label>
        </fieldset>
        {blank ? (
          <Field
            label="Number of labels"
            htmlFor="label-count"
            hint="Stick one on each new roll, then scan it to add the roll."
          >
            <Input
              id="label-count"
              type="number"
              min="1"
              max="500"
              value={count}
              onChange={(e) => setCount(e.target.value)}
            />
          </Field>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                aria-label="Search spools"
                placeholder="Search spools…"
                className="min-w-40 flex-1"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() =>
                  toggle(
                    shown.map((s) => s.id),
                    true,
                  )
                }
              >
                Select all
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={chosen.size === 0}
                onClick={() => setChosen(new Set())}
              >
                Clear
              </Button>
            </div>
            <ul
              aria-label="Spools"
              className="max-h-80 divide-y divide-[var(--color-border)] overflow-y-auto rounded-[var(--radius-card)] border border-[var(--color-border)]"
            >
              {shown.map((spool) => (
                <li key={spool.id}>
                  <label className="flex items-center gap-3 px-3 py-2 text-sm">
                    <input
                      type="checkbox"
                      checked={chosen.has(spool.id)}
                      onChange={(e) => toggle([spool.id], e.target.checked)}
                    />
                    <span className="min-w-0 break-words">{spool.name}</span>
                  </label>
                </li>
              ))}
              {shown.length === 0 && (
                <li className="p-3 text-sm text-[var(--color-ink-muted)]">No matching spools</li>
              )}
            </ul>
          </div>
        )}
        <Field label="Paper" htmlFor="label-paper">
          <Select
            id="label-paper"
            value={paperId}
            onChange={(e) => setChange({ ...change, id: e.target.value })}
          >
            {LABEL_PAPERS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            <option value="custom">Label printer, another size</option>
          </Select>
        </Field>
        {paperId === 'custom' && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Label width (mm)" htmlFor="label-width">
              <Input
                id="label-width"
                type="number"
                min={LABEL_MIN.width}
                max={LABEL_MAX.width}
                value={width}
                onChange={(e) => setChange({ ...change, width: e.target.value })}
              />
            </Field>
            <Field label="Label height (mm)" htmlFor="label-height">
              <Input
                id="label-height"
                type="number"
                min={LABEL_MIN.height}
                max={LABEL_MAX.height}
                value={height}
                onChange={(e) => setChange({ ...change, height: e.target.value })}
              />
            </Field>
            {!paper && (
              <p role="alert" className="col-span-2 text-sm text-[var(--color-danger)]">
                Labels must be {LABEL_MIN.width} to {LABEL_MAX.width} mm wide, {LABEL_MIN.height} to{' '}
                {LABEL_MAX.height} mm high, and no taller than they are wide.
              </p>
            )}
          </div>
        )}
        {sheet && (
          <>
            <Field
              label="Start at label"
              htmlFor="label-start"
              hint="For a sheet you have used part of. Count along each row from the top left."
            >
              <Input
                id="label-start"
                type="number"
                min="1"
                max={perPage}
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
            </Field>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={cutLines}
                onChange={(e) => setCutLines(e.target.checked)}
              />
              Print cut lines, for plain paper
            </label>
          </>
        )}
        <div className="space-y-1 text-sm text-[var(--color-ink-muted)]">
          <p>
            These labels open <span className="break-all font-mono">{origin}</span>. If that address
            changes, phone cameras will not find the spool.
          </p>
          {localOnly && (
            <p role="alert" className="text-[var(--color-warning)]">
              Only this computer can open that address. Set APP_URL to one your phone can reach
              before you print.
            </p>
          )}
        </div>
        {error && (
          <p role="alert" className="text-sm text-[var(--color-danger)]">
            {error}
          </p>
        )}
        <div className="space-y-2">
          <Button disabled={pending || !paper || labels.length === 0} onClick={print}>
            <Printer />
            {pending
              ? 'Getting ready…'
              : `Print ${labels.length} ${labels.length === 1 ? 'label' : 'labels'}`}
          </Button>
          <p className="text-sm text-[var(--color-ink-muted)]">
            {sheet
              ? `Uses ${pages} ${pages === 1 ? 'sheet' : 'sheets'}. In the print window, choose the same paper size and 100% scale. Try plain paper first and hold it against your labels.`
              : 'In the print window, choose your label printer, its label size and 100% scale.'}
          </p>
        </div>
      </div>
      <section aria-label="Preview">
        <h2 className="mb-2 text-sm font-semibold">Preview</h2>
        {paper && labels.length > 0 ? (
          <div
            className="overflow-hidden border border-[var(--color-border)]"
            style={{
              width: paper.page.width * MM * scale,
              maxWidth: '100%',
              height: paper.page.height * MM * scale,
            }}
          >
            <div style={{ transform: `scale(${scale})`, transformOrigin: 'top left' }}>
              <LabelSheets
                labels={preview}
                paper={paper}
                start={first}
                origin={origin}
                cutLines={cutLines}
              />
            </div>
          </div>
        ) : (
          <p className="text-sm text-[var(--color-ink-muted)]">Choose a spool to see its label.</p>
        )}
      </section>
      {printing &&
        paper &&
        createPortal(
          <div className="label-print">
            <style>{`@page { size: ${paper.page.width}mm ${paper.page.height}mm; margin: 0 }`}</style>
            <LabelSheets
              labels={printing}
              paper={paper}
              start={first}
              origin={origin}
              cutLines={cutLines}
            />
          </div>,
          document.body,
        )}
    </div>
  )
}

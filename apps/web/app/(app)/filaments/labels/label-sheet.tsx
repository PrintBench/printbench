import { encode } from 'uqr'
import { layOutLabels, spoolLabelUrl, type LabelPaper } from '@pb/core/spool-labels'

export interface PrintedLabel {
  key: string
  /** Null until the label is printed, for a spool that has never had one. */
  code: string | null
  /** Left out on a blank label, which has room to write instead. */
  title?: string
  details?: string
}

/** Drawn as one shape, so that no printer leaves hairlines between the squares. */
function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { ecc: 'M', border: 2 })
  const path = data
    .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')))
    .join('')
  return (
    <svg viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className="size-full">
      <path d={path} fill="#000" />
    </svg>
  )
}

function Label({
  label,
  origin,
  size,
  outline,
}: {
  label: PrintedLabel
  origin: string
  size: LabelPaper['label']
  outline: boolean
}) {
  const padding = 1.5
  // The code never takes more than half the width, so there is room for a name.
  const square = Math.min(size.height - padding * 2, size.width / 2)
  const text = Math.min(size.height / 9, 4.2)
  const code = label.code ?? '·······'
  return (
    <div
      data-label={label.code ?? ''}
      className="flex items-center overflow-hidden bg-white text-black"
      style={{
        width: `${size.width}mm`,
        height: `${size.height}mm`,
        padding: `${padding}mm`,
        gap: '1mm',
        outline: outline ? '0.2mm dashed #999' : undefined,
        outlineOffset: '-0.1mm',
      }}
    >
      <div className="shrink-0" style={{ width: `${square}mm`, height: `${square}mm` }}>
        {/* Without a code yet, one the same size that no scan would take for a label. */}
        <QrCode text={spoolLabelUrl(origin, label.code ?? '-------')} />
      </div>
      <div
        className="flex h-full min-w-0 flex-1 flex-col"
        style={{ fontSize: `${text}mm`, lineHeight: 1.2 }}
      >
        {label.title && <p className="line-clamp-3 break-words font-bold">{label.title}</p>}
        {label.details && (
          <p className="line-clamp-3 break-words" style={{ fontSize: '0.8em' }}>
            {label.details}
          </p>
        )}
        <p className="mt-auto font-mono font-bold tracking-wide">{code}</p>
      </div>
    </div>
  )
}

/** Labels at their real size, one element to a page. */
export function LabelSheets({
  labels,
  paper,
  start,
  origin,
  cutLines,
}: {
  labels: PrintedLabel[]
  paper: LabelPaper
  start: number
  origin: string
  cutLines: boolean
}) {
  return layOutLabels(labels, paper, start).map((page, i) => (
    <div
      key={i}
      className="label-page relative overflow-hidden bg-white"
      style={{ width: `${paper.page.width}mm`, height: `${paper.page.height}mm` }}
    >
      {page.map(({ item, left, top }) => (
        <div key={item.key} className="absolute" style={{ left: `${left}mm`, top: `${top}mm` }}>
          <Label label={item} origin={origin} size={paper.label} outline={cutLines} />
        </div>
      ))}
    </div>
  ))
}

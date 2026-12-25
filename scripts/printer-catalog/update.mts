/*
 * Refreshes the bundled printer catalogue from PrintBench's copy of the Open 3D
 * Printer Database.
 *
 *   npm run printers:update                       # its main branch, from GitHub
 *   npm run printers:update -- --from ../open-3d-printer-database   # a local clone
 *
 * This is the only place PrintBench reads that repository. The output is
 * committed and ships in the image. See docs/printer-catalog.md.
 *
 * Writes printers.json, maintenance.json and LICENSE-DATA in packages/printer-catalog.
 */
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  normaliseMaintenance,
  normalisePrinters,
  type SourcePrinter,
} from '@pb/printer-catalog/normalise'

const REPO = 'https://github.com/PrintBench/open-3d-printer-database'
const PACKAGE = fileURLToPath(new URL('../../packages/printer-catalog/', import.meta.url))
const OUTPUT = join(PACKAGE, 'src/printers.json')
const MAINTENANCE = join(PACKAGE, 'src/maintenance.json')

const { values: args } = parseArgs({ options: { from: { type: 'string' } } })

const git = (cwd: string, ...command: string[]) =>
  execFileSync('git', command, { cwd, encoding: 'utf8' }).trim()

async function readSource(root: string): Promise<SourcePrinter[]> {
  const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8')) as SourcePrinter[]
  /*
   * catalog.json is built by a script, so a printer contributed as a file of its
   * own can be missing from it. The files are not enough either: they have no
   * full_name, and printers whose names clash overwrote one another.
   */
  const id = (record: SourcePrinter) => `${record.manufacturer}/${record.model}`.toLowerCase()
  const known = new Set(catalog.map(id))
  const files = (await readdir(join(root, 'printers'), { recursive: true }))
    .filter((file) => file.endsWith('.json'))
    .sort()
  for (const file of files) {
    const record = JSON.parse(await readFile(join(root, 'printers', file), 'utf8')) as SourcePrinter
    if (!known.has(id(record))) catalog.push(record)
  }
  return catalog
}

async function update(root: string) {
  if (git(root, 'status', '--porcelain')) {
    throw new Error(`${root} has uncommitted changes, so its commit would not describe the data.`)
  }
  const records = await readSource(root)
  const printers = normalisePrinters(records)
  const schedules = normaliseMaintenance(records)
  const label = (printer: { manufacturer: string; model: string }) =>
    `${printer.manufacturer} ${printer.model}`
  const before = await readFile(OUTPUT, 'utf8')
    .then((body) => (JSON.parse(body) as { printers: typeof printers }).printers.map(label))
    .catch(() => [] as string[])

  const source = {
    name: 'Open 3D Printer Database',
    url: REPO,
    licence: 'CC-BY-4.0',
    commit: git(root, 'rev-parse', 'HEAD'),
    date: git(root, 'log', '-1', '--format=%cs'),
  }
  // One printer to a line, so a refresh shows exactly what changed.
  const rows = printers.map((printer) => `    ${JSON.stringify(printer)}`).join(',\n')
  await writeFile(
    OUTPUT,
    `{\n  "source": ${JSON.stringify(source)},\n  "printers": [\n${rows}\n  ]\n}\n`,
  )
  // One task to a line, for the same reason.
  const scheduleRows = schedules.map(({ tasks, ...schedule }) => {
    const head = JSON.stringify(schedule).slice(0, -1)
    const lines = tasks.map((task) => `      ${JSON.stringify(task)}`).join(',\n')
    return `    ${head},"tasks":[\n${lines}\n    ]}`
  })
  await writeFile(
    MAINTENANCE,
    `{\n  "source": ${JSON.stringify(source)},\n  "schedules": [\n${scheduleRows.join(',\n')}\n  ]\n}\n`,
  )
  await writeFile(join(PACKAGE, 'LICENSE-DATA'), await readFile(join(root, 'LICENSE'), 'utf8'))

  const after = printers.map(label)
  console.log(`${after.length} printers from ${source.commit.slice(0, 7)} (${source.date})`)
  console.log(`${schedules.length} maintenance schedules`)
  for (const name of after) if (!before.includes(name)) console.log(`+ ${name}`)
  for (const name of before) if (!after.includes(name)) console.log(`- ${name}`)
}

if (args.from) {
  await update(resolve(args.from))
} else {
  const clone = await mkdtemp(join(tmpdir(), 'printer-catalog-'))
  try {
    git(clone, 'clone', '--quiet', '--depth', '1', `${REPO}.git`, '.')
    await update(clone)
  } finally {
    await rm(clone, { recursive: true, force: true })
  }
}

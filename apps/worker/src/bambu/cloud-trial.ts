import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import {
  BambuCloudError,
  BambuSignInError,
  bambuMqttUsername,
  beginBambuSignIn,
  finishBambuSignIn,
  listBambuCloudPrinters,
  type BambuPrintStatus,
} from '@pb/core/bambu-cloud'
import { observeBambuCloudStatus } from './cloud-status'
import { watchBambuPrinter } from './cloud-watch'

const models = new Map([
  ['A1', 'A1'],
  ['A1MINI', 'A1 mini'],
  ['P1P', 'P1P'],
  ['P1S', 'P1S'],
  ['X1', 'X1'],
  ['X1C', 'X1 Carbon'],
  ['X1CARBON', 'X1 Carbon'],
  ['X1E', 'X1E'],
])

const authErrors = {
  invalid: 'Bambu sign-in needs a valid email and password or six-digit verification code.',
  rejected: 'Bambu rejected the sign-in or verification code.',
  blocked: 'Bambu blocked or rate-limited PrintBench’s sign-in attempt.',
  unavailable: 'Could not reach Bambu’s sign-in service.',
  unsupported: 'Bambu returned a sign-in response that PrintBench does not recognise.',
}

function comparableName(name: string | null): string | null {
  return (
    name
      ?.trim()
      .toLowerCase()
      .replace(/(?:\.gcode\.3mf|\.gcode|\.3mf)$/, '') || null
  )
}

function jobNameMatch(names: (string | null)[], displayedName: string): string {
  const expected = comparableName(displayedName)
  if (!expected) return 'missing'
  if (names.includes(expected)) return 'matches'

  const fragments = expected.split(/…|\.{3,}/)
  if (fragments.length === 2) {
    const prefix = fragments[0]?.trimEnd() ?? ''
    const suffix = fragments[1]?.trimStart() ?? ''
    const visibleLength = prefix.length + suffix.length
    if (
      visibleLength >= 3 &&
      names.some(
        (name) =>
          name && name.length >= visibleLength && name.startsWith(prefix) && name.endsWith(suffix),
      )
    ) {
      return 'matches visible text'
    }
  }
  return names.some(Boolean) ? 'differs' : 'missing'
}

function logSample(
  label: string,
  {
    status,
    usedSnapshotRequest,
    offline,
    receivedAt,
    usedEarlierJobDetails,
  }: Awaited<ReturnType<typeof observeBambuCloudStatus>>,
  jobName: string,
): boolean {
  const jobNames = [status?.subtaskName ?? null, status?.fileName ?? null].map(comparableName)
  const nameMatch = jobNameMatch(jobNames, jobName)
  stdout.write(
    `${label} ${JSON.stringify({
      receivedAt,
      source: usedSnapshotRequest ? 'pushall' : 'passive',
      state: offline ? 'offline' : (status?.state ?? 'waiting'),
      progress: status?.progress ?? null,
      minutesRemaining: status?.minutesRemaining ?? null,
      jobName: nameMatch,
      ...(usedEarlierJobDetails ? { jobDetails: 'carried from initial report' } : {}),
    })}\n`,
  )
  return complete(status) && (nameMatch === 'matches' || nameMatch === 'matches visible text')
}

function complete(status: BambuPrintStatus | null) {
  return (
    status?.state === 'printing' && status.progress !== null && status.minutesRemaining !== null
  )
}

/** A whole number of minutes given as --name=N. */
function minutesOption(name: string, fallback: number): number {
  const given = process.argv.find((argument) => argument.startsWith(`--${name}=`))
  if (!given) return fallback
  const value = given.slice(name.length + 3)
  if (!/^[1-9]\d{0,2}$/.test(value))
    throw new BambuCloudError(`--${name} needs a whole number of minutes.`)
  return Number(value)
}

async function run(): Promise<void> {
  if (process.argv.includes('--help')) {
    stdout.write(
      [
        'Run on the PrintBench worker’s network with a Global Bambu account and an active print.',
        '--watch      Follow one printer to see how it reports while paused, requesting snapshots.',
        '--minutes=N  How long to watch (default 20). Ctrl+C ends early and still summarises.',
        '--every=N    Minutes between snapshot requests (default 5).',
        '',
      ].join('\n'),
    )
    return
  }
  const watching = process.argv.includes('--watch')
  const minutes = minutesOption('minutes', 20)
  const every = minutesOption('every', 5)
  if (!stdin.isTTY || !stdout.isTTY)
    throw new BambuCloudError('Run this trial in a terminal with an interactive TTY.')

  const controller = new AbortController()
  const { signal } = controller
  const cancel = () => controller.abort()
  let hidden = false
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!hidden) stdout.write(chunk)
      callback()
    },
  })
  const terminal = createInterface({ input: stdin, output, terminal: true, historySize: 0 })
  terminal.on('SIGINT', cancel)
  terminal.on('close', cancel)
  process.on('SIGINT', cancel)
  const ask = async (prompt: string, secret = false): Promise<string> => {
    hidden = secret
    if (secret) stdout.write(prompt)
    try {
      return await terminal.question(secret ? '' : prompt, { signal })
    } finally {
      if (secret) stdout.write('\n')
      hidden = false
    }
  }
  const confirmHandy = async () => {
    const answer = (
      await ask(
        'Check Handy now. Do the reported progress and time remaining roughly match? [y/N] ',
      )
    )
      .trim()
      .toLowerCase()
    return answer === 'y' || answer === 'yes'
  }

  try {
    stdout.write(
      watching
        ? `Start a print on an A1, P1 or X1 series printer. Close Bambu Studio and Handy and stop any PrintBench worker using this account, so only this check asks for snapshots. When the first snapshot is answered, pause at the printer for at least 10 minutes, then resume. This runs for ${minutes} minutes.\n`
        : 'Start a print on an A1, P1 or X1 series printer and leave its status open in Bambu Handy. You’ll compare the numbers after each report.\n',
    )
    const email = await ask('Global Bambu account email (hidden) ', true)
    const signIn = await beginBambuSignIn(email, await ask('Bambu password (hidden) ', true))
    const token =
      signIn.state === 'authenticated'
        ? signIn.token
        : await finishBambuSignIn(
            signIn.verification,
            (await ask(`Bambu ${signIn.verification.method} code (hidden) `, true)).trim(),
          )
    signal.throwIfAborted()

    const printers = (await listBambuCloudPrinters(token)).flatMap((printer) => {
      const model = models.get(printer.model?.replace(/[^a-z0-9]/gi, '').toUpperCase() ?? '')
      return model ? [{ ...printer, model }] : []
    })
    if (printers.length === 0)
      throw new BambuCloudError('Bambu listed no A1, P1 or X1 series printers on this account.')
    for (const [index, printer] of printers.entries()) {
      const status = printer.online === null ? '' : printer.online ? ' (online)' : ' (offline)'
      stdout.write(`${index + 1}. ${printer.model}${status}\n`)
    }
    const choice = (
      await ask('Printer number (or enter its exact name in Handy, hidden) ', true)
    ).trim()
    const byName = printers.filter((printer) => printer.name === choice)
    const printer = /^\d{1,4}$/.test(choice)
      ? printers[Number(choice) - 1]
      : byName.length === 1
        ? byName[0]
        : undefined
    if (!printer)
      throw new BambuCloudError('Printer selection did not identify exactly one printer.')
    if (watching) {
      const account = { token, username: await bambuMqttUsername(token), serial: printer.serial }
      stdout.write(`Watching ${printer.model}, requesting a snapshot every ${every} minutes.\n`)
      await watchBambuPrinter(account, {
        durationMs: minutes * 60_000,
        snapshotEveryMs: every * 60_000,
        signal,
        write: (line) => stdout.write(`${line}\n`),
      })
      return
    }
    const jobName = await ask(
      'Current print name from Handy (use ... for any cut-off text, hidden) ',
      true,
    )
    if (!comparableName(jobName))
      throw new BambuCloudError(
        'Enter the current print name so the trial can compare it privately.',
      )

    const username = await bambuMqttUsername(token)
    const account = { token, username, serial: printer.serial }
    stdout.write(
      `${printer.model}\nListening for up to 30 seconds before requesting a status snapshot.\n`,
    )
    const initial = await observeBambuCloudStatus(account, { allowSnapshotRequest: true, signal })
    const initialMatches = logSample('Initial report', initial, jobName)
    if (!initialMatches)
      throw new BambuCloudError('The initial report did not contain matching live print details.')
    if (!(await confirmHandy()))
      throw new BambuCloudError(
        'The initial status did not match Handy or the comparison was skipped.',
      )

    stdout.write('Reconnecting and checking for fresh status. This can take up to a minute.\n')
    const reconnected = await observeBambuCloudStatus(account, {
      allowSnapshotRequest: !initial.usedSnapshotRequest,
      baseline: initial.status,
      signal,
    })
    const reconnectMatches = logSample('Report after reconnect', reconnected, jobName)
    if (!reconnectMatches)
      throw new BambuCloudError('Fresh matching status did not arrive after reconnecting.')
    if (!(await confirmHandy()))
      throw new BambuCloudError(
        'The status after reconnect did not match Handy or the comparison was skipped.',
      )
    const version = (await ask('Installed printer firmware (or press Enter to skip) ', true)).trim()
    const firmware = /^\d{1,3}(?:\.\d{1,3}){2,3}$/.test(version)
      ? `firmware ${version}`
      : 'firmware unrecorded'
    stdout.write(
      `PASS ${printer.model}, ${firmware}. PrintBench received matching live status and recovered after reconnecting.\n`,
    )
  } finally {
    terminal.off('close', cancel)
    terminal.close()
    process.off('SIGINT', cancel)
  }
}

void run().catch((error: unknown) => {
  const message =
    error instanceof BambuSignInError
      ? authErrors[error.code]
      : error instanceof BambuCloudError
        ? error.message
        : error instanceof Error && error.name === 'AbortError'
          ? 'Trial cancelled.'
          : 'Unexpected error while running the Bambu Cloud trial.'
  process.stderr.write(`Trial incomplete. ${message}\n`)
  process.exitCode = 1
})

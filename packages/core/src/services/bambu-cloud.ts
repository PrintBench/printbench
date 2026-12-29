import { z } from 'zod'
import {
  BAMBU_USER_AGENT,
  requestBambuAuthJson,
  requestBambuBoundPrinters,
} from '../import/makerworld-network'

export { BambuSignInError, beginBambuSignIn, finishBambuSignIn } from '../import/makerworld-auth'
export { isActiveBambuState, readBambuReport } from './bambu-status'
export type { BambuPrintStatus, BambuTemperatures } from './bambu-status'

export const BAMBU_MQTT_HOST = 'us.mqtt.bambulab.com'
export const BAMBU_MQTT_PORT = 8883

export class BambuCloudError extends Error {}

const device = z.object({
  dev_id: z.string().regex(/^[A-Za-z0-9]{6,32}$/),
  name: z.string().max(256).nullish().catch(undefined),
  dev_product_name: z.string().max(64).nullish().catch(undefined),
  online: z.boolean().nullish().catch(undefined),
})
const deviceList = z.object({ devices: z.array(z.unknown()) })
const tokenUser = z.object({ username: z.string().regex(/^u_\d{1,32}$/) })
const preferenceUser = z.object({
  uid: z.union([z.number().int().positive().safe(), z.string().regex(/^\d{1,32}$/)]),
})

function json(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    return null
  }
}

/** The JWT claim is used as an MQTT username hint. Bambu verifies the token. */
export async function bambuMqttUsername(token: string): Promise<string> {
  const parts = token.split('.')
  if (parts.length === 3 && parts[1]) {
    const value = tokenUser.safeParse(json(Buffer.from(parts[1], 'base64url')))
    if (value.success) return value.data.username
  }

  const response = await requestBambuAuthJson(
    'https://api.bambulab.com/v1/design-user-service/my/preference',
    {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': BAMBU_USER_AGENT },
      timeoutMs: 15_000,
      maxBytes: 64 * 1024,
    },
  ).catch(() => {
    throw new BambuCloudError('Could not reach Bambu’s account API to look up the MQTT username.')
  })
  if (response.status !== 200) {
    throw new BambuCloudError(`Bambu’s account API returned HTTP ${response.status}.`)
  }
  const user = preferenceUser.safeParse(json(response.body))
  if (!user.success) throw new BambuCloudError('Bambu did not provide an MQTT username.')
  return `u_${user.data.uid}`
}

export async function listBambuCloudPrinters(token: string, request = requestBambuBoundPrinters) {
  const response = await request(token).catch(() => {
    throw new BambuCloudError('Could not reach Bambu’s printer list API.')
  })
  if (response.status !== 200) {
    throw new BambuCloudError(`Bambu’s printer list API returned HTTP ${response.status}.`)
  }
  const parsed = deviceList.safeParse(json(response.body))
  if (!parsed.success) throw new BambuCloudError('Bambu returned an unrecognised printer list.')

  const printers = new Map<
    string,
    { name: string | null; model: string | null; online: boolean | null }
  >()
  for (const entry of parsed.data.devices) {
    const printer = device.safeParse(entry)
    if (!printer.success) continue
    const { dev_id, name, dev_product_name, online } = printer.data
    printers.set(dev_id, {
      name: name ?? null,
      model: dev_product_name ?? null,
      online: online ?? null,
    })
  }
  // An account with no printers is possible. One whose printers are all unreadable
  // means Bambu changed the format, and must not pass for an empty account.
  if (parsed.data.devices.length > 0 && printers.size === 0) {
    throw new BambuCloudError('Bambu returned an unrecognised printer list.')
  }
  return Array.from(printers, ([serial, info]) => ({ serial, ...info }))
}

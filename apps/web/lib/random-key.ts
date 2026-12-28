/**
 * A random 128-bit key, for use in browser code.
 *
 * `crypto.randomUUID` exists only on HTTPS and localhost, and PrintBench is often
 * opened over plain HTTP at a LAN address. `getRandomValues` works on both.
 */
export function randomKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

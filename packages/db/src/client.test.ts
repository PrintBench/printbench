// @bug 2cb3789
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { WORD_SIMILARITY_THRESHOLD } from './client'

const run = promisify(execFile)
const clientModule = fileURLToPath(new URL('./client.ts', import.meta.url))
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))

describe('createDb', { tags: ['integration'] }, () => {
  /*
   * The typo threshold used to be SET from the pool's `connect` event without
   * waiting for it, so the first real query on each new connection queued
   * behind it. pg prints a DeprecationWarning for that, which the web and
   * worker logged as an error on every start. Node prints a deprecation only
   * once per process, so this runs in a child that has printed nothing yet.
   */
  it('applies the session settings without queueing the first query behind them', async () => {
    const script = `
      import { createDb } from ${JSON.stringify(clientModule)}
      const { pool } = createDb(process.env.DATABASE_URL)
      try {
        const res = await pool.query(
          "SELECT current_setting('pg_trgm.word_similarity_threshold', true) AS value",
        )
        console.log(res.rows[0].value)
      } finally {
        await pool.end()
      }
    `
    const { stdout, stderr } = await run(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', script],
      { cwd: repoRoot, env: process.env },
    )

    expect(stderr).not.toContain('when the client is already executing a query')
    expect(stdout.trim()).toBe(String(WORD_SIMILARITY_THRESHOLD))
  })
})

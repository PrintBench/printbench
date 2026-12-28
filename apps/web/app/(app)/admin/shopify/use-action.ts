'use client'

import { useState, useTransition } from 'react'
import type { Result } from './actions'

/** Runs one server action at a time, keeping whatever it had to say if it was refused. */
export function useAction() {
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function run(work: () => Promise<Result>, done?: () => void) {
    setError(null)
    startTransition(async () => {
      try {
        const result = await work()
        if (result.ok) done?.()
        else setError(result.error)
      } catch {
        setError('Could not reach PrintBench. Try again.')
      }
    })
  }

  return { run, pending, error }
}

import { useEffect, useState, useTransition } from 'react'
import type { Route } from 'next'
import { useRouter } from 'next/navigation'

export function useDebouncedQuery(initialQuery: string, hrefFor: (query: string) => Route) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [previousQuery, setPreviousQuery] = useState(initialQuery)
  const [value, setValue] = useState(initialQuery)

  // Reset the draft on navigation without remounting the focused input.
  if (previousQuery !== initialQuery) {
    setPreviousQuery(initialQuery)
    setValue(initialQuery)
  }

  const href = value === initialQuery ? null : hrefFor(value)
  useEffect(() => {
    if (!href) return
    const timer = setTimeout(() => {
      startTransition(() => router.push(href))
    }, 250)
    return () => clearTimeout(timer)
  }, [href, router])

  return { value, setValue, pending, startTransition }
}

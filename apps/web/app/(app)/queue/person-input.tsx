'use client'

import { MAX_NAME } from '@pb/core/requests'
import { SuggestInput } from '@/components/ui/suggest-input'

/** Who asked: picked from the people already known, or typed if they are new. */
export function PersonInput({
  people,
  knownOnly = false,
  ...props
}: Omit<
  React.ComponentProps<typeof SuggestInput>,
  'options' | 'listLabel' | 'clearLabel' | 'newHint'
> & {
  /** Everyone known, in the order to offer them. */
  people: string[]
  /** For finding someone already there, where a new name means nothing. */
  knownOnly?: boolean
}) {
  return (
    <SuggestInput
      placeholder="Whoever asked"
      maxLength={MAX_NAME}
      {...props}
      options={people}
      listLabel="People"
      clearLabel="Clear the person"
      newHint={(typed) =>
        knownOnly ? (
          'Nobody has exactly that name.'
        ) : (
          <>&ldquo;{typed}&rdquo; will be added as a new person.</>
        )
      }
    />
  )
}

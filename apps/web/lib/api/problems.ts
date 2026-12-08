import type { RouteContract } from '@pb/api'
import type { ApiContext } from './handler'

/**
 * Audits a change to problems the way the health page does: only when
 * something changed, naming what was done.
 */
export async function recordProblemChange(
  audit: ApiContext<RouteContract>['audit'],
  change: 'ignored' | 'unignored' | 'resolved',
  problems: number,
  detail: { kind?: string } = {},
): Promise<void> {
  if (problems === 0) return
  const label = detail.kind ? `${change} all ${detail.kind}` : change
  await audit('health.problems_updated', undefined, { change: label, problems })
}

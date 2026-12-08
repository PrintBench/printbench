import { getDebugReport } from '@pb/api'
import { debugReportToMarkdown } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { buildDebugReport } from '@/lib/debug-report'

export const GET = apiRoute(getDebugReport, async ({ query }) => {
  const report = await buildDebugReport()
  if (query.format === 'markdown') {
    return new Response(debugReportToMarkdown(report), {
      headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
    })
  }
  return report
})

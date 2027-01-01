import { PROJECT_STATUS_LABELS, type ProjectStatus } from '@pb/core/projects'
import { Badge } from '@/components/ui/badge'

export function ProjectStatusBadge({ status }: { status: ProjectStatus }) {
  return (
    <Badge tone={status === 'active' ? 'accent' : 'neutral'}>{PROJECT_STATUS_LABELS[status]}</Badge>
  )
}

import { auditLabel, type AuditEvent, type LogEntry, type Problem } from '@pb/core'
import type { UserSummary } from '@pb/auth/users'
import { iso } from './handler'

/*
 * Response shapes for the admin side of the API. Kept apart from serialise.ts
 * because nothing here is shown to anyone but an admin, or a member fixing
 * library health.
 */

export function userView(user: UserSummary) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    // better-auth stores the role as free text; anything unknown reads as the least.
    role: roleOf(user.role),
    banned: user.banned ?? false,
    createdAt: user.createdAt.toISOString(),
    lastSeenAt: iso(user.lastSeenAt),
  }
}

function roleOf(role: string | null): 'admin' | 'member' | 'viewer' {
  return role === 'admin' || role === 'member' ? role : 'viewer'
}

export function problemView(problem: Problem) {
  return {
    id: problem.id,
    kind: problem.kind,
    severity: problem.severity,
    model:
      problem.modelPublicId && problem.modelName
        ? { publicId: problem.modelPublicId, name: problem.modelName }
        : null,
    file: problem.modelFileId ? { id: problem.modelFileId, filename: problem.filename } : null,
    libraryName: problem.libraryName,
    detail: problem.detail ?? null,
    ignored: problem.ignoredAt !== null,
    createdAt: problem.createdAt.toISOString(),
  }
}

export function auditEventView(event: AuditEvent) {
  return {
    id: event.id,
    occurredAt: event.occurredAt.toISOString(),
    action: event.action,
    label: auditLabel(event.action),
    outcome: event.outcome === 'failure' ? ('failure' as const) : ('success' as const),
    actor: { type: event.actorType, id: event.actorId, name: event.actorName },
    target:
      event.targetType || event.targetId || event.targetLabel
        ? { type: event.targetType, id: event.targetId, label: event.targetLabel }
        : null,
    detail: event.detail ?? null,
    fromAddress: event.ip,
    source: event.source,
  }
}

export function logEntryView(entry: LogEntry) {
  return {
    id: entry.id,
    at: entry.at.toISOString(),
    level: entry.level,
    process: entry.source,
    scope: entry.scope,
    message: entry.message,
  }
}

import Link from 'next/link'
import { getSessionUser } from '@pb/auth'
import {
  allowedExpiryChoices,
  listAllApiTokens,
  listApiTokens,
  tokenPolicyExceptions,
  type ApiTokenSummary,
} from '@pb/auth/api-tokens'
import { scopesForRole } from '@pb/api/scopes'
import { can, getSettings } from '@pb/core'
import { getDb } from '@pb/db'
import { NotPermitted } from '@/components/shell/not-permitted'
import { PageHeader } from '@/components/shell/page-header'
import { ApiTokens, type TokenRow } from './api-tokens'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'API' }

function row(token: Omit<ApiTokenSummary, 'scopes'> & { scopes: readonly string[] }): TokenRow {
  return {
    id: token.id,
    name: token.name,
    displayPrefix: token.displayPrefix,
    scopes: [...token.scopes],
    createdVia: token.createdVia,
    createdAt: token.createdAt.toISOString(),
    expiresAt: token.expiresAt?.toISOString() ?? null,
    // Only needs to be right as of page load: the server refuses an expired token whatever this says.
    expired: token.expiresAt !== null && token.expiresAt.getTime() <= Date.now(),
    lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
    lastUsedFrom: token.lastUsedIp,
    exceptions: [],
  }
}

/**
 * The one page for API tokens. It sits under /admin but is open to every role:
 * anyone may make and revoke their own tokens, and an admin also sees
 * everybody else's and the policy.
 */
export default async function ApiPage() {
  const user = await getSessionUser()
  if (!user || !can(user, 'token:manage')) return <NotPermitted what="API tokens" />

  const db = getDb()
  const admin = can(user, 'user:manage')
  const settings = await getSettings(db)

  let own: TokenRow[]
  let others: TokenRow[] | undefined
  if (admin) {
    const all = (await listAllApiTokens(db)).map((token) => ({
      ownerId: token.owner.id,
      row: {
        ...row(token),
        owner: { name: token.owner.name, email: token.owner.email },
        exceptions: tokenPolicyExceptions(token, token.owner.role, settings),
      },
    }))
    own = all
      .filter((token) => token.ownerId === user.id)
      .map((token) => ({ ...token.row, owner: undefined }))
    others = all.filter((token) => token.ownerId !== user.id).map((token) => token.row)
  } else {
    own = (await listApiTokens(db, user.id)).map(row)
  }

  return (
    <>
      <PageHeader
        title="API"
        description="API tokens let scripts and other apps use PrintBench as you. A token can only do what both its scopes and your role allow."
      />
      <div className="mb-6 space-y-1 text-sm text-[var(--color-ink-muted)]">
        <p>
          Send a token as{' '}
          <code className="font-mono text-xs">Authorization: Bearer &lt;token&gt;</code> to{' '}
          <code className="font-mono text-xs">/api/v1</code>. The API is described in{' '}
          <a href="/api/v1/openapi.json" className="underline underline-offset-2">
            /api/v1/openapi.json
          </a>
          .
        </p>
        {admin && (
          <p>
            {settings.apiTokenMaxLifetimeDays === 0
              ? 'Token lifetime is not limited'
              : `Tokens live at most ${settings.apiTokenMaxLifetimeDays} days`}
            , ones that never expire are{' '}
            {settings.apiTokenAllowNonExpiring ? 'allowed' : 'not allowed'}, and each may make{' '}
            {settings.apiRequestsPerMinute.toLocaleString('en-GB')} requests a minute (
            <Link href="/admin/settings" className="underline underline-offset-2">
              System settings
            </Link>
            ). A tighter policy applies to new tokens; existing ones keep their terms and are
            flagged below.
          </p>
        )}
      </div>
      <ApiTokens
        own={own}
        others={others}
        availableScopes={scopesForRole(user.role)}
        expiryChoices={allowedExpiryChoices(settings)}
      />
    </>
  )
}

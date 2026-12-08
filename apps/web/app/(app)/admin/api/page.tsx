import Link from 'next/link'
import { getSessionUser } from '@pb/auth'
import { listAllApiTokens, tokenPolicyExceptions } from '@pb/auth/api-tokens'
import { can, getSettings } from '@pb/core'
import { getDb } from '@pb/db'
import { NotPermitted } from '@/components/shell/not-permitted'
import { PageHeader } from '@/components/shell/page-header'
import { TokenTable } from './token-table'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'API' }

export default async function AdminApiPage() {
  const user = await getSessionUser()
  if (!can({ id: user?.id ?? '', role: user?.role ?? null }, 'user:manage')) {
    return <NotPermitted what="API administration" />
  }

  const db = getDb()
  const [tokens, settings] = await Promise.all([listAllApiTokens(db), getSettings(db)])
  const lifetime =
    settings.apiTokenMaxLifetimeDays === 0
      ? 'No limit on token lifetime'
      : `Tokens live at most ${settings.apiTokenMaxLifetimeDays} days`

  return (
    <>
      <PageHeader
        title="API"
        description="Personal API tokens let scripts and other apps act as the person who made them, limited to the scopes they chose and never beyond that person's role."
      />

      <section className="mb-8 grid gap-2 text-sm">
        <h2 className="text-base font-semibold">Policy</h2>
        <ul className="grid gap-1">
          <li>{lifetime}.</li>
          <li>
            Tokens that never expire are{' '}
            {settings.apiTokenAllowNonExpiring ? 'allowed' : 'not allowed'}.
          </li>
          <li>
            Each token may make {settings.apiRequestsPerMinute.toLocaleString()} requests a minute.
          </li>
        </ul>
        <p>
          Change these in{' '}
          <Link href="/admin/settings" className="underline underline-offset-2">
            System settings
          </Link>
          . A tighter policy applies to new tokens; existing ones keep their terms and are flagged
          below.
        </p>
        <p>
          The API is described in{' '}
          <a href="/api/v1/openapi.json" className="underline underline-offset-2">
            /api/v1/openapi.json
          </a>{' '}
          (OpenAPI 3.1). People make their own tokens in Settings.
        </p>
      </section>

      <TokenTable
        tokens={tokens.map((token) => ({
          id: token.id,
          name: token.name,
          displayPrefix: token.displayPrefix,
          scopes: token.scopes,
          createdVia: token.createdVia,
          createdAt: token.createdAt.toISOString(),
          expiresAt: token.expiresAt?.toISOString() ?? null,
          lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
          lastUsedFrom: token.lastUsedIp,
          owner: { id: token.owner.id, name: token.owner.name, email: token.owner.email },
          exceptions: tokenPolicyExceptions(token, token.owner.role, settings),
        }))}
      />
    </>
  )
}

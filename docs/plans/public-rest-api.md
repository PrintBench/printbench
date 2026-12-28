# Plan: a public REST API for PrintBench (v1)

Status: **implemented** in v0.12.0 · Written 2026-12-08

This is the design record, kept for its reasoning. The code and
[`docs/api/openapi.json`](../api/openapi.json) are the contract, and the user
documentation is at <https://docs.printbench.app/api/>. Where this plan and the
code disagree, the code is right. The admin pages it calls "Admin → API" and
"Admin → Webhooks" are under **Manage** in the app.

PrintBench today has one narrow machine API: the browser clipper (`/api/v1/clipper/*`, `pb_clip_` tokens,
upload-only). This plan replaces it with a general, documented REST API that any vendor (slicers, Home
Assistant, print-farm dashboards, scripts, mobile apps) can use without knowing anything PrintBench-specific
beyond the published spec.

---

## 1. Decisions already made

These were settled while writing the plan; they shape everything below.

| Topic             | Decision                                                                                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Authentication    | **Personal access tokens with scopes.** A token acts as the user who made it; scopes can narrow it but never exceed that user's role.                                                                        |
| Spec              | **OpenAPI 3.1 generated from code.** Request/response schemas are written once in zod (already a dependency, v4) and the spec is generated from them, so docs and SDKs cannot drift from the implementation. |
| Clipper           | **Folded in.** The clipper becomes an ordinary API client. Existing `pb_clip_` tokens keep working through a migration; the old `/api/v1/clipper/*` routes stay as deprecated aliases for a release window.  |
| Admin scope in v1 | **Read users, manage settings.** Inviting, role changes, banning, deleting users, backups and restores stay UI-only.                                                                                         |
| Printers          | **List printers and send a file to one.** Adding, editing and deleting print hosts (and their credentials) stays UI-only.                                                                                    |
| Webhooks          | **In v1.** Outbound, signed webhooks ship as part of v1.                                                                                                                                                     |
| Token lifetime    | **User picks, admin caps.** 30 / 90 / 365 days or no expiry; an admin setting caps the maximum and can forbid non-expiring tokens.                                                                           |

## 2. Goals and non-goals

**Goals**

- Vendor-agnostic: only standards a vendor already knows. `Authorization: Bearer`, JSON, OpenAPI 3.1,
  RFC 9457 problem details for errors, tus for resumable uploads, the Standard Webhooks spec for webhooks,
  `Deprecation`/`Sunset` headers for lifecycle.
- One set of rules. The API enforces exactly what the UI enforces, through the same `can()` in
  `packages/core/src/policy/policy.ts` and the same services in `packages/core`.
- Respect the invariants in `CLAUDE.md`: no heavy I/O in the web tier, read-only libraries stay read-only,
  scans keep their destruction guards, the demo stays safe.
- Stable: a published v1 only changes additively.

**Non-goals for v1**

- OAuth 2.0 / third-party consent screens (tokens are minted by the user in Settings; OAuth can be layered on
  later without changing endpoints, because scopes are already the unit of permission).
- Service-account users (a later addition; see open questions).
- User lifecycle, backups/restores, print-host administration, S3 connection management over the API.
- Lists other than likes, notes, photos and public shares (good v1.x candidates; see §13).
- Moving the UI itself onto the API. Server actions keep working; they just call the same lifted services.

---

## 3. Architecture

```
vendor ──HTTPS──▶ nginx ─┬─▶ web  /api/v1/*        (Next.js route handlers, thin)
                         │        │
                         │        ├─ packages/api   (contracts: zod schemas, scopes, errors, OpenAPI)
                         │        └─ packages/core  (domain services + can())  ──▶ Postgres
                         │
                         ├─▶ worker /api/upload/*   (tus uploads, unchanged protocol, new ticket source)
                         ├─▶ worker /api/download/* (ZIP streaming, unchanged)
                         └─▶ X-Accel / S3 presigned  (single-file downloads, unchanged)

worker ── pg-boss job "webhook.deliver" ──▶ vendor webhook URL
```

### 3.1 Where code lives

| Piece                                                                                     | Location                                | Why                                                                                                                                            |
| ----------------------------------------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Resource schemas, scopes, error codes, pagination, OpenAPI builder, webhook event schemas | **new `packages/api`** (framework-free) | The worker needs the event payload schemas to send webhooks; tests need the route contracts; neither may import from `apps/web`.               |
| Token storage, hashing, lookup                                                            | `packages/auth` (`api-tokens.ts`)       | Moves out of `apps/web/lib/clipper-tokens.ts`; it is an auth concern and the worker must be able to resolve a token's user for upload tickets. |
| Domain logic                                                                              | `packages/core`                         | Unchanged rule from `CLAUDE.md`. Some of it currently lives in server actions and must be lifted first (§11, phase 0).                         |
| HTTP route handlers                                                                       | `apps/web/app/api/v1/**/route.ts`       | Thin: each file binds a contract from `packages/api` to a core service via one wrapper.                                                        |
| Request wrapper                                                                           | `apps/web/lib/api/handler.ts`           | One place for auth, scopes, `can()`, validation, errors, rate limiting, audit, headers. Generalises today's `withClipperUser`.                 |
| Webhook dispatch and delivery                                                             | `apps/worker/src/webhooks/`             | Outbound HTTP with retries is long-running work; it belongs off the web tier.                                                                  |

### 3.2 The request wrapper

Every route file looks roughly like this (illustrative, not final):

```ts
// apps/web/app/api/v1/queue/route.ts
import { contracts } from '@pb/api'
import { createRequest, listRequests } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(contracts.queue.list, ({ db, query }) => listRequests(db, query))
export const POST = apiRoute(contracts.queue.create, ({ db, user, body }) =>
  createRequest(db, user, body),
)
```

A contract declares: method, path, required scope, policy `Action`, path/query/body schemas, response schema,
success status, and whether the call is audited. `apiRoute` then, in order:

1. Refuses in demo mode (same as the clipper today; see §6.6).
2. Applies the per-IP failed-auth limiter, then reads `Authorization: Bearer <token>`.
3. Resolves the token to its user (role and ban status read **now**, so a role change applies immediately).
4. Checks the token's scopes contain the contract's scope → otherwise `403 insufficient_scope`.
5. Calls `assertCan(user, action)` (and ownership checks where the service needs them) → `403 forbidden`.
6. Applies the per-token rate limiter.
7. Parses path, query and body with zod → `422 validation_failed` with field errors.
8. Runs the handler; maps domain errors (`PolicyError`, `RequestValidationError`, `PrintValidationError`,
   `BrowseError`, `DeleteError`, `ListError`, `SettingsValidationError`, `RootError` …) to problem responses.
9. Serialises through the response schema (strips anything not in the contract, so an internal column can
   never leak by accident), sets `Cache-Control: private, no-store`, rate-limit headers, `X-Request-Id`.
10. Writes an audit event for mutating calls, with the token id as well as the user (§6.5).

`apps/web/proxy.ts` (Next 16's renamed middleware) must let `/api/v1/*` through without the session redirect;
check it in phase 1. Read `node_modules/next/dist/docs/01-app/**/15-route-handlers.md` and `16-proxy.md`
before writing the handlers, per `apps/web/AGENTS.md`.

### 3.3 Heavy I/O stays off the web tier

- **Downloads**: `GET /api/v1/files/{id}/content` answers `302` to the existing X-Accel path or an S3 presigned
  URL. It never streams bytes through Node. Multi-file downloads answer `302` to the worker's ZIP endpoint.
- **Uploads**: the API mints a ticket; bytes go straight to the worker's existing **tus** endpoint (§7.3). tus
  is an open protocol with clients in every major language, which suits "vendor-agnostic" well.
- **Scans, library removal, imports**: the API enqueues the job and answers `202 Accepted` with a status URL.

---

## 4. Authentication: personal access tokens

### 4.1 Token format

```
pb_pat_<43 chars base64url of 32 random bytes>
```

- A fixed, recognisable prefix lets log redaction (`packages/core/src/diagnostics/redact.ts`, which already
  knows `pb_clip_`) and secret scanners catch leaked tokens. Registering the pattern with GitHub secret
  scanning is a possible follow-up.
- Stored as SHA-256 of the full token (fine for 256-bit random secrets; same as clipper tokens today). The
  plaintext is shown once, at creation.
- The first 12 characters are also stored in clear (`displayPrefix`) so the UI can show `pb_pat_AbC1…`.
- Accepted only in the `Authorization: Bearer` header. Never in query strings (they end up in logs).

### 4.2 Table `api_tokens` (generated migration; replaces `clipper_tokens`)

| Column           | Type                 | Notes                                                                 |
| ---------------- | -------------------- | --------------------------------------------------------------------- |
| `id`             | uuid pk              |                                                                       |
| `user_id`        | text → `user.id`     | `on delete cascade`: deleting a user kills their tokens               |
| `name`           | text                 | "Home Assistant", "OrcaSlicer on the Mac"                             |
| `display_prefix` | text                 |                                                                       |
| `token_hash`     | text unique          |                                                                       |
| `scopes`         | text[]               | validated against the scope list in `packages/api`                    |
| `created_at`     | timestamptz          |                                                                       |
| `expires_at`     | timestamptz **null** | null = never, only if the admin policy allows it                      |
| `last_used_at`   | timestamptz null     | updated at most once a minute per token, so reads don't become writes |
| `last_used_ip`   | text null            | shown to the owner to help spot misuse                                |
| `revoked_at`     | timestamptz null     | soft revoke, keeps the audit trail readable                           |
| `created_via`    | text                 | `ui`, `migration:clipper`                                             |

### 4.3 Rules

- **A token can never do more than its user.** Effective permission = `scope granted` **and**
  `can(user, action)`. Downgrading a user to viewer instantly narrows all their tokens.
- **Banned users' tokens stop working** (checked on every request, as the clipper does today).
- **Tokens cannot mint tokens.** Creating tokens is UI-only (session + password-authenticated user), so a leaked
  token cannot make itself permanent. The API may list and revoke the caller's own tokens
  (`GET /me/tokens`, `DELETE /me/tokens/{id}`), which is useful for "log out this integration".
- **Admins** can list and revoke anyone's tokens in the admin UI (not over the API in v1).
- **Expiry policy** (new settings in `packages/core/src/settings/settings-service.ts`):
  `apiTokenMaxLifetimeDays` (default 365, null = unlimited) and `apiTokenAllowNonExpiring` (default false).
  Changing the cap does not retroactively shorten existing tokens; the admin token list highlights tokens
  that exceed the current policy so they can be revoked.
- Owners get an in-app notice 7 days before a token expires (reuses the existing activity/notice mechanism if
  suitable; otherwise shown on the tokens page).

### 4.4 Scopes

Scopes are coarse on purpose, matching the three-role philosophy in `packages/auth/src/roles.ts`. Each maps
onto existing policy `Action`s. A scope is shown in the UI only if the user's role could use it.

| Scope              | Grants (policy actions)                                                                  | Min. role |
| ------------------ | ---------------------------------------------------------------------------------------- | --------- |
| `library:read`     | list/view libraries (admins additionally see paths and storage config)                   | viewer    |
| `library:write`    | `library:manage`                                                                         | admin     |
| `library:scan`     | `scan:trigger`                                                                           | member    |
| `model:read`       | `model:view`, `file:download`; also creators, collections, tags, search                  | viewer    |
| `model:write`      | `model:edit`, `tag:edit`, `collection:edit`, `creator:edit`                              | member    |
| `model:delete`     | `model:delete`                                                                           | member    |
| `model:upload`     | `file:upload`, `model:create` (uploads and URL imports)                                  | member    |
| `like:write`       | `like:toggle` (reading your likes needs only `model:read`)                               | viewer    |
| `queue:read`       | view the print queue                                                                     | viewer    |
| `queue:write`      | `request:create` (viewer) and `request:manage` (member) — the role decides which applies | viewer    |
| `print:read`       | view print history and stats                                                             | viewer    |
| `print:write`      | `print:log`                                                                              | member    |
| `filament:read`    | `filament:view`                                                                          | viewer    |
| `filament:write`   | `filament:manage`                                                                        | member    |
| `printer:read`     | list printers (never their credentials)                                                  | viewer    |
| `printer:send`     | `printhost:send`                                                                         | member    |
| `health:read`      | view library health problems (new action `health:view`, see open question Q2)            | member    |
| `health:write`     | `problem:resolve`                                                                        | member    |
| `user:read`        | list/view users (`user:manage`)                                                          | admin     |
| `settings:read`    | `settings:manage`                                                                        | admin     |
| `settings:write`   | `settings:manage`                                                                        | admin     |
| `diagnostics:read` | audit trail, logs, debug report (`diagnostics:view`)                                     | admin     |
| `webhook:manage`   | new action `webhook:manage`                                                              | admin     |

**Presets** in the create-token dialog: _Read only_ (every `:read` the role allows), _Clipper_
(`library:read`, `model:upload`), _Full access_ (every scope the role allows). Custom is always available.

New policy actions to add to `policy.ts`: `health:view` (member), `webhook:manage` (admin, and in
`DEMO_DENIED`). `/me`, `/system/info` and `/me/tokens` need a valid token but no scope.

---

## 5. Conventions (the "contract" vendors rely on)

- **Base URL** `https://<host>/api/v1`. The major version is in the path. Within v1, changes are additive only:
  new endpoints, new optional fields, new enum values (clients must tolerate unknown enum values and fields;
  the docs say so explicitly).
- **Deprecation** uses `Deprecation` (RFC 9745) and `Sunset` (RFC 8594) headers plus a changelog entry, and an
  endpoint is never removed inside a major version.
- **JSON** everywhere, `camelCase` fields, timestamps in ISO 8601 UTC, sizes in bytes, weights in grams,
  lengths in millimetres.
- **IDs**: models use their existing `publicId`; other resources use their UUID. Creators, tags and
  collections are addressed by ID in the API (slugs can change on rename) and expose `slug` as a field.
- **Single resources** return the object itself. **Collections** return
  `{ "data": [...], "nextCursor": "…" | null }`.
- **Pagination** is cursor-based: `?limit=` (default 50, max 200) and `?cursor=` (opaque). Cursors survive
  inserts, which offset pagination does not on a library that is being scanned.
- **Sorting** `?sort=name` / `?sort=-createdAt`; each endpoint documents its allowed keys.
- **Filtering** uses plain query parameters per endpoint (`?libraryId=`, `?status=requested,printing`).
- **Partial updates** are `PATCH` with JSON merge semantics (omitted = unchanged, `null` = clear). No `PUT`
  except idempotent set operations (`PUT /models/{id}/like`).
- **Async work** answers `202 Accepted` with a `Location` header pointing at a status resource.
- **Idempotency**: `POST` endpoints that create things (`/queue`, `/prints`, `/uploads`, `/imports`,
  `/printers/{id}/jobs`) accept an optional `Idempotency-Key` header; repeats within 24 h return the first
  result. Backed by a small `api_idempotency_keys` table pruned by the worker.
- **Errors** are RFC 9457 `application/problem+json`:

  ```json
  {
    "type": "https://docs.printbench.app/api/errors/validation_failed",
    "title": "Request validation failed",
    "status": 422,
    "code": "validation_failed",
    "detail": "One or more fields are invalid.",
    "errors": [{ "path": "priority", "message": "Expected one of low, normal, high" }],
    "requestId": "…"
  }
  ```

  | Status | `code` values                                                                         |
  | ------ | ------------------------------------------------------------------------------------- |
  | 400    | `bad_request`                                                                         |
  | 401    | `unauthenticated`, `token_expired`, `token_revoked` (with `WWW-Authenticate: Bearer`) |
  | 403    | `insufficient_scope`, `forbidden`, `demo_unavailable`, `read_only_library`            |
  | 404    | `not_found` (also for things the caller may not see)                                  |
  | 409    | `conflict` (e.g. duplicate tag, library already being removed)                        |
  | 413    | `payload_too_large` (JSON bodies are capped at 1 MiB)                                 |
  | 422    | `validation_failed`                                                                   |
  | 429    | `rate_limited` (with `Retry-After`)                                                   |
  | 503    | `unavailable` (DB down, worker unreachable)                                           |

- **Rate limiting**: token bucket per token (default 600 requests/minute, burst 60; admin-tunable setting) and
  per IP for failed authentication (20/minute). Responses carry `RateLimit-Limit`, `RateLimit-Remaining`,
  `RateLimit-Reset`. v1 keeps the buckets in memory, which is correct for the single web process the
  supported deployments run; see Q6.
- **CORS** is off by default. An admin setting `apiCorsOrigins` (allow-list) enables it for browser-based
  vendor apps. Tokens are sent in a header, so there is no CSRF exposure for token-authenticated calls.
- **Request IDs**: every response has `X-Request-Id`; it is also written to app logs so a vendor's bug report
  can be traced.

---

## 6. Security

### 6.1 Least privilege

Scopes ∩ role, checked per request (§4.3). Response schemas whitelist fields, so for example `printHosts`
credentials, S3 secrets, `account.password`, invitation tokens and share tokens can never be serialised.

### 6.2 Information hiding

`404` rather than `403` for single resources the caller cannot see. Non-admins listing libraries get
`id`, `name`, `kind`, `backend`, `modelCount`, `acceptsUploads`; filesystem paths, buckets and schedules are
admin-only fields.

### 6.3 Destructive operations

`DELETE /libraries/{id}` requires a body `{ "mode": "delete_files" | "move", "confirmName": "<library name>" }`
and goes through `requestLibraryRemoval` (which already refuses unsafe cases). `GET
/libraries/{id}/removal-preview` exposes `previewLibraryDeletion` so an integration can show what will happen.
Scan guards (20%-missing abort, all-missing prune guard) are untouched because the API only enqueues scans.

### 6.4 Uploads

Upload tickets today are an HMAC over `upload:<libraryId>:<expires>` and are not tied to a user. For the API
the ticket is extended to include the user ID (`upload:<libraryId>:<userId>:<expires>`) so the worker can
attribute the upload in the audit trail and the activity feed. The read-only promise still holds: tickets are
refused for in-place libraries without `allowWrites`.

### 6.5 Audit

Every mutating API call records an audit event through `recordAudit` with the user as actor plus
`via: "api"` and `tokenId` in the event metadata. Token creation, revocation and expiry-policy changes are
audited too. `apps/web/lib/audit.ts` gains an API variant rather than each route calling `recordAudit`
directly.

### 6.6 Demo mode

As today for the clipper: tokens cannot be issued on a demo instance and every `/api/v1` call answers
`403 demo_unavailable`. (Alternative, read-only API on the demo, is Q5.)

### 6.7 Log hygiene

Add `pb_pat_` to `redact.ts` next to `pb_clip_`. Never log request bodies of settings or webhook endpoints.

### 6.8 Webhook SSRF

Webhook URLs make the server connect to an address someone typed, the same risk that put `printhost:manage`
in `DEMO_DENIED`. Mitigations in §9.6.

---

## 7. Endpoint catalogue

`Scope` is the token scope; `Role` is the minimum user role. All paths are relative to `/api/v1`.
"Core" names the existing (or to-be-lifted, marked †) service the handler calls.

### 7.1 Identity and system

| Method | Path              | Scope | Role   | Core / notes                                                                                                                                              |
| ------ | ----------------- | ----- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/me`             | —     | viewer | Caller's user (id, name, role) and the token's scopes and expiry. The vendor's "whoami".                                                                  |
| GET    | `/me/tokens`      | —     | viewer | The caller's own tokens (metadata only).                                                                                                                  |
| DELETE | `/me/tokens/{id}` | —     | viewer | Revoke one of your own tokens (including the one in use).                                                                                                 |
| GET    | `/system/info`    | —     | viewer | PrintBench version, API version, enabled features (S3, filament catalogue, printers), limits (max upload size, rate limits). Lets vendors feature-detect. |
| GET    | `/openapi.json`   | none  | public | The generated OpenAPI 3.1 document. No token needed; it describes, it doesn't reveal data.                                                                |

### 7.2 Libraries

| Method | Path                              | Scope           | Role   | Core / notes                                                                                                                               |
| ------ | --------------------------------- | --------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/libraries`                      | `library:read`  | viewer | †`listLibraries`. `?acceptsUploads=true` replaces the clipper's libraries endpoint (`listModelSourceImportTargets` / `listUploadTargets`). |
| GET    | `/libraries/{id}`                 | `library:read`  | viewer | Admin view adds path/bucket, grouping, schedule, watch, `allowWrites`.                                                                     |
| POST   | `/libraries`                      | `library:write` | admin  | †`createLibrary` (local or S3). Validates with `validateLibraryPath` / `resolveS3LibraryLocation`. `201`, first scan enqueued.             |
| PATCH  | `/libraries/{id}`                 | `library:write` | admin  | `updateLibrarySettings`, †schedule, †watch.                                                                                                |
| GET    | `/libraries/{id}/removal-preview` | `library:write` | admin  | `libraryRemovalOptions` + `previewLibraryDeletion`.                                                                                        |
| DELETE | `/libraries/{id}`                 | `library:write` | admin  | `requestLibraryRemoval`; body per §6.3; `202`.                                                                                             |
| POST   | `/libraries/{id}/scans`           | `library:scan`  | member | †`triggerScan` with `{ "mode": "fast"                                                                                                      | "deep" }`; `202`+`Location: /scans/{id}`. Respects `assertCanTriggerScan`. |
| GET    | `/libraries/{id}/scans`           | `library:read`  | member | Recent `scanRuns`.                                                                                                                         |
| GET    | `/scans/{id}`                     | `library:read`  | member | Status, counts, error.                                                                                                                     |
| GET    | `/system/folders?path=`           | `library:write` | admin  | `browseDirectories`, so a vendor UI can offer the same folder picker the admin UI does.                                                    |

### 7.3 Models, files, uploads and imports

| Method | Path                                  | Scope          | Role   | Core / notes                                                                                                                                             |
| ------ | ------------------------------------- | -------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/models`                             | `model:read`   | viewer | †`listModels` (lifted from `app/(app)/models/page.tsx`). Filters: `libraryId`, `creatorId`, `tagId`, `collectionId`, `liked`, `printed`, `updatedSince`. |
| GET    | `/models/{publicId}`                  | `model:read`   | viewer | †`getModel`: files, tags, creator, collections, links, `liked`, print count.                                                                             |
| PATCH  | `/models/{publicId}`                  | `model:write`  | member | `updateModel`, `setModelTags` (tags as a set), creator. Sidecar sync as the UI does.                                                                     |
| DELETE | `/models/{publicId}`                  | `model:delete` | member | `removeModel` / `deleteModelFiles`; body `{ "deleteFiles": bool }`; read-only libraries can only exclude.                                                |
| POST   | `/models/{publicId}/collections/{id}` | `model:write`  | member | `addModelToCollection` (204). `DELETE` same path removes.                                                                                                |
| GET    | `/models/{publicId}/files`            | `model:read`   | viewer | File list with category, size, format, thumbnail URL.                                                                                                    |
| GET    | `/files/{fileId}/content`             | `model:read`   | viewer | `302` to X-Accel or presigned URL (§3.3).                                                                                                                |
| GET    | `/files/{fileId}/thumbnail`           | `model:read`   | viewer | `302` to the existing thumbnail route.                                                                                                                   |
| GET    | `/models/{publicId}/archive`          | `model:read`   | viewer | `302` to the worker ZIP endpoint for the whole model.                                                                                                    |
| POST   | `/uploads`                            | `model:upload` | member | Body `{ libraryId, folder?, filename, size }`. Returns `{ id, tusEndpoint, expiresAt }`. Client uploads with any tus client.                             |
| GET    | `/uploads/{id}`                       | `model:upload` | member | `uploading` → `processing` → `done` (with `modelPublicId`) or `failed`. Needs worker-side tracking (see Q7).                                             |
| POST   | `/imports`                            | `model:upload` | member | URL import (MakerWorld, Thingiverse …), the clipper's import endpoint generalised. `202`.                                                                |
| GET    | `/imports/{id}`                       | `model:upload` | member | Import status and resulting model.                                                                                                                       |

### 7.4 Creators, collections, tags, search

| Method | Path                | Scope        | Role   | Core / notes                                                                                                                           |
| ------ | ------------------- | ------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/creators`         | `model:read` | viewer | `listCreators`                                                                                                                         |
| GET    | `/creators/{id}`    | `model:read` | viewer | `creatorBySlug` (by ID in the API)                                                                                                     |
| GET    | `/collections`      | `model:read` | viewer | `listCollections`                                                                                                                      |
| GET    | `/collections/{id}` | `model:read` | viewer | `collectionBySlug`; members via `/models?collectionId=`                                                                                |
| GET    | `/tags`             | `model:read` | viewer | `listTags` (name, slug, colour, usage count)                                                                                           |
| GET    | `/search?q=`        | `model:read` | viewer | `searchModels`; `?mode=quick` uses `quickSearch` for type-ahead. Read `docs/search-notes.md` first: same operator semantics as the UI. |

Writes for collections, tags and creators already exist in `browse-service.ts`; they are cheap to expose and
are listed as v1.x candidates in §13 rather than v1 to keep v1 scoped to what was asked.

### 7.5 Likes

Likes are a per-user `liked` list (`list-service.ts`), so "edit" means like or unlike.

| Method | Path                      | Scope        | Role   | Core / notes                                 |
| ------ | ------------------------- | ------------ | ------ | -------------------------------------------- |
| GET    | `/me/likes`               | `model:read` | viewer | `listLiked`                                  |
| PUT    | `/models/{publicId}/like` | `like:write` | viewer | Idempotent like (`toggleLike` made explicit) |
| DELETE | `/models/{publicId}/like` | `like:write` | viewer | Idempotent unlike                            |

### 7.6 Print queue (print requests)

| Method | Path           | Scope         | Role    | Core / notes                                                                                                                                                                                        |
| ------ | -------------- | ------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/queue`       | `queue:read`  | viewer  | `listRequests`; filters `status`, `priority`, `requester`, `modelPublicId`, `dueBefore`.                                                                                                            |
| GET    | `/queue/stats` | `queue:read`  | viewer  | `queueStats`                                                                                                                                                                                        |
| GET    | `/queue/{id}`  | `queue:read`  | viewer  | `getRequest`                                                                                                                                                                                        |
| POST   | `/queue`       | `queue:write` | viewer  | `createRequest` / `createRequests` (array body). Anyone may ask, matching `request:create`.                                                                                                         |
| PATCH  | `/queue/{id}`  | `queue:write` | member* | `updateRequest`, `setRequestStatus`, `linkRequest` (one PATCH, fields routed to the right service). *A viewer may edit/cancel their own request if the service allows it today; confirm in phase 3. |
| DELETE | `/queue/{id}`  | `queue:write` | member* | `deleteRequest`                                                                                                                                                                                     |

### 7.7 Print history

| Method | Path            | Scope         | Role   | Core / notes                                                                                                                                     |
| ------ | --------------- | ------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/prints`       | `print:read`  | viewer | `listPrints`; filters `modelPublicId`, `status`, `printerId`, `since`, `until`.                                                                  |
| GET    | `/prints/stats` | `print:read`  | viewer | `printStats`                                                                                                                                     |
| GET    | `/prints/{id}`  | `print:read`  | viewer | Includes filament usage (`getPrintUsage`).                                                                                                       |
| POST   | `/prints`       | `print:write` | member | †`recordPrint` orchestration (lifted from `print-actions.ts`), including filament usage and stock (stock never below zero, per the current fix). |
| PATCH  | `/prints/{id}`  | `print:write` | member | `updatePrint` + `reconcilePrintUsage`                                                                                                            |
| DELETE | `/prints/{id}`  | `print:write` | member | `deletePrint` (restores spool stock as the UI does)                                                                                              |

### 7.8 Filaments

| Method | Path                        | Scope            | Role   | Core / notes                                                              |
| ------ | --------------------------- | ---------------- | ------ | ------------------------------------------------------------------------- |
| GET    | `/filaments`                | `filament:read`  | viewer | `listFilaments` (with spool totals)                                       |
| POST   | `/filaments`                | `filament:write` | member | `createFilament`                                                          |
| PATCH  | `/filaments/{id}`           | `filament:write` | member | `editFilament`                                                            |
| DELETE | `/filaments/{id}`           | `filament:write` | member | `archiveFilament` (archive, not hard delete: print history references it) |
| GET    | `/filaments/{id}/spools`    | `filament:read`  | viewer | `listSpools`                                                              |
| POST   | `/filaments/{id}/spools`    | `filament:write` | member | `createSpool`                                                             |
| PATCH  | `/spools/{id}`              | `filament:write` | member | `editSpool`                                                               |
| POST   | `/spools/{id}/measurements` | `filament:write` | member | `measureSpool` (weigh-in; e.g. a smart scale vendor)                      |
| DELETE | `/spools/{id}`              | `filament:write` | member | `archiveSpool`                                                            |
| GET    | `/spools/{id}/history`      | `filament:read`  | viewer | `spoolHistory` + `spoolPrints`                                            |
| GET    | `/filament-catalog?q=`      | `filament:read`  | viewer | Search the bundled Open Filament Database snapshot (read-only).           |

### 7.9 Printers

| Method | Path                  | Scope          | Role   | Core / notes                                                                                                                    |
| ------ | --------------------- | -------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/printers`           | `printer:read` | viewer | †`listPrintHosts`: id, name, protocol, accepted extensions. **Never** endpoint credentials.                                     |
| GET    | `/printers/{id}`      | `printer:read` | viewer | Same fields; optional `?probe=true` (member) runs `probeHost` for online status.                                                |
| POST   | `/printers/{id}/jobs` | `printer:send` | member | `sendToPrinter` with `{ fileId, startPrint?: bool }`; checks `canSendToPrinter` / `SENDABLE_EXTENSIONS`. `202`. Denied on demo. |

### 7.10 Library health

Distinct from the existing unauthenticated liveness check at `/api/health`, which stays as it is.

| Method | Path                 | Scope          | Role   | Core / notes                                                       |
| ------ | -------------------- | -------------- | ------ | ------------------------------------------------------------------ |
| GET    | `/problems`          | `health:read`  | member | `listProblems`; filters `libraryId`, `kind`, `severity`, `ignored` |
| GET    | `/problems/summary`  | `health:read`  | member | `problemSummary`                                                   |
| POST   | `/problems/ignore`   | `health:write` | member | `ignoreProblems` `{ ids }` or `ignoreKind` `{ kind, libraryId }`   |
| POST   | `/problems/unignore` | `health:write` | member | `unignoreProblems`                                                 |
| POST   | `/problems/resolve`  | `health:write` | member | `resolveProblems`                                                  |

### 7.11 Users and settings (admin)

| Method | Path              | Scope            | Role  | Core / notes                                                                                  |
| ------ | ----------------- | ---------------- | ----- | --------------------------------------------------------------------------------------------- |
| GET    | `/users`          | `user:read`      | admin | †`listUsers` (packages/auth): id, name, email, role, banned, createdAt, lastSeen.             |
| GET    | `/users/{id}`     | `user:read`      | admin | Same, single.                                                                                 |
| GET    | `/settings`       | `settings:read`  | admin | `getSettings`. Secrets inside settings (if any) are write-only and returned as `"set": true`. |
| PATCH  | `/settings`       | `settings:write` | admin | `updateSettings` (each key through `validate`). Honours `DEMO_LOCKED_SETTINGS`.               |
| DELETE | `/settings/{key}` | `settings:write` | admin | `resetSetting`                                                                                |

### 7.12 Diagnostics (admin)

| Method | Path            | Scope              | Role  | Core / notes                                                                                                                                                                   |
| ------ | --------------- | ------------------ | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/audit-events` | `diagnostics:read` | admin | `listAuditEvents`; filters `category`, `actorId`, `action`, `since`, `until`. `Accept: text/csv` returns `auditEventsToCsv` (replaces `/api/admin/audit/export` for machines). |
| GET    | `/logs`         | `diagnostics:read` | admin | `listLogs`; filters `process` (web/worker), `level`, `since`, `q`. Cursor-paginated.                                                                                           |
| GET    | `/debug-report` | `diagnostics:read` | admin | `collectDebugReport`, already redacted; `?format=markdown` returns `debugReportToMarkdown`.                                                                                    |

### 7.13 Webhooks (admin)

| Method | Path                                           | Scope            | Role  | Notes                                                                            |
| ------ | ---------------------------------------------- | ---------------- | ----- | -------------------------------------------------------------------------------- |
| GET    | `/webhooks`                                    | `webhook:manage` | admin | List subscriptions (secret never returned)                                       |
| POST   | `/webhooks`                                    | `webhook:manage` | admin | `{ url, events[], description? }`; response includes the signing secret **once** |
| GET    | `/webhooks/{id}`                               | `webhook:manage` | admin |                                                                                  |
| PATCH  | `/webhooks/{id}`                               | `webhook:manage` | admin | url, events, active                                                              |
| DELETE | `/webhooks/{id}`                               | `webhook:manage` | admin |                                                                                  |
| POST   | `/webhooks/{id}/rotate-secret`                 | `webhook:manage` | admin | Old secret stays valid 24 h (both signatures sent)                               |
| POST   | `/webhooks/{id}/ping`                          | `webhook:manage` | admin | Sends a `webhook.ping` event                                                     |
| GET    | `/webhooks/{id}/deliveries`                    | `webhook:manage` | admin | Recent attempts, status codes, errors                                            |
| POST   | `/webhooks/{id}/deliveries/{deliveryId}/retry` | `webhook:manage` | admin | Manual redelivery                                                                |
| GET    | `/webhook-events`                              | `webhook:manage` | admin | The event catalogue (names + schema refs)                                        |

---

## 8. OpenAPI and documentation

- `packages/api/src/contracts/*.ts` holds one contract per endpoint (§3.2). `packages/api/src/openapi.ts`
  turns the contract list into an OpenAPI 3.1 document using zod v4's `z.toJSONSchema`, with shared
  components (`Problem`, `Page<T>`, each resource), the `bearerAuth` security scheme, per-operation scopes
  (`x-required-scope`), and the webhook events in OpenAPI 3.1's top-level `webhooks` section.
- Served at `GET /api/v1/openapi.json` and committed as a generated file (`docs/api/openapi.json`) so changes
  show up in PR diffs; CI fails if the committed file is stale (same idea as `test:release` metadata checks).
- **Contract test**: every `route.ts` under `apps/web/app/api/v1` maps to exactly one contract and vice versa,
  so an endpoint can't ship undocumented.
- **Breaking-change guard**: CI compares the generated spec against the last released one and fails on removed
  paths/fields or narrowed types inside v1 (e.g. with `oasdiff`, run in a script, not a new CI job name).
- User-facing docs in the separate `printbench-docs` repo: getting a token, scopes, pagination, errors, uploads
  with tus (curl + JS + Python examples), webhook verification snippets, changelog. An interactive reference
  (Scalar or Redoc) can render from the published `openapi.json`.

---

## 9. Webhooks

### 9.1 Model

- Admin-only in v1 (Q4 discusses per-user webhooks). A subscription has a URL, a list of event types (or
  `*`), an encrypted signing secret (`packages/core/src/security/secret-box.ts`), active flag, and failure
  bookkeeping.
- Tables (generated migration): `webhooks`, `webhook_deliveries` (one row per event × webhook, with attempt
  count, next attempt time, last status/error, pruned after 30 days), and `domain_events` (the outbox).

### 9.2 Emitting events reliably (outbox)

Events must fire whether a change came from the UI, the API or the worker (a scan creates models in the
worker). So emission lives in `packages/core`: `emitEvent(tx, type, data)` inserts a row into `domain_events`
**in the same transaction** as the change. A worker job (`webhook.dispatch`, triggered by pg-boss and swept
every minute as a safety net) fans each event out to matching subscriptions as `webhook_deliveries` and
enqueues `webhook.deliver` jobs. Nothing is lost if the web process dies between commit and delivery, and no
event is sent for a change that rolled back. When no active webhook exists, `emitEvent` skips the insert
(cached check), so instances that don't use webhooks pay nothing.

### 9.3 Wire format: Standard Webhooks

Follow the open [Standard Webhooks](https://www.standardwebhooks.com) spec so vendors can verify with
off-the-shelf libraries:

- Headers: `webhook-id` (delivery-stable event id), `webhook-timestamp`, `webhook-signature`
  (`v1,<base64 HMAC-SHA256 of "id.timestamp.body">`), plus `user-agent: PrintBench/<version>`.
- Body:

  ```json
  {
    "type": "print.logged",
    "timestamp": "2026-12-08T14:03:11Z",
    "data": { "...": "the resource exactly as GET /api/v1/prints/{id} returns it" }
  }
  ```

  Payloads reuse the API's response schemas ("fat" events), so vendors use one set of types. Deleted
  resources carry `{ "id": … }` only.

### 9.4 Delivery

- `POST`, 10 s timeout, no redirects followed. Any 2xx is success.
- Retries with exponential backoff and jitter: ~1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h (7 attempts).
- A subscription that has failed every delivery for 3 days is auto-disabled, raises an admin notice, and
  writes an audit event.
- Ordering is not guaranteed (documented); `timestamp` and resource `updatedAt` let consumers discard stale
  events.

### 9.5 Event catalogue (v1)

| Area      | Events                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Models    | `model.created`, `model.updated`, `model.deleted`                                                                                                            |
| Uploads   | `upload.completed`, `upload.failed`, `import.completed`, `import.failed`                                                                                     |
| Libraries | `library.created`, `library.updated`, `library.removed`, `scan.completed`, `scan.failed`                                                                     |
| Queue     | `queue.created`, `queue.updated`, `queue.status_changed`, `queue.deleted`                                                                                    |
| Prints    | `print.logged`, `print.updated`, `print.deleted`, `printer.job_sent`, `printer.print_*` (Bambu Cloud: `started`, `paused`, `resumed`, `completed`, `failed`) |
| Filaments | `filament.created`, `filament.updated`, `filament.archived`, `spool.updated`, `spool.low` (below a threshold)                                                |
| Health    | `problem.detected`, `problem.resolved`                                                                                                                       |
| System    | `settings.updated`, `webhook.ping`                                                                                                                           |

Likes, users and audit events are deliberately not emitted: they are personal or sensitive, and the
subscription is instance-wide.

### 9.6 SSRF protection

- Disabled on demo instances (`webhook:manage` in `DEMO_DENIED`).
- URL must be `http(s)`. DNS is resolved at delivery time and the connection is pinned to the resolved
  address; link-local and cloud metadata ranges (`169.254.0.0/16`, `fd00:ec2::254`, etc.) are always blocked.
- Private ranges (LAN Home Assistant, n8n…) are allowed by default because PrintBench is self-hosted, behind an
  admin setting `webhookAllowPrivateNetworks` (default **true**; see Q8).
- Response bodies are read up to 4 KiB for the delivery log and otherwise discarded.

---

## 10. UI changes

- **Settings → API tokens** (replaces the clipper's "connection tokens" section in
  `app/(app)/settings/clipper-settings.tsx`): create (name, expiry within policy, preset or custom scopes),
  show-once dialog with copy button, list with last used time/IP and scopes, revoke. Clipper setup
  instructions point at the _Clipper_ preset.
- **Admin → API**: all tokens across users (revoke; flag tokens outside current policy), token policy
  settings, rate limit, CORS origins, link to `openapi.json` and docs.
- **Admin → Webhooks**: subscriptions, event picker, secret shown once, ping, delivery log with retry.
- Copy follows the existing tone (plain, explains consequences).

---

## 11. Clipper migration

1. Migration copies each `clipper_tokens` row into `api_tokens` with the same `token_hash`, `expires_at`,
   `user_id`, `name = label`, scopes `["library:read", "model:upload"]`, `created_via = "migration:clipper"`.
   Because lookup is by hash, existing `pb_clip_` tokens keep working with no user action.
2. The token parser accepts both `pb_pat_` and `pb_clip_` prefixes; new tokens are always `pb_pat_`.
3. `/api/v1/clipper/libraries`, `/imports` and `/imports/{id}` become thin aliases over the new handlers
   (`/libraries?acceptsUploads=true`, `/imports`), sending `Deprecation` and `Sunset` headers.
4. The extension is updated to the new endpoints and the new token page.
5. Aliases are removed after a stated window (proposal: two minor releases after v1 ships), announced in the
   release notes per `docs/releasing.md`. `clipper_tokens` is dropped in the same release as the migration,
   since its data has moved.
6. Scenario coverage: an existing clipper token still uploads after the upgrade (new scenario, §12).

---

## 12. Testing

Per `docs/testing.md`: every new test stands behind a scenario in `tests/scenarios/catalogue.json`, a bug or a
listed module contract, and tests are annotated (`// @covers`, `// @contract`). Proposed additions (to be
reviewed against the catalogue, not assumed):

| Scenario (proposed) | Title                                                                                 | Tier    |
| ------------------- | ------------------------------------------------------------------------------------- | ------- |
| API-001             | I create a token, use it, and it stops working the moment I revoke it or it expires   | pr      |
| API-002             | A token never lets an integration do more than my role allows, even with every scope  | pr      |
| API-003             | An integration uploads a model over the API and finds it in my library                | pr      |
| API-004             | My webhook receives a signed event when a print is logged, and is retried if I'm down | pr      |
| API-005             | My existing clipper token still works after upgrading                                 | pr      |
| API-006             | A vendor's generated client matches the published OpenAPI document                    | nightly |

Module contracts:

- **Scope × role × route matrix** (unit): generated from the contract list; asserts for every route and every
  role/scope combination whether the call is allowed. This is the main guard against privilege bugs and it
  updates itself when routes are added.
- **Contract ↔ route files** (unit): §8.
- **Serialisation whitelist** (unit): secrets never appear in any response schema.
- **Webhook signing** (unit): verified with an independent Standard Webhooks implementation's test vectors.
- **Outbox** (integration, tagged `integration`): events are emitted on commit and not on rollback.
- Lifting refactors in phase 0 are covered by the existing tests; they should not need new ones.

`verify:smoke` gains one API step (create token via UI, call `/me`). `npm run test:guard` must show nothing
loosened.

---

## 13. Delivery phases

Each phase is one or more PRs, one subject each (per `CLAUDE.md`). Endpoints are marked
`x-stability: beta` in the spec until phase 5 lands; **v1 is declared stable when phases 1 to 6 are merged**.

### Phase 0: lift logic out of the web tier (no behaviour change)

_Status 2026-12-08: done on branch `refactor/api-phase0-lift-services`. Also lifted: the queue ownership rule (`request-access.ts`), slicer settings and links (`slicer-file-service.ts`), print form normalisation (`print-input.ts`)._

Server actions and the API must share code, and `CLAUDE.md` forbids domain rules in `apps/web`.

| From                                                                                   | To (`packages/core` unless noted)                                                                                                                       |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/(app)/models/page.tsx`, `models/[publicId]/page.tsx` queries                      | `model-query-service.ts`: `listModels`, `getModel`                                                                                                      |
| `app/(app)/admin/libraries/actions.ts` (678 lines)                                     | `library-service.ts`: `listLibraries`, `createLibrary`, `updateLibrary`, schedule, watch, `triggerScan`                                                 |
| `app/(app)/upload/actions.ts`                                                          | `upload-service.ts`: ticket signing/verifying + `listUploadTargets` (binding the user id into the ticket is a behaviour change, so it moves to phase 3) |
| `app/(app)/models/[publicId]/print-actions.ts` (432 lines)                             | `print-service.ts`: `recordPrint` orchestration                                                                                                         |
| `app/(app)/queue/actions.ts`                                                           | `request-service.ts` (orchestration only; most logic is already there)                                                                                  |
| `app/(app)/models/[publicId]/send-actions.ts`, `admin/printers/actions.ts` (read side) | `print-hosts.ts`: `listPrintHosts`, send orchestration                                                                                                  |
| user listing                                                                           | `packages/auth`: `listUsers`                                                                                                                            |
| `apps/web/lib/clipper-tokens.ts`                                                       | `packages/auth/src/api-tokens.ts`                                                                                                                       |

### Phase 1: foundations

`packages/api` (conventions, errors, pagination, scope list, contract type, OpenAPI builder);
`api_tokens` table + clipper migration; new policy actions; token settings; `apiRoute` wrapper with rate
limiting, audit, redaction; `proxy.ts` exemption; Settings → API tokens UI; `/me`, `/me/tokens`,
`/system/info`, `/openapi.json`; contract and matrix tests.

_Status 2026-12-08: done on branch `feat/api-phase1-foundations`. Notes:_

- _No `proxy.ts` exemption was needed: apps/web has no proxy, and `/api/v1` routes authenticate
  themselves through `apiRoute`._
- _Clipper tokens are rows in `api_tokens` (scopes `library:read` + `model:upload`). They keep the
  `pb_clip_` prefix because the released extension checks for it. Migrations 0027–0029 create the
  table, copy the old rows across and drop `clipper_tokens`. A suspended owner still gets 403 on the
  clipper routes, as before. On `/api/v1` they get 401, the same answer as an unknown token._
- _Tests: `packages/api/src/contracts.test.ts` (scope × role × contract matrix, OpenAPI shape),
  `apps/web/lib/api/routes.test.ts` (every contract has a route file bound through `apiRoute`, and
  vice versa), `apps/web/lib/api/handler.test.ts` (token lifecycle and enforcement against
  Postgres). New catalogue entries: API-001, API-002 and the contract `api/contracts`. Editing the
  catalogue needs the maintainer's `test-policy` label._
- _CORS is not handled yet; add it when a browser-based client needs it._

### Phase 2: read endpoints

Libraries, models, files (redirects), creators, collections, tags, search, likes (read), queue, prints,
filaments, spools, filament catalogue, printers.

_Status 2026-12-08: done on branch `feat/api-phase2-reads` (stacked on phase 1). 29 read routes. Where it
differs from §5 and §7:_

- _**Page size:** the maximum is 100, not 200. The core list queries already cap at 200 and each page
  asks for one row more than it returns, so 200 would hide the last page. `/system/info` reports the
  limit._
- _**Cursors:**_
  - _Models, prints and likes use keyset cursors on their sort order with the id as tie-breaker.
    Timestamps are compared at millisecond precision, because Postgres keeps microseconds and a cursor
    cannot._
  - _Creators, collections, tags, filaments, printers and libraries are paged by (name, id) in memory._
  - _Search, the filament catalogue and the queue use position cursors, because their order is rank or
    urgency and shifts anyway. They are still opaque, so they can move to keysets later._
- _**Search:** type-ahead is its own route, `/search/quick`, not `?mode=quick`, because its response
  has a different shape._
- _**Files:**_
  - _`/files/{id}/content` and `/models/{publicId}/archive` answer 302 with a 10-minute signed link.
    A redirect to the session-authenticated routes would have failed for token clients._
  - _`/files/{id}/thumbnail` serves the image itself, through the helper the UI route now shares._
  - _The links are minted in core (`download-links.ts`) for both the UI and the API._
- _**Library configuration** (path, bucket, schedule, last scan) needs an admin and a token holding
  `library:write`, so a read-only token handed to a dashboard never shows filesystem paths._
- _**Moved to Phase 3:** `GET /libraries/{id}/scans`, `GET /scans/{id}` and the printer `?probe=true`
  check. They belong with the writes that start a scan or a send._
- _**Not done:** the `/models` filters `liked`, `printed` and `updatedSince`. Use `/me/likes` and
  `/search?neverPrinted=true` instead._
- _**Tests:**_
  - _A secrets whitelist over every response schema, in `contracts.test.ts`._
  - _Library configuration visibility, in `handler.test.ts` (API-002)._
  - _`lib/api/pagination.test.ts`, a new module contract `api/pagination`. It walks each keyset list one
    row at a time, including rows a microsecond apart and a model inserted mid-walk. It fails without
    the millisecond truncation._

### Phase 3: write endpoints

Libraries (create/edit/remove/scan), model edit/delete, uploads (tus tickets + status tracking), imports,
likes, queue, prints, filaments/spools, printer jobs; `Idempotency-Key` support.

_Status 2026-12-08: done on branch `feat/api-phase3-writes` (stacked on phase 2). 33 write and status
routes, 67 operations in all. Where it differs from §5–§7:_

- _**Idempotency:**_
  - _Keys belong to a token, not a user, so two integrations cannot collide._
  - _A key is claimed before the work runs, so a racing repeat gets 409 `idempotency_in_progress`
    rather than running twice. The same key with a different request gets 422
    `idempotency_key_reused`. A failed call releases its key._
  - _Repeats carry `Idempotent-Replayed: true`. The worker prunes keys nightly._
- _**Uploads:**_
  - _The ticket signs the upload record's id (`upload:<libraryId>:<uploadId>:<expires>`), not the
    user id. The record already names the user, and the worker files the upload at the record's
    path, whatever the tus metadata says. One ticket takes one file._
  - _The path is checked when the ticket is asked for, with the worker's rules (now in core)._
  - _"Done" is not stored: it is when a scan has indexed a model at the stored path. `api_uploads`
    is the Q7 tracking table._
  - _The ticket URL field is `uploadUrl`; the secrets whitelist rightly refuses anything named
    `…Endpoint`._
- _**Shapes:**_
  - _`POST /queue` takes one request per call, not an array, so a retry with a key means one thing._
  - _`DELETE /models/{publicId}` takes `?deleteFiles=true` rather than a body._
  - _Collection membership is `PUT`/`DELETE /models/{publicId}/collections/{id}`: an idempotent set._
  - _`DELETE /libraries/{id}` also offers `forget`, which the UI has. It answers 202 with
    `{ queued }`._
  - _Printer jobs answer 201 once the printer has the file. The send is synchronous today, as in the
    UI._
- _**Scans:**_
  - _`POST /libraries/{id}/scans` points `Location` at the library's scan list, because the run row
    is made by the worker when the job starts._
  - _`force` and `restoreSidecars` also need `library:write` on the token._
  - _Scan errors are reported as a count only: the details carry file paths._
- _**Printers:** the online check is `GET /printers/{id}/status` (scope `printer:send`), not
  `?probe=true`. It needs a different permission from reading the printer, and it never passes on
  the printer's error text, which can name its address. The probe now lives in core
  (`probePrinter`), and the admin page uses it too._
- _**Removal preview:** the file count is opt-in (`?countFiles=true`) because it walks the
  library._
- _**Audit:** new actions `filament.*`, `spool.*` and `model.uploaded`. Filament changes made in the
  UI are still not audited; that is a separate change. Likes and collection membership are not
  audited, as in the UI._
- _**Not done:** a catalogue scenario for an end-to-end API upload (proposed API-003). It needs the
  maintainer's `test-policy` label, so the upload path is covered by a ticket-binding unit test and
  a manual run instead._
- _**Tests:**_
  - _`lib/api/writes.test.ts` (API-002 and `api/contracts`): idempotent replay, key reuse, key
    release and per-token keys; PATCH merge semantics; the queue's viewer and member rules; and
    `force` needing `library:write`. The replay tests fail with idempotency switched off._
  - _`upload.test.ts`: a ticket is bound to its upload record._

### Phase 4: admin endpoints

Users (read), settings, health problems, audit events, logs, debug report; Admin → API page.

_Status 2026-12-08: done on branch `feat/api-phase4-admin` (stacked on phase 3). 13 routes, so 80
operations in all. Where it differs from §7.10–7.12:_

- _`lastSeenAt` on users is the latest session activity or token use still on record. Sessions are
  deleted when they end, so it means "seen at least this recently", not a full history._
- _`POST /problems/ignore` with `{ kind }` covers every library. The core `ignoreKind` has no
  `libraryId`, and the health page does the same._
- _Audit events are keyset-paginated on (time to the millisecond, id). The request address is named
  `fromAddress`, because the contract test forbids field names ending in `ip`. CSV comes from
  `?format=csv`, not `Accept: text/csv`, so a link or `curl -o` works without headers. It is capped
  at 5,000 rows like the admin export, and audited as `diagnostics.exported`. `since` filters only
  audit events; logs take the cursor, `process`, `level` and `q`._
- _Settings: the contract checks types and ranges for the OpenAPI document, but the core's
  `validate` stays the authority. A PATCH in demo mode silently skips the locked keys, as the
  admin page does. A PATCH or reset clears the API's 30-second settings cache, so a new rate limit
  applies at once. No setting is secret today, so there is no `"set": true` form yet._
- _Admin → API (`/admin/api`, `user:manage`) lists every live token with its owner, last use and
  address. It flags tokens the current policy would not allow (never expires, lives too long,
  scopes beyond a demoted owner's role) and lets an admin revoke any token, audited as
  `token.revoked` with the owner. It shows the policy and links to System settings and
  `openapi.json`._
- _A bug found in the live run: `lastSeenAt` subqueries compared against an unqualified `"id"`.
  Fixed, and `writes.test.ts` now lists users, a test seen to fail without the fix._
- _CORS is still deferred (no `apiCorsOrigins` setting)._

### Phase 5: webhooks

Outbox + `emitEvent` calls across core services, dispatcher and delivery jobs in the worker, SSRF guard,
webhook endpoints, Admin → Webhooks UI, delivery pruning.

_Status 2026-12-08: done on branch `feat/api-phase5-webhooks` (stacked on phase 4). New tables
`webhooks`, `domain_events` and `webhook_deliveries` (migration 0031). Ten routes:
`/webhooks` CRUD, `/ping`, `/deliveries` (keyset), `/deliveries/{id}/retry` and
`/webhook-events`. Where it differs from §8:_

- _Events are thin: `data` carries the resource id, an `href` to fetch it from the API and a few
  identifying fields, not the full resource. Core cannot build API response shapes without a
  package cycle (`@pb/api` depends on `@pb/core`). Thin events are also never stale when a retry
  arrives hours later._
- _Delivery does not use pg-boss jobs. `webhook_deliveries` is the queue: the worker claims due
  rows with `FOR UPDATE SKIP LOCKED` and a two-minute lease, woken by `LISTEN pb_webhooks`
  (`emitEvent` sends `pg_notify`) and a 30-second sweep. Retries after 1 min, 5 min, 30 min, 2 h,
  6 h, 12 h and 24 h (±10%): 8 attempts over about two days. A webhook whose every delivery has
  failed for three days is switched off with a reason, audited as `webhook.disabled`._
- _Signing secrets never appear in an API response, because the contract test forbids
  `secret` fields. An admin sees the secret once on creation, reveals it later and rotates it in
  Admin → Webhooks. There is no rotate-secret endpoint. During a rotation both signatures are sent
  for 24 hours._
- _The health page reports `problems.changed` (one event per check, with counts) instead of
  `problem.detected` and `problem.resolved`. `spool.low` fires when a spool's stock crosses its
  own `lowStockG` downwards._
- _`emitEvent` stores nothing when no active webhook wants that type. Each process caches which
  types are wanted for 30 seconds, so a webhook added in the web process can miss up to 30 seconds
  of the worker's events (scans, imports)._
- _A library that is forgotten emits `library.removed` but no `model.deleted` per model, because
  the models stay until the removal finishes. Pruned missing models do emit `model.deleted` with
  `reason: "missing"`._
- _SSRF: link-local, cloud metadata, multicast and reserved addresses are always refused,
  IPv4-mapped forms included. Private ranges follow the new `webhookAllowPrivateNetworks` setting
  (default on, for Home Assistant and n8n). DNS is resolved and checked when the request is sent,
  and the connection goes to the checked address. There are no redirects, a 10-second timeout and
  a 4 KiB cap on the stored response._
- _Events and their deliveries are pruned after 30 days in the nightly maintenance job._
- _A new scenario, API-004, is in `tests/scenarios/catalogue.json`. It needs the maintainer's
  `test-policy` label. Behind it, `apps/worker/src/webhooks/sender.test.ts` checks signing, retry,
  auto-disable and the private-network guard against a real local receiver. The Standard Webhooks
  reference vector is in `security.test.ts`._
- _Live run: a webhook added in the UI received a ping. A `*` webhook added over the API received
  `library.created`, `model.created` ×2, `scan.completed`, `problems.changed`, `webhook.ping` and
  `print.logged`. A retry redelivered with the same `webhook-id`, and all 10 received signatures
  verified. Metadata addresses, including `::ffff:169.254.169.254`, were refused with 422, and no
  response carried a secret._

### Phase 6: clipper switch-over and docs

Clipper aliases with deprecation headers, extension update, docs site pages, release notes, stale-spec and
breaking-change checks in CI.

_Status 2026-12-08: done on branch `feat/api-phase6-clipper-docs` (stacked on phase 5), with
the docs site pages on `docs/public-api` in `printbench-docs`. Where it differs from §8 and §11:_

- _The clipper routes keep their own response shapes, because the released extension reads
  `{ libraries }`, `publicId` and `{ error }`. They call the same core functions as the new
  routes, so they are thin already. Every answer carries `Deprecation`, `Sunset` and a
  `Link` to https://docs.printbench.app/api/clipper._
- _The sunset is a date, 30 June 2027, not "two minor releases" (Q10). Releases ship days apart
  and the extension is installed by hand from a release asset, so two releases would be about a
  week. Change `CLIPPER_DEPRECATION` in `apps/web/lib/clipper-api.ts` and the docs page together
  if the maintainer wants another date._
- _The extension now calls `/libraries?acceptsUploads=true` (every page), `/imports` and
  `/imports/{id}`. A 404 that is not a problem document means a server from before the API, so it
  falls back to the clipper routes. It accepts `pb_pat_` tokens as well as `pb_clip_`. Account
  settings still makes `pb_clip_` tokens in the clipper section, because extensions already
  installed only accept that prefix._
- _`acceptsUploads` lists a library with scanning switched off, which the clipper route did not.
  An import into one is refused with "That library needs working storage and scanning enabled",
  and the extension shows that message._
- _The OpenAPI document is committed at `docs/api/openapi.json` (`npm run api:openapi`).
  `docs/api/openapi.baseline.json` is the document clients were last promised; a release step
  (`npm run api:openapi -- --release`) refreshes it and refuses if that would break a client.
  The stale check and the breaking-change check are tests in `packages/api/src/contracts.test.ts`,
  so CI needed no workflow change and no `oasdiff` binary. `breakingChanges()` in
  `packages/api/src/openapi-diff.ts` flags removed operations, parameters and fields, a changed
  scope or success status, new required inputs, narrowed request enums and changed types. It
  allows anything added. The baseline is the unreleased v1 for now, so an intentional pre-release
  break means refreshing the baseline in the same pull request._
- _Webhook payloads: `import.completed` and the `print.*` events now name the model by
  `modelPublicId` and `modelHref`, not the internal row id the API never accepts._
- _A phase 5 bug: portable backups copied `webhooks.secret`, which is encrypted under the
  instance's own secret, so a restore elsewhere would have kept webhooks that could never sign.
  The backup guard looked for columns named `encrypted` or `credentials` and missed it.
  `webhooks`, `webhook_deliveries` and `domain_events` are now left out of backups, like API
  tokens: restored pending deliveries would also have been sent again. The guard in
  `backup.test.ts` now also matches `secret` in any table that is backed up, and was seen to fail
  without the fix. Carrying webhook secrets re-encrypted, as S3 keys are, would need the column
  renamed and made nullable; left for later if re-adding webhooks after a restore proves a
  nuisance._
- _Docs site (`printbench-docs`): a new API section covering the overview, tokens and scopes,
  requests and responses, endpoints, uploads (curl, JS and Python with tus), webhooks
  (verification in Node and Python), errors, clipper routes and the changelog. Every error code
  has a page at `/api/errors/<code>`, where problem `type` URLs point; they are generated from
  `docs/api/errors/codes.mjs`, which must follow `ERROR_CODES`. It also links the API from the
  account, imports, settings, admin and HTTP reference pages, and syncs the releasing change.
  No interactive reference (Scalar or Redoc) yet: the pages point at `openapi.json`._
- _Scenario API-005 is new in the catalogue and needs the maintainer's `test-policy` label. Behind
  it, `apps/web/lib/api/handler.test.ts` (no mocks) uses a token shaped as migration 0028 wrote
  it to list upload targets and get an upload ticket, and is refused anything more.
  `clipper.test.ts` checks the old routes' deprecation headers and the new import routes._
- _The test guard also flags `.github/workflows/gitlab-mirror.yml`. That is commit `ca1f98c`,
  which has been on this branch stack since phase 1, not a phase 6 change._
- _Release note, for the release that ships the API (draft):_

  > **A public REST API.** Scripts, home automation and other apps can now use PrintBench
  > through `/api/v1`, with personal API tokens made in Account settings, scoped to what each
  > app needs. Admins set the token policy and see every token in Manage → API, and can send
  > signed webhooks to Home Assistant, n8n and the like from Manage → Webhooks. See
  > https://docs.printbench.app/api/.
  >
  > **Browser clipper.** Update the extension: the new version uses the API. The clipper's old
  > routes still work, and say so in `Deprecation` and `Sunset` headers, until 30 June 2027.
  > Existing connection tokens keep working.
  >
  > _Upgrade notes:_ migrations add API tokens (existing clipper tokens are moved into them),
  > idempotency keys, uploads and webhook tables. No action is needed. Portable backups do not
  > include API tokens or webhooks: after a restore, make new tokens and add webhooks again.

### v1.x candidates (not in v1)

Collections/tags/creators writes (already in `browse-service.ts`), lists, notes, photos, public shares,
bulk model edit (`bulkUpdateModels`), exclusions, service accounts, OAuth 2.0, per-user webhooks, print-host
administration, user management, backups.

---

## 14. Open questions for review

| #   | Question                                                                                                                                                                                                                                                                                                                                     | Default if unanswered                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Q1  | Should `/api/v1` also accept the browser session cookie (so same-origin tools or a future UI could use it)? That needs CSRF protection (Origin check + custom header) for cookie-authenticated mutations.                                                                                                                                    | Tokens only in v1                                 |
| Q2  | Who may **view** library health? Today the health page sits under Admin, but resolving problems is a member action.                                                                                                                                                                                                                          | New `health:view` action at member                |
| Q3  | ~~Can a viewer edit or cancel their own queue request?~~ **Answered in phase 0:** yes. The author may edit, relink or cancel their own request; starting or finishing one needs `request:manage`. The rule now lives in `packages/core/src/services/request-access.ts`, so the API inherits it.                                              | Settled                                           |
| Q4  | Webhooks admin-only, or should members subscribe to events they can see (filtered per subscriber at delivery)?                                                                                                                                                                                                                               | Admin-only in v1                                  |
| Q5  | Demo instance: refuse the API entirely, or offer a read-only API so vendors can try it?                                                                                                                                                                                                                                                      | Refuse (as the clipper does)                      |
| Q6  | In-memory rate limiting assumes one web process. Is any supported deployment running several web replicas?                                                                                                                                                                                                                                   | In-memory; Postgres-backed if yes                 |
| Q7  | Upload status: the worker currently moves a finished tus upload into the library and triggers a scan, with no record linking the upload to the model it became. Add an `uploads` table in the worker to track it, or have `/uploads/{id}` report only "stored" and let clients find the model via `model.created` / `/models?updatedSince=`? | Add a small `uploads` tracking table              |
| Q8  | Allow webhooks to private network addresses by default?                                                                                                                                                                                                                                                                                      | Yes (self-hosted), metadata ranges always blocked |
| Q9  | Default rate limit (600/min per token): too generous or too tight for print-farm dashboards that poll?                                                                                                                                                                                                                                       | 600/min, admin-tunable                            |
| Q10 | Clipper alias removal window                                                                                                                                                                                                                                                                                                                 | Two minor releases after v1                       |

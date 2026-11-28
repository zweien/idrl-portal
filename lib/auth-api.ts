import { NextResponse } from 'next/server'
import { getSession, isAuthenticated, isAdmin, type SessionData } from '@/lib/session'
import { prisma } from '@/lib/db'
import { hashApiKey } from '@/lib/crypto'
import { checkRateLimit, RATE_LIMIT_DEFAULT } from '@/lib/rate-limit'
import type { ApiScope } from '@/lib/types'

/**
 * Resolve the current session and, for human (cookie) sessions, re-fetch the
 * User row to enforce the soft ban, session revocation AND the current role:
 *   - a user whose `disabledAt` is set cannot use protected APIs even if their
 *     session cookie hasn't expired (7-day TTL);
 *   - a cookie signed before `sessionsValidAfter` was stamped (logout / forced
 *     logout) is refused, wherever that copy of it lives;
 *   - the returned session's `role` reflects the DB's current value, so a user
 *     demoted (or promoted) by another admin is authorized by their LIVE role,
 *     not the stale value baked into the cookie at login.
 *
 * API-key sessions (userId `apikey:...`) are not backed by a User row and skip
 * this check. Returns a (possibly role-refreshed) session, or a 401 when
 * unauthenticated/banned/revoked.
 */
async function resolveSession(): Promise<SessionData | NextResponse> {
  const session = await getSession()
  if (!isAuthenticated(session)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  // API-key synthetic sessions are not banned-via-User; let them through.
  if (session.userId && !session.userId.startsWith('apikey:')) {
    const user = await prisma.user.findUnique({
      where: { id: session.userId },
      select: { role: true, disabledAt: true, sessionsValidAfter: true },
    })
    if (!user) {
      // The session's userId no longer exists — reachable when a backup
      // restore removed the row (deleted/recreated account, or a snapshot
      // from before the account existed). Reject instead of falling back to
      // the cookie role: that fallback would let a restore resurrect a
      // since-demoted/banned principal's stale cookie privileges. The next
      // login re-creates the account through the SSO callbacks, which
      // resolve the reconciled (provider, externalId) row and its
      // lifecycle state.
      return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
    }
    if (user.disabledAt) {
      // Banned mid-session — reject. We re-check disabledAt on every call, so
      // leaving the cookie in place is harmless (subsequent calls re-fetch and
      // reject again). Destroying it would need a real session object; skip to
      // keep this path cheap and avoid a second getSession round-trip.
      return NextResponse.json({ error: 'disabled' }, { status: 401 })
    }
    // Revoked before this cookie was signed. A cookie with no issuedAt is
    // older than the field itself → treated as the oldest possible, i.e.
    // refused whenever a revocation is on record (fail closed).
    if (user.sessionsValidAfter && (session.issuedAt ?? 0) <= user.sessionsValidAfter.getTime()) {
      return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
    }
    // Authorize by the live role. If the DB role differs from the cookie
    // (another admin demoted/promoted this user), use the DB value so
    // requireAdmin/isAdmin see the current privilege, not a stale cookie.
    if (user.role === 'admin' || user.role === 'member') {
      if (user.role !== session.role) return { ...session, role: user.role }
    }
    // An unrecognized role value (future schema drift) keeps the cookie role.
  }
  return session
}

/**
 * Require an authenticated session. Returns the session on success, or a 401
 * NextResponse when no user is logged in (or the user has been banned).
 * Callers must check the return type:
 *   const auth = await requireUser()
 *   if (auth instanceof NextResponse) return auth
 */
export async function requireUser(): Promise<SessionData | NextResponse> {
  return resolveSession()
}

/**
 * Require an admin session. Returns the session on success, or:
 *   - 401 when no user is logged in (or the user has been banned)
 *   - 403 when logged in but not admin
 */
export async function requireAdmin(): Promise<SessionData | NextResponse> {
  const session = await resolveSession()
  if (session instanceof NextResponse) return session
  if (!isAdmin(session)) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  }
  return session
}

/**
 * Invalidate every session of `userId`, including copies that were stolen and
 * never logged out. Cookies are stateless (sealed, never stored server-side),
 * so the one revocation point is this per-user timestamp: resolveSession
 * refuses any cookie whose issuedAt is at or before it. updateMany (not
 * update) so a row that has since disappeared — a restore can remove it —
 * does not turn a logout into a 500.
 */
export async function revokeAllSessions(userId: string): Promise<void> {
  await prisma.user.updateMany({
    where: { id: userId },
    data: { sessionsValidAfter: new Date() },
  })
}

type ApiKeyResolve =
  | { ok: true; id: string; admin: boolean }
  | { rateLimited: true; retryAfter: number }
  | null

/**
 * Resolve a Bearer API key from the Authorization header.
 * - returns `{ ok, id, admin }` when a valid, in-scope, under-limit key is
 *   present; `admin` is true when the key carries the `admin` scope
 * - returns `{ rateLimited, retryAfter }` when the key has exceeded its rate
 *   limit (caller surfaces a 429 with Retry-After)
 * - returns null when no valid key is present (no header, unknown, revoked, or
 *   no scope match) — caller then falls back to session auth
 *
 * Revoked keys and keys lacking any of the requested scopes are rejected.
 * Updates lastUsedAt on a successful (under-limit) resolution.
 */
async function resolveApiKey(req: Request, scopes: ApiScope[]): Promise<ApiKeyResolve> {
  const authHeader = req.headers.get('authorization')
  if (!authHeader?.startsWith('Bearer ')) return null
  const plaintext = authHeader.slice('Bearer '.length).trim()
  if (!plaintext) return null

  const keyHash = hashApiKey(plaintext)
  const row = await prisma.apiKey.findUnique({
    where: { keyHash },
  })
  // Unknown key, or revoked → treat as no valid key.
  if (!row || row.revokedAt) return null

  let keyScopes: string[] = []
  try {
    keyScopes = JSON.parse(row.scopes) as string[]
  } catch {
    return null
  }
  if (!scopes.some(s => keyScopes.includes(s))) return null

  // Rate limit before counting as a use. A limited key gets a 429, not a write.
  // Resolved limit: per-key override, else the global default.
  const limit = row.rateLimitPerMin ?? RATE_LIMIT_DEFAULT
  const rl = await checkRateLimit(row.id, limit)
  if (!rl.allowed) {
    return { rateLimited: true, retryAfter: rl.retryAfter }
  }

  // Fire-and-forget lastUsedAt update.
  await prisma.apiKey.update({
    where: { id: row.id },
    data: { lastUsedAt: new Date() },
  })
  return { ok: true, id: row.id, admin: keyScopes.includes('admin') }
}

/**
 * Require either (a) an admin session, OR (b) a valid Bearer API key whose
 * scopes include `scope`. Admin sessions always pass regardless of scope.
 * Used by sync/publish endpoints that are triggered both from the admin UI
 * (session) and from external schedulers/scripts (API key).
 *
 *   const auth = await requireScope(req, 'sync:attendance')
 *   if (auth instanceof NextResponse) return auth
 */
export async function requireScope(
  req: Request,
  scope: ApiScope | ApiScope[],
): Promise<SessionData | NextResponse> {
  // Try API key first (machine-to-machine). 传入数组 = 任一 scope 即可通过
  //（如上传接口同时接受 news:publish 与 admin）。
  const apiKey = await resolveApiKey(req, Array.isArray(scope) ? scope : [scope])
  if (apiKey) {
    if ('rateLimited' in apiKey) {
      return NextResponse.json(
        { error: 'rate limit exceeded' },
        { status: 429, headers: { 'Retry-After': String(apiKey.retryAfter) } },
      )
    }
    // Return a synthetic admin-equivalent session so route handlers can treat
    // authenticated API-key callers uniformly with admin session callers.
    // provider is widened via `unknown` since 'apikey' isn't in AuthProvider.
    return { userId: `apikey:${apiKey.id}`, provider: 'apikey', role: 'admin' } as unknown as SessionData
  }
  // Fall back to admin session (human via admin UI).
  return requireAdmin()
}

/**
 * Require either (a) any authenticated session, OR (b) a valid Bearer API key
 * whose scopes include `scope`. Used by read endpoints (news/resource) so that
 * machine readers with a `news:read` / `resource:read` key can access them,
 * while ordinary users still authenticate via their session cookie.
 *
 * IMPORTANT: read-scope API keys authenticate as a NON-admin identity
 * (role: 'member'), so the route's role-based filtering (drafts hidden,
 * admin-only resources hidden) still applies to them. Only requireScope()
 * (sync/publish, which gates admin-only writes) grants an admin-equivalent
 * synthetic session.
 */
export async function requireUserOrScope(
  req: Request,
  scope: ApiScope,
): Promise<SessionData | NextResponse> {
  const apiKey = await resolveApiKey(req, [scope])
  if (apiKey) {
    if ('rateLimited' in apiKey) {
      return NextResponse.json(
        { error: 'rate limit exceeded' },
        { status: 429, headers: { 'Retry-After': String(apiKey.retryAfter) } },
      )
    }
    return { userId: `apikey:${apiKey.id}`, provider: 'apikey', role: 'member' } as unknown as SessionData
  }
  return requireUser()
}

/**
 * Require either (a) any authenticated session, OR (b) a valid Bearer API key
 * carrying at least one of `scopes`. Unlike requireUserOrScope, a key with the
 * `admin` scope authenticates as an ADMIN identity, so the route's admin-only
 * branches (draft visibility, non-self attendance queries, …) apply to it.
 * Keys without `admin` authenticate as member (existing behavior).
 */
export async function requireUserOrScopeAny(
  req: Request,
  scopes: ApiScope[],
): Promise<SessionData | NextResponse> {
  const apiKey = await resolveApiKey(req, scopes)
  if (apiKey) {
    if ('rateLimited' in apiKey) {
      return NextResponse.json(
        { error: 'rate limit exceeded' },
        { status: 429, headers: { 'Retry-After': String(apiKey.retryAfter) } },
      )
    }
    return { userId: `apikey:${apiKey.id}`, provider: 'apikey', role: apiKey.admin ? 'admin' : 'member' } as unknown as SessionData
  }
  return requireUser()
}

/**
 * Require either (a) an admin session, OR (b) a valid Bearer API key carrying
 * at least one of `scopes` (authenticated as admin). Used by admin-only reads
 * (sync/audit logs) so a management key can inspect them.
 */
export async function requireAdminOrScope(
  req: Request,
  scopes: ApiScope[],
): Promise<SessionData | NextResponse> {
  const apiKey = await resolveApiKey(req, scopes)
  if (apiKey) {
    if ('rateLimited' in apiKey) {
      return NextResponse.json(
        { error: 'rate limit exceeded' },
        { status: 429, headers: { 'Retry-After': String(apiKey.retryAfter) } },
      )
    }
    return { userId: `apikey:${apiKey.id}`, provider: 'apikey', role: 'admin' } as unknown as SessionData
  }
  return requireAdmin()
}

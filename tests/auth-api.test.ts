import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SessionData } from '@/lib/session'

// Mock getSession so the auth helpers don't touch next/headers or a cookie.
// The mock is configured per-test via mockGetSession.
const mockGetSession = vi.fn()
vi.mock('@/lib/session', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
  isAuthenticated: (s: { userId?: string }) => Boolean(s?.userId),
  isAdmin: (s: { userId?: string; role?: string }) =>
    s?.role === 'admin' && Boolean(s?.userId),
}))

// Mock the User lookup resolveSession does to enforce bans, and the stamp
// revokeAllSessions writes. Default: not banned.
const mockUserFindUnique = vi.fn()
const mockUserUpdateMany = vi.fn()
vi.mock('@/lib/db', () => ({
  prisma: {
    user: {
      findUnique: (...a: unknown[]) => mockUserFindUnique(...a),
      updateMany: (...a: unknown[]) => mockUserUpdateMany(...a),
    },
  },
}))

// Import AFTER the mock is registered.
const { requireUser, requireAdmin, revokeAllSessions } = await import('@/lib/auth-api')

beforeEach(() => {
  mockGetSession.mockReset()
  mockUserFindUnique.mockReset()
  mockUserUpdateMany.mockReset()
  // Default: an authenticated session's user is not banned.
  mockUserFindUnique.mockResolvedValue({ disabledAt: null })
})

describe('requireUser', () => {
  it('returns 401 when there is no session', async () => {
    mockGetSession.mockResolvedValue({})
    const res = await requireUser()
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(401)
  })

  it('returns the session when authenticated', async () => {
    const session = { userId: 'u1', provider: 'local', role: 'member' }
    mockGetSession.mockResolvedValue(session)
    const res = await requireUser()
    expect(res).toEqual(session)
  })

  it('admits a member (admin-only check is requireAdmin, not requireUser)', async () => {
    const session = { userId: 'u1', provider: 'local', role: 'member' }
    mockGetSession.mockResolvedValue(session)
    const res = await requireUser()
    expect(res).toEqual(session)
  })
})

describe('requireAdmin', () => {
  it('returns 401 when there is no session', async () => {
    mockGetSession.mockResolvedValue({})
    const res = await requireAdmin()
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(401)
  })

  it('returns 403 when logged in as member', async () => {
    mockGetSession.mockResolvedValue({ userId: 'u1', provider: 'local', role: 'member' })
    const res = await requireAdmin()
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(403)
  })

  it('returns the session when logged in as admin', async () => {
    const session = { userId: 'u2', provider: 'authentik', role: 'admin' }
    mockGetSession.mockResolvedValue(session)
    const res = await requireAdmin()
    expect(res).toEqual(session)
  })

  it('returns 401 when userId present but role missing (not authenticated)', async () => {
    // role without userId is not authenticated; userId without role likewise
    mockGetSession.mockResolvedValue({ role: 'admin' })
    const res = await requireAdmin()
    expect((res as Response).status).toBe(401)
  })
})

describe('ban enforcement (resolveSession re-fetch)', () => {
  it('requireUser rejects a session whose user is disabled', async () => {
    mockGetSession.mockResolvedValue({ userId: 'u1', provider: 'local', role: 'member' })
    mockUserFindUnique.mockResolvedValue({ disabledAt: new Date() })
    const res = await requireUser()
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(401)
  })

  it('requireUser rejects a session whose user row vanished (backup restore), not the cookie role', async () => {
    // codex P1 #4: a restore can remove the User row while the cookie lives
    // on. The old fallback kept the cookie role — resurrecting a since-
    // demoted/banned admin. The row's absence must fail closed.
    mockGetSession.mockResolvedValue({ userId: 'u4', provider: 'authentik', role: 'admin' })
    mockUserFindUnique.mockResolvedValue(null)
    const res = await requireAdmin()
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(401)
  })

  it('requireUser admits a session whose user is not disabled', async () => {
    const session = { userId: 'u1', provider: 'local', role: 'member' }
    mockGetSession.mockResolvedValue(session)
    mockUserFindUnique.mockResolvedValue({ disabledAt: null })
    const res = await requireUser()
    expect(res).toEqual(session)
  })

  it('requireAdmin rejects a disabled admin', async () => {
    mockGetSession.mockResolvedValue({ userId: 'u2', provider: 'authentik', role: 'admin' })
    mockUserFindUnique.mockResolvedValue({ disabledAt: new Date() })
    const res = await requireAdmin()
    expect((res as Response).status).toBe(401)
  })

  it('requireAdmin authorizes by the LIVE db role, not the stale cookie', async () => {
    // Cookie says admin, but another admin demoted this user to member in the
    // DB. requireAdmin must see the live role and reject (403), not trust the
    // cookie's role:'admin'.
    mockGetSession.mockResolvedValue({ userId: 'u3', provider: 'authentik', role: 'admin' })
    mockUserFindUnique.mockResolvedValue({ role: 'member', disabledAt: null })
    const res = await requireAdmin()
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(403)
  })

  it('requireUser returns the refreshed (live-role) session', async () => {
    // Cookie says member, DB promoted to admin → returned session reflects admin.
    mockGetSession.mockResolvedValue({ userId: 'u4', provider: 'local', role: 'member' })
    mockUserFindUnique.mockResolvedValue({ role: 'admin', disabledAt: null })
    const res = await requireUser()
    expect(res).not.toBeInstanceOf(Response)
    expect((res as SessionData).role).toBe('admin')
  })
})

describe('session revocation (User.sessionsValidAfter)', () => {
  // The cookie is a sealed value with no server-side record, so "log out
  // everywhere" is a per-user timestamp: any cookie signed at or before it is
  // refused. These pin the comparison from both sides.
  const revokedAt = new Date('2026-11-27T00:00:00.000Z')
  const cookie = { userId: 'u1', provider: 'dingtalk' as const, role: 'admin' as const }

  it('refuses a cookie signed before the revocation', async () => {
    mockGetSession.mockResolvedValue({ ...cookie, issuedAt: revokedAt.getTime() - 1000 })
    mockUserFindUnique.mockResolvedValue({ role: 'admin', disabledAt: null, sessionsValidAfter: revokedAt })
    const res = await requireAdmin()
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(401)
  })

  it('refuses a cookie signed in the very millisecond of the revocation', async () => {
    mockGetSession.mockResolvedValue({ ...cookie, issuedAt: revokedAt.getTime() })
    mockUserFindUnique.mockResolvedValue({ role: 'admin', disabledAt: null, sessionsValidAfter: revokedAt })
    expect((await requireAdmin()) as Response).toBeInstanceOf(Response)
  })

  it('admits a cookie signed after the revocation (a fresh login)', async () => {
    mockGetSession.mockResolvedValue({ ...cookie, issuedAt: revokedAt.getTime() + 1000 })
    mockUserFindUnique.mockResolvedValue({ role: 'admin', disabledAt: null, sessionsValidAfter: revokedAt })
    const res = await requireAdmin()
    expect(res).not.toBeInstanceOf(Response)
  })

  it('refuses a cookie that carries no issuedAt whenever a revocation is on record', async () => {
    // Nothing signs a cookie without issuedAt any more, so such a value is
    // older than the field itself: treat it as the oldest possible cookie.
    mockGetSession.mockResolvedValue({ ...cookie })
    mockUserFindUnique.mockResolvedValue({ role: 'admin', disabledAt: null, sessionsValidAfter: revokedAt })
    expect((await requireAdmin()) as Response).toBeInstanceOf(Response)
  })

  it('admits a cookie without issuedAt when the user was never logged out', async () => {
    mockGetSession.mockResolvedValue({ ...cookie })
    mockUserFindUnique.mockResolvedValue({ role: 'admin', disabledAt: null, sessionsValidAfter: null })
    const res = await requireAdmin()
    expect(res).not.toBeInstanceOf(Response)
  })

  it('revokeAllSessions stamps the user with the current instant', async () => {
    const before = Date.now()
    await revokeAllSessions('u1')
    const [args] = mockUserUpdateMany.mock.calls[0] as unknown as [
      { where: { id: string }; data: { sessionsValidAfter: Date } },
    ]
    expect(args.where).toEqual({ id: 'u1' })
    expect(args.data.sessionsValidAfter.getTime()).toBeGreaterThanOrEqual(before)
    expect(args.data.sessionsValidAfter.getTime()).toBeLessThanOrEqual(Date.now())
  })
})

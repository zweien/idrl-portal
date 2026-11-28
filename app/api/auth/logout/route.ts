import { assertSameOrigin } from '@/lib/csrf'
import { NextResponse } from 'next/server'
import { destroySession, getSession } from '@/lib/session'
import { revokeAllSessions } from '@/lib/auth-api'

/**
 * POST /api/auth/logout
 * Destroys the iron-session cookie AND revokes every session of the user.
 * Used by the nav bar's logout action (replaces the legacy client-only
 * sessionStorage clear, which never invalidated the server session).
 *
 * Clearing the cookie alone is not a logout: the cookie is a self-contained
 * sealed value, so a copy of it — another device, or one lifted off this
 * machine — keeps working until it expires. Stamping the user refuses every
 * cookie signed before now, on every device. Revocation is best-effort AFTER
 * the cookie is cleared so a database hiccup can never trap anyone logged in.
 */
export async function POST(_csrfReq: Request) {
  const __csrf = assertSameOrigin(_csrfReq)
  if (__csrf) return __csrf
  const { userId } = await getSession()
  await destroySession()
  if (userId) {
    try {
      await revokeAllSessions(userId)
    } catch (e) {
      console.error('logout: session revocation failed:', e)
    }
  }
  return NextResponse.json({ ok: true })
}

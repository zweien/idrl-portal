import { NextResponse } from 'next/server'
import { requireUser } from '@/lib/auth-api'

/**
 * GET /api/auth/me
 * Returns the current user identity so the client (AuthProvider) can hydrate
 * after an SSO login that only set the iron-session cookie. Replaces the
 * legacy sessionStorage-only source of truth for the client.
 *
 * Resolved exactly like every protected API — live DB role, ban and session
 * revocation included — instead of echoing the cookie: a banned user must not
 * hydrate as "logged in", nor a demoted admin as `role: 'admin'`.
 */
export async function GET() {
  const session = await requireUser()
  if (session instanceof NextResponse) {
    return NextResponse.json({ user: null })
  }
  return NextResponse.json({
    user: {
      userId: session.userId,
      provider: session.provider,
      role: session.role,
    },
  })
}

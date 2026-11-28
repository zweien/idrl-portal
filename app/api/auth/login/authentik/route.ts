import { NextResponse, type NextRequest } from 'next/server'
import { buildAuthentikAuthorizeUrl, getAuthentikConfig, getRequestOrigin } from '@/lib/authentik'
import { AUTHENTIK_STATE_COOKIE_NAME } from '@/lib/session'
import { randomBytes } from 'crypto'

/**
 * GET /api/auth/login/authentik
 * Redirects the user to Authentik's OIDC authorize endpoint. A random `state`
 * is stored in a short-lived cookie to validate the callback (CSRF defense).
 */
export async function GET(req: NextRequest) {
  const origin = getRequestOrigin(req)
  if (!getAuthentikConfig(origin)) {
    return NextResponse.json(
      { error: 'Authentik SSO is not configured' },
      { status: 503 },
    )
  }

  const state = randomBytes(16).toString('hex')
  const url = await buildAuthentikAuthorizeUrl(state, origin)

  const res = NextResponse.redirect(url)
  res.cookies.set(AUTHENTIK_STATE_COOKIE_NAME, state, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 60 * 5, // 5 minutes to complete login
  })
  return res
}

import { describe, it, expect, afterEach, vi } from 'vitest'
import { unsealData } from 'iron-session'
import type { SessionData, SessionOptions } from '@/lib/session'

/**
 * The session cookie is a self-contained sealed value — nothing about it is
 * stored server-side — so two properties have to hold for it to be safe to
 * hand out. Its name must stop another host on the parent domain from
 * shadowing it, and it must carry the one thing that makes revocation
 * possible: when it was signed.
 */

// saveSession() reads and writes the cookie through next/headers' cookies().
// Back it with a plain jar so the round trip goes through real seal/unseal.
const jar: Record<string, string> = {}
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name in jar ? { name, value: jar[name] } : undefined),
    set: (name: string, value: string) => { jar[name] = value },
  }),
}))

const dev = await import('@/lib/session')

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

/** Re-import lib/session under controlled env (names are decided at module load). */
async function importSession(env: Record<string, string>): Promise<{
  SESSION_COOKIE_NAME: string
  AUTHENTIK_STATE_COOKIE_NAME: string
  DINGTALK_STATE_COOKIE_NAME: string
  sessionOptions: SessionOptions
}> {
  vi.resetModules()
  vi.stubEnv('SESSION_SECRET', env.SESSION_SECRET)
  vi.stubEnv('NODE_ENV', env.NODE_ENV)
  return import('@/lib/session')
}

const PROD_SECRET = 'production-test-secret-at-least-32-chars'

describe('host-only cookie names', () => {
  it('prefixes every host-only cookie with __Host- in production', async () => {
    const mod = await importSession({ NODE_ENV: 'production', SESSION_SECRET: PROD_SECRET })
    // Browsers reject a __Host- cookie that is not Secure + Path=/ + host-only,
    // so a sibling subdomain cannot plant a same-name Domain= cookie.
    expect(mod.SESSION_COOKIE_NAME).toBe('__Host-idrl_session')
    expect(mod.AUTHENTIK_STATE_COOKIE_NAME).toBe('__Host-authentik_oauth_state')
    expect(mod.DINGTALK_STATE_COOKIE_NAME).toBe('__Host-dingtalk_oauth_state')
  })

  it('sets the attributes the __Host- prefix requires on the session cookie', async () => {
    const mod = await importSession({ NODE_ENV: 'production', SESSION_SECRET: PROD_SECRET })
    expect(mod.sessionOptions.cookieName).toBe('__Host-idrl_session')
    expect(mod.sessionOptions.cookieOptions).toMatchObject({ secure: true, path: '/', httpOnly: true })
    expect((mod.sessionOptions.cookieOptions as Record<string, unknown>).domain).toBeUndefined()
  })

  it('keeps the bare names in development (plain http cannot set Secure)', async () => {
    const mod = await importSession({ NODE_ENV: 'development', SESSION_SECRET: '' })
    expect(mod.SESSION_COOKIE_NAME).toBe('idrl_session')
    expect(mod.AUTHENTIK_STATE_COOKIE_NAME).toBe('authentik_oauth_state')
    expect(mod.DINGTALK_STATE_COOKIE_NAME).toBe('dingtalk_oauth_state')
    expect(mod.sessionOptions.cookieOptions?.secure).toBe(false)
  })
})

describe('session issuedAt', () => {
  it('saveSession stamps the cookie with the signing time (epoch ms)', async () => {
    const before = Date.now()
    await dev.saveSession({ userId: 'u1', provider: 'local', role: 'member' })
    const sealed = jar[dev.SESSION_COOKIE_NAME]
    expect(sealed).toBeTruthy()
    const payload = await unsealData(sealed, { password: dev.sessionOptions.password }) as SessionData
    expect(payload.userId).toBe('u1')
    expect(typeof payload.issuedAt).toBe('number')
    expect(payload.issuedAt!).toBeGreaterThanOrEqual(before)
    expect(payload.issuedAt!).toBeLessThanOrEqual(Date.now())
  })

  it('re-signing issues a new timestamp rather than reusing the old one', async () => {
    await dev.saveSession({ userId: 'u1', provider: 'local', role: 'member' })
    const first = await unsealData(jar[dev.SESSION_COOKIE_NAME], { password: dev.sessionOptions.password }) as SessionData
    await dev.saveSession({ userId: 'u1', provider: 'local', role: 'admin' })
    const second = await unsealData(jar[dev.SESSION_COOKIE_NAME], { password: dev.sessionOptions.password }) as SessionData
    expect(second.issuedAt!).toBeGreaterThanOrEqual(first.issuedAt!)
    expect(second.role).toBe('admin')
  })
})

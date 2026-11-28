import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * The Authentik login route is unauthenticated. It used to call the IdP for
 * its discovery document on every request, so anyone could turn each hit into
 * an outbound call. The document is static provider config and is now cached
 * per issuer — but a failed fetch must not be.
 */

const ISSUER = 'https://sso.example.internal/application/o/portal/'
const ORIGIN = 'https://portal.example'

const document = {
  authorization_endpoint: `${ISSUER}authorize/`,
  token_endpoint: `${ISSUER}token/`,
  userinfo_endpoint: `${ISSUER}userinfo/`,
}

const fetchMock = vi.fn()

beforeEach(() => {
  vi.resetModules()
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(document), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('AUTHENTIK_ISSUER', ISSUER)
  vi.stubEnv('AUTHENTIK_CLIENT_ID', 'client-id')
  vi.stubEnv('AUTHENTIK_CLIENT_SECRET', 'client-secret')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('Authentik discovery cache', () => {
  it('fetches the discovery document once, not once per login', async () => {
    const { buildAuthentikAuthorizeUrl } = await import('@/lib/authentik')
    const first = await buildAuthentikAuthorizeUrl('state-1', ORIGIN)
    const second = await buildAuthentikAuthorizeUrl('state-2', ORIGIN)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // URLSearchParams (application/x-www-form-urlencoded) leaves ":" and "/"
    // in the endpoints alone.
    expect(first).toContain(`redirect_uri=${encodeURIComponent('https://portal.example/api/auth/callback/authentik')}`)
    expect(second).toContain(`state=state-2`)
  })

  it('fetches again once the cached document has expired', async () => {
    vi.useFakeTimers()
    const { buildAuthentikAuthorizeUrl } = await import('@/lib/authentik')
    await buildAuthentikAuthorizeUrl('a', ORIGIN)
    vi.setSystemTime(Date.now() + 11 * 60 * 1000)
    await buildAuthentikAuthorizeUrl('b', ORIGIN)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not cache a failed fetch — the next request retries', async () => {
    const { buildAuthentikAuthorizeUrl } = await import('@/lib/authentik')
    fetchMock.mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
    await expect(buildAuthentikAuthorizeUrl('a', ORIGIN)).rejects.toThrow(/discovery failed: 502/)
    await buildAuthentikAuthorizeUrl('b', ORIGIN)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rejects (and does not cache) a malformed document', async () => {
    const { buildAuthentikAuthorizeUrl } = await import('@/lib/authentik')
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ authorization_endpoint: document.authorization_endpoint }), { status: 200 }))
    await expect(buildAuthentikAuthorizeUrl('a', ORIGIN)).rejects.toThrow(/malformed/)
    await buildAuthentikAuthorizeUrl('b', ORIGIN)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

import { describe, it, expect } from 'vitest'
import { rejectOversizedBody } from '@/lib/body-limit'

/**
 * The byte cap has to fire before the body is read, so it can only look at
 * the declared length. Verify the refusal and — just as important — that
 * every legitimate shape (small, absent, unparsable) is let through.
 */
function req(contentLength?: string): Request {
  return new Request('https://portal.idrl.top/api/uploads', {
    method: 'POST',
    headers: contentLength === undefined ? {} : { 'content-length': contentLength },
  })
}

describe('rejectOversizedBody', () => {
  it('refuses a declared length above the cap with 413', () => {
    const res = rejectOversizedBody(req(String(7 * 1024 * 1024)), 6 * 1024 * 1024)
    expect(res).not.toBeNull()
    expect(res!.status).toBe(413)
  })

  it('refuses exactly one byte over the cap', () => {
    expect(rejectOversizedBody(req('101'), 100)).not.toBeNull()
  })

  it('admits a declared length at or below the cap', () => {
    expect(rejectOversizedBody(req('100'), 100)).toBeNull()
    expect(rejectOversizedBody(req('0'), 100)).toBeNull()
  })

  it('admits a request with no Content-Length (chunked) rather than guessing', () => {
    expect(rejectOversizedBody(req(), 100)).toBeNull()
  })

  it('admits a non-numeric Content-Length instead of treating it as huge', () => {
    expect(rejectOversizedBody(req('abc'), 100)).toBeNull()
  })
})

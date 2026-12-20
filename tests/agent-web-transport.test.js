import { describe, expect, it, vi } from 'vitest'
import { createWebBridge, parsePairingCode } from '../src/renderer/js/agent/web-transport.js'

const base = 'http://127.0.0.1:47811'
const token = 'ABCDE23457'

describe('parsePairingCode', () => {
  it('accepts the port range and strips surrounding whitespace', () => {
    expect(parsePairingCode(` \t47811-${token}\n`)).toEqual({ port: 47811, token })
    expect(parsePairingCode(`47820-${token}`)).toEqual({ port: 47820, token })
  })

  it.each([
    '', null, `47810-${token}`, `47821-${token}`, `047811-${token}`, `localhost:47811-${token}`,
    '47811-abcde23457', '47811-ABCDE23451', '47811-ABCDE2345', '47811-ABCDE234567', `47811- ${token}`
  ])('rejects invalid code %j', code => {
    expect(parsePairingCode(code)).toBeNull()
  })
})

describe('web bridge transport', () => {
  it('dispatches a request, posts its reply, polls again on 204 and stops on 401', async () => {
    const request = { id: 'abc', method: 'setBpm', params: { bpm: 110 } }
    const message = { id: 'abc', ok: true, result: { bpm: 110 } }
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(request))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
    const onStatus = vi.fn()
    const bridge = createWebBridge({ port: 47811, token, fetch, onStatus })
    const handler = vi.fn(() => bridge.reply(message))
    bridge.onRequest(handler)
    bridge.onRequest(() => { throw new Error('registered twice') })

    await vi.waitFor(() => expect(onStatus).toHaveBeenLastCalledWith('rejected'))
    expect(onStatus.mock.calls).toEqual([['connected'], ['rejected']])
    expect(handler).toHaveBeenCalledOnce()
    expect(handler).toHaveBeenCalledWith(request)
    expect(fetch.mock.calls.map(([url, { method }]) => [url, method])).toEqual([
      [`${base}/next`, 'GET'], [`${base}/reply`, 'POST'], [`${base}/next`, 'GET'], [`${base}/next`, 'GET']
    ])
    for (const [, options] of fetch.mock.calls) expect(options.headers.Authorization).toBe(`Bearer ${token}`)
    const post = fetch.mock.calls[1][1]
    expect(post.headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(post.body)).toEqual(message)
  })

  it('backs off up to 10 seconds on network failures and resets after reconnecting', async () => {
    const failure = new TypeError('Failed to fetch')
    const statuses = [failure, failure, failure, failure, failure, failure, 204, failure, 409]
    const fetch = vi.fn(async () => {
      const status = statuses.shift()
      if (status instanceof Error) throw status
      return new Response(null, { status })
    })
    const sleep = vi.fn(async () => {})
    const onStatus = vi.fn()
    const bridge = createWebBridge({ port: 47811, token, fetch, sleep, onStatus })
    bridge.onRequest(vi.fn())
    await vi.waitFor(() => expect(onStatus).toHaveBeenLastCalledWith('replaced'))
    expect(onStatus.mock.calls).toEqual([['offline'], ['connected'], ['offline'], ['replaced']])
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000, 8000, 10000, 10000, 1000])
    expect(fetch).toHaveBeenCalledTimes(9)
  })

  it('aborts a pending poll and ignores a reply after disconnect', async () => {
    const fetch = vi.fn((_url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    const onStatus = vi.fn()
    const bridge = createWebBridge({ port: 47811, token, fetch, onStatus })
    bridge.onRequest(vi.fn())
    bridge.close()
    await bridge.reply({ id: 'old', ok: true })
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
    expect(onStatus).not.toHaveBeenCalled()
  })
})

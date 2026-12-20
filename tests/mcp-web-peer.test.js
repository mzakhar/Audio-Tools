import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CALL_TIMEOUT, checkPeerRequest, createWebPeer, DEFAULT_ORIGINS } from '../src/mcp/web-peer.js'

const origin = DEFAULT_ORIGINS[0]
const token = 'ABCDEFGHIJ'
const port = 47811
const request = {
  method: 'GET', url: '/next', headers: { host: `127.0.0.1:${port}`, origin, authorization: `Bearer ${token}` }
}

describe('checkPeerRequest', () => {
  it.each([
    ['authorized poll', {}, {}, 200],
    ['authorized reply', { method: 'POST', url: '/reply' }, {}, 200],
    ['wrong host', {}, { host: `localhost:${port}` }, 403],
    ['missing origin', {}, { origin: undefined }, 403],
    ['unknown origin', {}, { origin: `${origin}.example` }, 403],
    ['literal wildcard', {}, { origin: '*' }, 403],
    ['preflight without token', { method: 'OPTIONS' }, { authorization: undefined }, 200],
    ['preflight with wrong host', { method: 'OPTIONS' }, { host: 'example.org', authorization: undefined }, 403],
    ['preflight from unknown origin', { method: 'OPTIONS' }, { origin: 'https://example.org' }, 403],
    ['wrong token (equal length)', {}, { authorization: 'Bearer ABCDEFGHIK' }, 401],
    ['wrong token (different length)', {}, { authorization: 'Bearer ABC' }, 401],
    ['wrong path', { url: '/next?unexpected=1' }, {}, 404],
    ['wrong method', { method: 'POST' }, {}, 404]
  ])('%s', (_name, overrides, headers, status) => {
    expect(checkPeerRequest({ ...request, ...overrides, headers: { ...request.headers, ...headers } }, {
      port, token, origins: new Set([...DEFAULT_ORIGINS, '*'])
    })).toBe(status)
  })
})

describe('web peer listener', () => {
  let peer, pairing

  async function connect(options) {
    peer = createWebPeer({ ports: [0], randomToken: () => token, ...options })
    pairing = await peer.connect()
  }

  function send(path = '/next', options = {}, { from = origin, bearer = pairing.code.split('-')[1] } = {}) {
    return fetch(`http://127.0.0.1:${pairing.port}${path}`, {
      ...options, headers: { Origin: from, Authorization: `Bearer ${bearer}`, ...options.headers }
    })
  }

  function reply(message) {
    return send('/reply', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message)
    })
  }

  afterEach(() => peer?.close())

  it('pairs on poll, delivers queued calls and resolves replies by id', async () => {
    await connect({ pollMs: 5 })
    expect(pairing).toEqual({ code: `${pairing.port}-${token}`, port: pairing.port, connected: false })
    await expect(peer.call('state')).rejects.toThrow('No Synth page is paired')
    expect((await send()).status).toBe(204)
    expect(peer.isConnected()).toBe(true)

    const call = peer.call('setBpm', { bpm: 98 })
    const poll = await send()
    expect(poll.status).toBe(200)
    expect(poll.headers.get('access-control-allow-origin')).toBe(origin)
    const message = await poll.json()
    expect(message).toEqual({ id: expect.any(String), method: 'setBpm', params: { bpm: 98 } })
    expect((await reply({ id: 'unknown', ok: true, result: {} })).status).toBe(404)
    expect((await reply({ id: message.id, ok: true, result: { bpm: 98 } })).status).toBe(204)
    await expect(call).resolves.toEqual({ bpm: 98 })
    expect((await reply({ id: message.id, ok: true })).status).toBe(404)
  })

  it('replaces a pending poll and delivers a new call to the latest one', async () => {
    await connect()
    const original = send()
    await vi.waitFor(() => expect(peer.isConnected()).toBe(true))
    const latest = send()
    const replaced = await original
    expect(replaced.status).toBe(409)
    expect(await replaced.json()).toEqual({ error: 'replaced' })

    const call = peer.call('state')
    const request = await (await latest).json()
    await reply({ id: request.id, ok: true, result: 'state' })
    await expect(call).resolves.toBe('state')
  })

  it('rotates the token, ends the old poll and rejects pending calls on connect', async () => {
    const now = vi.fn(() => 0)
    await connect({ now, randomToken: vi.fn().mockReturnValueOnce(token).mockReturnValue('KLMNOPQRST') })
    const first = send()
    await vi.waitFor(() => expect(now).toHaveBeenCalledOnce())
    const call = peer.call('state')
    const expired = expect(call).rejects.toThrow('Synth web pairing replaced')
    await first
    now.mockClear()
    const idle = send()
    await vi.waitFor(() => expect(now).toHaveBeenCalledOnce())
    const nextPairing = await peer.connect()
    await expired
    expect((await idle).status).toBe(409)
    expect(nextPairing).toEqual({ code: `${pairing.port}-KLMNOPQRST`, port: pairing.port, connected: false })
    expect((await send()).status).toBe(401)
  })

  it('expires idle presence and shares the desktop call timeout message', async () => {
    let clock = 0
    await connect({ pollMs: 5, timeoutMs: 20, now: () => clock })
    await send()
    await expect(peer.call('state')).rejects.toThrow(CALL_TIMEOUT)
    clock = 10_006
    expect(peer.isConnected()).toBe(false)
    await expect(peer.call('state')).rejects.toThrow('No Synth page is paired')
  })

  it('sends CORS only for exact allowed origins and opts into private-network preflight', async () => {
    await connect()
    const response = await send('/next', { method: 'OPTIONS', headers: {
      Authorization: '', 'Access-Control-Request-Private-Network': 'true'
    } }, { from: 'http://localhost:4173' })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:4173')
    expect(response.headers.get('vary')).toBe('Origin')
    expect(response.headers.get('access-control-allow-methods')).toBe('GET, POST')
    expect(response.headers.get('access-control-allow-headers')).toBe('Authorization, Content-Type')
    expect(response.headers.get('access-control-max-age')).toBe('600')
    expect(response.headers.get('access-control-allow-private-network')).toBe('true')
    expect((await send('/reply', { method: 'OPTIONS' })).headers.get('access-control-allow-private-network')).toBeNull()

    const forbidden = await send('/next', {}, { from: `${origin}.example` })
    expect(forbidden.status).toBe(403)
    expect(forbidden.headers.get('access-control-allow-origin')).toBeNull()
    const unauthorized = await send('/next', {}, { bearer: 'WRONG' })
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get('access-control-allow-origin')).toBe(origin)
  })

  it('locks out after five wrong tokens, rejects outstanding calls and reopens', async () => {
    await connect({ pollMs: 5, randomToken: vi.fn().mockReturnValueOnce(token).mockReturnValue('KLMNOPQRST') })
    await send()
    const call = expect(peer.call('state')).rejects.toThrow('Synth web bridge closed')
    for (let i = 0; i < 5; i++) expect((await send('/next', {}, { bearer: 'WRONG' })).status).toBe(401)
    await call
    expect(peer.isConnected()).toBe(false)
    await expect(send()).rejects.toThrow()
    pairing = await peer.connect()
    expect(pairing.code).toBe(`${pairing.port}-KLMNOPQRST`)
    expect((await send()).status).toBe(204)
  })

  it('rejects an oversized streamed reply and keeps its request available', async () => {
    await connect({ pollMs: 5, maxBodyBytes: 100 })
    await send()
    const rejected = expect(peer.call('state')).rejects.toThrow('too large')
    const { id } = await (await send()).json()
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from(`{"id":"${id}","ok":true,"result":"`))
      controller.enqueue(Buffer.from(`${'x'.repeat(100)}"}`))
      controller.close()
    } })
    const response = await send('/reply', { method: 'POST', body, duplex: 'half' })
    expect(response.status).toBe(413)
    expect(response.headers.get('access-control-allow-origin')).toBe(origin)
    expect((await reply({ id, ok: false, error: 'too large' })).status).toBe(204)
    await rejected
  })

  it('skips an occupied port and can bind again after close', async () => {
    const occupied = createServer()
    await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve))
    try {
      const busyPort = occupied.address().port
      await connect({ ports: [busyPort, 0] })
      expect(pairing.port).not.toBe(busyPort)
      peer.close()
      expect((await peer.connect()).port).not.toBe(busyPort)
    } finally {
      occupied.close()
    }
  })
})

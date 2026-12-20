import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

export const DEFAULT_ORIGINS = [
  'https://synth.zakharhome.org', 'http://themachine', 'http://192.168.1.3',
  'http://localhost:5173', 'http://localhost:4173'
]
export const CALL_TIMEOUT = 'Synth did not answer within 120 s; the change may still have been applied — check project_state before retrying'

const PORTS = Array.from({ length: 10 }, (_, index) => 47811 + index)
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const makeToken = () => Array.from(randomBytes(10), byte => BASE32[byte & 31]).join('')
const allowedOrigin = (origin, origins) => !!origin && origin !== '*' && origins.has(origin)

export function checkPeerRequest({ method, url, headers }, { port, token, origins }) {
  const { host, origin, authorization } = headers
  if (host !== `127.0.0.1:${port}` || !allowedOrigin(origin, origins)) return 403
  if (method === 'OPTIONS') return 200
  if (!(method === 'GET' && url === '/next') && !(method === 'POST' && url === '/reply')) return 404
  const actual = Buffer.from(authorization ?? '')
  const expected = Buffer.from(`Bearer ${token}`)
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return 401
  return 200
}

function send(res, status, body) {
  if (res.destroyed) return
  res.statusCode = status
  if (body !== undefined) res.setHeader('Content-Type', 'application/json')
  res.end(body === undefined ? undefined : JSON.stringify(body))
}

async function readBody(req, maxBodyBytes) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > maxBodyBytes) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, bytes).toString('utf8')
}

export function createWebPeer({
  origins = DEFAULT_ORIGINS, ports = PORTS, timeoutMs = 120_000, pollMs = 25_000,
  maxBodyBytes = 64 * 1024 * 1024, now = Date.now, randomToken = makeToken
} = {}) {
  origins = new Set(origins)
  let server, binding, session, poll
  let generation = 0
  const pending = new Map()

  function resetPairing(message, status) {
    session = undefined
    poll?.finish(status, { error: status === 409 ? 'replaced' : message })
    for (const request of pending.values()) request.fail(new Error(message))
  }

  function close(afterResponse) {
    generation++
    binding = undefined
    const listener = server
    server = undefined
    resetPairing('Synth web bridge closed', 503)
    if (!listener) return
    listener.close()
    if (afterResponse) {
      const disconnect = () => listener.closeAllConnections()
      afterResponse.once('finish', disconnect)
      afterResponse.once('close', disconnect)
    } else {
      listener.closeAllConnections()
    }
  }

  function flushPoll() {
    if (!poll) return
    const request = [...pending.values()].find(request => !request.sent)
    if (!request) return
    request.sent = true
    poll.finish(200, request.message)
  }

  function next(res, pairing) {
    pairing.lastPoll = now()
    poll?.finish(409, { error: 'replaced' })
    const cleanup = () => {
      clearTimeout(timer)
      res.removeListener('close', cleanup)
      poll = undefined
    }
    const finish = (status, body) => {
      cleanup()
      send(res, status, body)
    }
    const timer = setTimeout(() => finish(204), pollMs)
    poll = { finish }
    res.once('close', cleanup)
    flushPoll()
  }

  async function reply(req, res, pairing) {
    let message
    try {
      const body = await readBody(req, maxBodyBytes)
      if (body === null) {
        req.resume()
        return send(res, 413, { error: 'Reply is over the body size limit' })
      }
      message = JSON.parse(body)
      if (typeof message?.id !== 'string' || typeof message.ok !== 'boolean') throw new Error()
    } catch {
      return send(res, 400, { error: 'Expected a JSON reply with id and ok' })
    }
    if (session !== pairing) return send(res, 409, { error: 'replaced' })
    const request = pending.get(message.id)
    if (!request?.sent) return send(res, 404, { error: 'Unknown request id' })
    request.finish(message)
    send(res, 204)
  }

  function handle(req, res, listener) {
    const { origin } = req.headers
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Vary', 'Origin')
    if (allowedOrigin(origin, origins)) res.setHeader('Access-Control-Allow-Origin', origin)
    const pairing = session
    if (server !== listener || !pairing) return send(res, 503)
    const status = checkPeerRequest(req, { ...pairing, origins })
    if (status !== 200) {
      if (status === 401 && ++pairing.badTokens === 5) close(res)
      return send(res, status)
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST')
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      res.setHeader('Access-Control-Max-Age', '600')
      if (req.headers['access-control-request-private-network'] === 'true') {
        res.setHeader('Access-Control-Allow-Private-Network', 'true')
      }
      return send(res, 204)
    }
    if (req.method === 'GET') return next(res, pairing)
    return reply(req, res, pairing)
  }

  async function bind(version) {
    for (const port of ports) {
      if (version !== generation) break
      const listener = createServer((req, res) => handle(req, res, listener))
      try {
        await new Promise((resolve, reject) => {
          listener.once('error', reject)
          listener.listen(port, '127.0.0.1', () => {
            listener.removeListener('error', reject)
            resolve()
          })
        })
      } catch (error) {
        if (error.code === 'EADDRINUSE') continue
        throw error
      }
      if (version === generation) {
        server = listener
        return listener
      }
      listener.close()
    }
    if (version !== generation) throw new Error('Synth web bridge closed')
    throw new Error('No free port for the Synth web bridge')
  }

  const isConnected = () => session?.lastPoll != null && now() - session.lastPoll <= pollMs + 10_000

  return {
    async connect() {
      if (!server) {
        const opening = binding ??= bind(generation)
        try {
          const listener = await opening
          if (server !== listener) throw new Error('Synth web bridge closed')
        } finally {
          if (binding === opening) binding = undefined
        }
      }
      const port = server.address().port
      const token = randomToken()
      resetPairing('Synth web pairing replaced', 409)
      session = { port, token, badTokens: 0, lastPoll: null }
      return { code: `${port}-${token}`, port, connected: isConnected() }
    },
    isConnected,
    async call(method, params = {}) {
      if (!isConnected()) {
        throw new Error('No Synth page is paired (run project_connect and paste the code into Synth: ⋯ > Connect agent…)')
      }
      const id = randomUUID()
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer)
          pending.delete(id)
        }
        const fail = error => { cleanup(); reject(error) }
        const finish = ({ ok, result, error }) => {
          cleanup()
          if (ok) resolve(result)
          else reject(new Error(error || 'Project call failed'))
        }
        const timer = setTimeout(() => fail(new Error(CALL_TIMEOUT)), timeoutMs)
        pending.set(id, { message: { id, method, params }, sent: false, finish, fail })
        flushPoll()
      })
    },
    close: () => close()
  }
}

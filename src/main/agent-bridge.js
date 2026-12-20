import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

const MAX_BODY = 64 * 1024 * 1024
const REPLY_TIMEOUT = 120_000

export function checkRequest(req, { port, token }) {
  if (req.method !== 'POST' || req.url !== '/call') return 404
  const { host, origin, authorization } = req.headers
  if (host !== `127.0.0.1:${port}` || origin !== undefined) return 403
  const actual = Buffer.from(authorization ?? '')
  const expected = Buffer.from(`Bearer ${token}`)
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return 401
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return 403
  if (Number(req.headers['content-length']) > MAX_BODY) return 413
  return 200
}

function send(res, status, data) {
  if (res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

async function requestBody(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > MAX_BODY) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, bytes).toString('utf8')
}

/** Starts listening and publishes the configuration. Call the returned stop function on quit. */
export async function startAgentBridge({ getWindow, userDataDir, ipcMain }) {
  const token = randomBytes(32).toString('hex')
  const file = join(userDataDir, 'agent-bridge.json')
  const temp = `${file}.${randomUUID()}.tmp`
  const pending = new Map()
  let port

  const reply = (event, message) => {
    const request = pending.get(message?.id)
    if (request && request.sender === event.sender) request.finish(message)
  }
  const server = createServer({ requestTimeout: REPLY_TIMEOUT }, async (req, res) => {
    const status = checkRequest(req, { port, token })
    if (status !== 200) {
      res.setHeader('Connection', 'close')
      send(res, status, { ok: false, error: { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not found', 413: 'Request is over 64 MB' }[status] })
      return
    }

    let method, params
    try {
      const body = await requestBody(req)
      if (body === null) {
        // Drain the upload so a socket close cannot mask the 413 response.
        req.resume()
        send(res, 413, { ok: false, error: 'Request is over 64 MB' })
        return
      }
      const parsed = JSON.parse(body)
      method = parsed.method
      params = parsed.params === undefined ? {} : parsed.params
      if (typeof method !== 'string' || !method || !params || typeof params !== 'object' || Array.isArray(params)) throw new Error()
    } catch {
      send(res, 400, { ok: false, error: 'Expected JSON with a method and optional params object' })
      return
    }

    const sender = getWindow()?.webContents
    if (!sender || sender.isDestroyed?.() || sender.isLoadingMainFrame?.()) {
      send(res, 503, { ok: false, error: 'Synth project window is unavailable or still loading' })
      return
    }
    const id = randomUUID()
    const cleanup = () => {
      pending.delete(id)
      clearTimeout(timer)
      res.removeListener('close', cleanup)
    }
    const finish = ({ ok, result, error }, status = 200) => {
      cleanup()
      send(res, status, ok ? { ok: true, result } : { ok: false, error: error || 'Project call failed' })
    }
    const timer = setTimeout(() => finish({ error: 'Synth project call timed out' }, 504), REPLY_TIMEOUT)
    res.once('close', cleanup)
    pending.set(id, { sender, finish })
    try { sender.send('agentBridge:request', { id, method, params }) }
    catch { finish({ error: 'Synth project window is unavailable' }, 503) }
  })

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    port = server.address().port
    ipcMain.on('agentBridge:reply', reply)
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(temp, JSON.stringify({ port, token, pid: process.pid }), { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  } catch (error) {
    server.close()
    ipcMain.removeListener('agentBridge:reply', reply)
    rmSync(temp, { force: true })
    throw error
  }

  return () => {
    server.close()
    for (const request of pending.values()) request.finish({ error: 'Synth is closing' }, 503)
    server.closeAllConnections()
    ipcMain.removeListener('agentBridge:reply', reply)
    rmSync(file, { force: true })
  }
}

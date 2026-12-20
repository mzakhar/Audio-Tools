import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkRequest, startAgentBridge } from '../src/main/agent-bridge.js'
import { bridgeClient } from '../src/mcp/project-tools.js'

const config = { port: 4444, token: 'a'.repeat(64) }
const req = (headers, extra = {}) => ({
  method: 'POST', url: '/call', ...extra,
  headers: { host: '127.0.0.1:4444', 'content-type': 'application/json', ...headers }
})
const auth = { authorization: `Bearer ${config.token}` }

describe('agent bridge request checks', () => {
  it('requires the bearer token', () => {
    expect(checkRequest(req({}), config)).toBe(401)
    expect(checkRequest(req({ authorization: `Bearer ${'b'.repeat(64)}` }), config)).toBe(401)
    expect(checkRequest(req(auth), config)).toBe(200)
  })

  it('requires the exact Host and rejects any Origin', () => {
    expect(checkRequest(req({ ...auth, host: 'localhost:4444' }), config)).toBe(403)
    expect(checkRequest(req({ ...auth, origin: 'null' }), config)).toBe(403)
    expect(checkRequest(req({ ...auth, origin: '' }), config)).toBe(403)
  })

  it('checks route, content type and declared body size', () => {
    expect(checkRequest(req(auth, { method: 'GET' }), config)).toBe(404)
    expect(checkRequest(req({ ...auth, 'content-type': 'text/plain' }), config)).toBe(403)
    expect(checkRequest(req({ ...auth, 'content-type': 'application/json; charset=utf-8' }), config)).toBe(200)
    expect(checkRequest(req({ ...auth, 'content-length': 64 * 1024 * 1024 + 1 }), config)).toBe(413)
  })

  it('publishes credentials, relays IPC replies from its window, and removes its config on stop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synth-agent-bridge-'))
    const dir = join(root, 'user-data')
    const file = join(dir, 'agent-bridge.json')
    const ipcMain = new EventEmitter()
    const sender = {
      send(channel, { id, method, params }) {
        expect(channel).toBe('agentBridge:request')
        ipcMain.emit('agentBridge:reply', { sender: {} }, { id, ok: true, result: 'wrong window' })
        ipcMain.emit('agentBridge:reply', { sender }, { id, ok: true, result: { method, params } })
      }
    }
    let stop
    try {
      await mkdir(dir)
      stop = await startAgentBridge({ getWindow: () => ({ webContents: sender }), userDataDir: dir, ipcMain })
      const credentials = JSON.parse(await readFile(file, 'utf8'))
      expect(credentials).toMatchObject({ port: expect.any(Number), token: expect.stringMatching(/^[a-f0-9]{64}$/), pid: process.pid })
      if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
      const call = bridgeClient({ readConfig: () => readFile(file, 'utf8') })
      await expect(call('state', { exact: true })).resolves.toEqual({ method: 'state', params: { exact: true } })

      const oversized = await new Promise((resolve, reject) => {
        const requestWithBody = request(`http://127.0.0.1:${credentials.port}/call`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${credentials.token}`, 'Content-Type': 'application/json' }
        }, response => {
          response.resume()
          resolve({ status: response.statusCode, headers: response.headers })
        })
        requestWithBody.on('error', reject)
        const chunk = Buffer.alloc(1024 * 1024)
        let sent = 0
        const pump = () => {
          while (++sent <= 65) if (!requestWithBody.write(chunk)) return
          requestWithBody.end()
        }
        requestWithBody.on('drain', pump)
        pump()
      })
      expect(oversized.status).toBe(413)
      expect(oversized.headers).not.toHaveProperty('access-control-allow-origin')

      stop()
      stop = undefined
      expect(ipcMain.listenerCount('agentBridge:reply')).toBe(0)
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      stop?.()
      await rm(root, { recursive: true, force: true })
    }
  })
})

import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { mkdtempSync, rmSync, existsSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { createPluginHost, defaultVst3Folders } from '../src/main/plugin-host.js'

function createMockSpawn(responder) {
  return () => {
    const child = new EventEmitter()
    child.killed = false
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => { child.killed = true }
    let buf = ''
    child.stdin.setEncoding('utf8')
    child.stdin.on('data', chunk => {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        const req = JSON.parse(line)
        const res = responder(req)
        child.stdout.write(JSON.stringify({ id: req.id, ...res }) + '\n')
      }
    })
    return child
  }
}

describe('plugin-host (Electron main process)', () => {
  it('manages folders, enforces path authorization, scans, and persists cache', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synth-plugin-host-'))
    const customFolder = join(dir, 'MyVST3')
    const pluginPath = join(customFolder, 'TestSynth.vst3')

    try {
      const host = createPluginHost({
        userDataDir: dir,
        scriptPath: 'fake-script.py',
        pathExists: () => true,
        spawn: createMockSpawn(req => {
          if (req.method === 'ping') return { result: { ok: true, backend: 'pedalboard', version: '0.9.26' } }
          if (req.method === 'scan') {
            return {
              result: {
                plugins: [{
                  format: 'vst3',
                  name: 'Test Synth',
                  pluginName: 'Test Synth',
                  path: pluginPath,
                  isInstrument: true,
                  isEffect: false,
                  parameters: [{ id: 'cutoff', name: 'Cutoff', min: 0, max: 1, step: 0.01, defaultValue: 0.5 }],
                }],
                errors: [],
              },
            }
          }
          if (req.method === 'load') return { result: { instanceId: req.params.instanceId, name: 'Test Synth', parameters: [] } }
          if (req.method === 'shutdown') return { result: { ok: true } }
          return { result: { ok: true } }
        }),
      })

      expect(defaultVst3Folders('win32').length).toBeGreaterThan(0)
      expect((await host.available()).available).toBe(true)

      await host.addFolder(customFolder)
      const folders = await host.listFolders()
      expect(folders.some(f => f.path === resolve(customFolder))).toBe(true)

      const scan = await host.scan()
      expect(scan.plugins.length).toBe(1)
      expect(scan.plugins[0].name).toBe('Test Synth')

      // Authorized path succeeds
      const loaded = await host.load({ instanceId: 'i1', path: pluginPath, pluginName: 'Test Synth' })
      expect(loaded.instanceId).toBe('i1')

      // Unauthorized path is rejected
      await expect(host.load({ instanceId: 'i2', path: join(dir, 'Outside.vst3') }))
        .rejects.toThrow(/outside authorized VST3 folders/i)

      await host.shutdown()

      // Fresh host reads persisted cache
      const host2 = createPluginHost({
        userDataDir: dir,
        scriptPath: 'fake-script.py',
        pathExists: () => true,
        spawn: createMockSpawn(() => ({ result: { ok: true } })),
      })
      const cached = await host2.list()
      expect(cached.length).toBe(1)
      expect(cached[0].name).toBe('Test Synth')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const koalaInstalled = process.platform === 'win32'
    && existsSync('C:\\Program Files\\Common Files\\VST3\\Koala.vst3')
    && existsSync('C:\\Program Files\\Common Files\\VST3\\KoalaFX.vst3')

  it.skipIf(!koalaInstalled)('scans, loads, and processes real Koala.vst3 and KoalaFX.vst3 via vst3-host.py', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'synth-koala-vst3-'))
    const host = createPluginHost({
      userDataDir: dir,
      scriptPath: resolve('scripts/vst3-host.py'),
    })
    try {
      const avail = await host.available()
      expect(avail.available).toBe(true)

      const devs = await host.listAudioDevices()
      expect(devs.available).toBe(true)
      expect(devs.outputs.length).toBeGreaterThan(0)

      const scan = await host.scan()
      const koalaInst = scan.plugins.find(p => p.name === 'Koala Sampler (Instrument)')
      const koalaFx = scan.plugins.find(p => p.name === 'Koala FX')
      expect(koalaInst).toBeTruthy()
      expect(koalaFx).toBeTruthy()

      const instLoaded = await host.load({ instanceId: 'k-inst', path: koalaInst.path, pluginName: koalaInst.pluginName, sampleRate: 44100 })
      expect(instLoaded.isInstrument).toBe(true)
      const rendered = await host.renderInstrument({
        instanceId: 'k-inst',
        events: [{ bytes: [0x90, 60, 100], offsetSec: 0 }],
        durationSec: 0.05,
        sampleRate: 44100,
      })
      expect(rendered.channels).toBe(2)
      expect(rendered.frames).toBeGreaterThan(0)
      await host.unload('k-inst')

      const fxLoaded = await host.load({ instanceId: 'k-fx', path: koalaFx.path, pluginName: koalaFx.pluginName, sampleRate: 44100 })
      expect(fxLoaded.isEffect).toBe(true)
      const setRes = await host.setParam('k-fx', 'crush', 0.4)
      expect(setRes.value).toBeCloseTo(0.4, 1)
      const state = await host.getState('k-fx')
      expect(state.stateBase64.length).toBeGreaterThan(0)
      await host.unload('k-fx')
    } finally {
      await host.shutdown()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30000)
})

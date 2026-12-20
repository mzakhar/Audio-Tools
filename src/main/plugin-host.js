/**
 * plugin-host.js (Electron main process)
 * Manages native VST3 plugin folders, scan cache, path authorization, and
 * JSON-RPC communication with the out-of-process VST3 host sidecar.
 */

import { spawn as defaultSpawn } from 'child_process'
import { readFile, writeFile, mkdir } from 'fs/promises'
import { existsSync } from 'fs'
import { join, resolve, relative, isAbsolute } from 'path'
import { homedir } from 'os'
import { normalizePluginDescriptor } from '../shared/plugin-contract.js'

const FOLDERS_FILE = 'plugin-folders.json'
const CACHE_FILE = 'plugin-cache.json'

/** Default OS VST3 directories. */
export function defaultVst3Folders(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'win32') {
    const common = env.CommonProgramFiles || 'C:\\Program Files\\Common Files'
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return [
      join(common, 'VST3'),
      join(localAppData, 'Programs', 'Common', 'VST3'),
    ]
  }
  if (platform === 'darwin') {
    return [
      '/Library/Audio/Plug-Ins/VST3',
      join(home, 'Library', 'Audio', 'Plug-Ins', 'VST3'),
    ]
  }
  return [
    join(home, '.vst3'),
    '/usr/lib/vst3',
    '/usr/local/lib/vst3',
  ]
}

function isWithinFolder(targetPath, folderPath) {
  const rel = relative(resolve(folderPath), resolve(targetPath))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

export function createPluginHost({
  userDataDir,
  scriptPath,
  pythonBin = process.platform === 'win32' ? 'python' : 'python3',
  spawn = defaultSpawn,
  platform = process.platform,
  env = process.env,
  home = homedir(),
  pathExists = existsSync,
} = {}) {
  let proc = null
  let buffer = ''
  let seq = 0
  const pending = new Map()
  let foldersLoaded = false
  let customFolders = []
  let cachedPlugins = []

  const foldersFilePath = () => join(userDataDir, FOLDERS_FILE)
  const cacheFilePath = () => join(userDataDir, CACHE_FILE)

  async function ensureLoaded() {
    if (foldersLoaded) return
    foldersLoaded = true
    try {
      const raw = JSON.parse(await readFile(foldersFilePath(), 'utf8'))
      if (Array.isArray(raw)) customFolders = raw.filter(p => typeof p === 'string' && p.trim())
    } catch (_) {
      customFolders = []
    }
    try {
      const raw = JSON.parse(await readFile(cacheFilePath(), 'utf8'))
      if (Array.isArray(raw)) cachedPlugins = raw.map(normalizePluginDescriptor)
    } catch (_) {
      cachedPlugins = []
    }
  }

  async function persistFolders() {
    await mkdir(userDataDir, { recursive: true })
    await writeFile(foldersFilePath(), JSON.stringify(customFolders, null, 2), 'utf8')
  }

  async function persistCache() {
    await mkdir(userDataDir, { recursive: true })
    await writeFile(cacheFilePath(), JSON.stringify(cachedPlugins, null, 2), 'utf8')
  }

  function allFolders() {
    const defaults = defaultVst3Folders(platform, env, home)
    const seen = new Set()
    const merged = []
    for (const dir of [...defaults, ...customFolders]) {
      const norm = resolve(dir)
      const key = platform === 'win32' ? norm.toLowerCase() : norm
      if (!seen.has(key)) {
        seen.add(key)
        merged.push(norm)
      }
    }
    return merged
  }

  function assertAuthorizedPath(pluginPath) {
    if (typeof pluginPath !== 'string' || !pluginPath.trim()) {
      throw new Error('Plugin path is required')
    }
    const folders = allFolders()
    const allowed = folders.some(dir => isWithinFolder(pluginPath, dir))
    if (!allowed) {
      throw new Error(`Plugin path is outside authorized VST3 folders: ${pluginPath}`)
    }
  }

  function rejectAllPending(err) {
    for (const [, entry] of pending) {
      entry.reject(err)
    }
    pending.clear()
  }

  function ensureProcess() {
    if (proc && !proc.killed) return proc
    proc = spawn(pythonBin, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] })
    buffer = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', chunk => {
      buffer += chunk
      let idx
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch (_) { continue }
        const entry = pending.get(msg.id)
        if (!entry) continue
        pending.delete(msg.id)
        if (msg.error) entry.reject(new Error(msg.error))
        else entry.resolve(msg.result)
      }
    })
    proc.on('error', err => {
      proc = null
      rejectAllPending(err)
    })
    proc.on('exit', code => {
      proc = null
      rejectAllPending(new Error(`VST3 host exited (code ${code})`))
    })
    return proc
  }

  function call(method, params = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
      let child
      try {
        child = ensureProcess()
      } catch (err) {
        rejectPromise(err)
        return
      }
      const id = ++seq
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise })
      try {
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      } catch (err) {
        pending.delete(id)
        rejectPromise(err)
      }
    })
  }

  return {
    async available() {
      try {
        const res = await call('ping')
        return { available: Boolean(res?.ok), backend: res?.backend || 'pedalboard', version: res?.version || null, liveAudio: Boolean(res?.liveAudio), error: res?.error || null }
      } catch (err) {
        return { available: false, backend: 'pedalboard', version: null, liveAudio: false, error: err.message }
      }
    },

    async listAudioDevices() {
      try {
        return await call('listAudioDevices')
      } catch (err) {
        return { available: false, error: err.message, inputs: [], outputs: [], defaultInputId: null, defaultOutputId: null }
      }
    },

    async listFolders() {
      await ensureLoaded()
      const defaults = defaultVst3Folders(platform, env, home).map(p => resolve(p))
      const defaultSet = new Set(defaults.map(p => (platform === 'win32' ? p.toLowerCase() : p)))
      return allFolders().map(dir => {
        const key = platform === 'win32' ? dir.toLowerCase() : dir
        return { path: dir, builtin: defaultSet.has(key), exists: pathExists(dir) }
      })
    },

    async addFolder(folderPath) {
      await ensureLoaded()
      const norm = resolve(folderPath)
      const key = platform === 'win32' ? norm.toLowerCase() : norm
      const exists = allFolders().some(d => (platform === 'win32' ? d.toLowerCase() : d) === key)
      if (!exists) {
        customFolders.push(norm)
        await persistFolders()
      }
      return this.listFolders()
    },

    async removeFolder(folderPath) {
      await ensureLoaded()
      const norm = resolve(folderPath)
      const key = platform === 'win32' ? norm.toLowerCase() : norm
      customFolders = customFolders.filter(d => (platform === 'win32' ? resolve(d).toLowerCase() : resolve(d)) !== key)
      await persistFolders()
      return this.listFolders()
    },

    async list() {
      await ensureLoaded()
      return cachedPlugins
    },

    async scan() {
      await ensureLoaded()
      const folders = allFolders().filter(dir => pathExists(dir))
      const res = await call('scan', { folders })
      cachedPlugins = (res?.plugins || []).map(normalizePluginDescriptor)
      await persistCache()
      return { plugins: cachedPlugins, errors: res?.errors || [] }
    },

    async load(opts) {
      await ensureLoaded()
      assertAuthorizedPath(opts?.path)
      return call('load', opts)
    },

    async unload(instanceId) {
      return call('unload', { instanceId })
    },

    async setParam(instanceId, paramId, value) {
      return call('setParam', { instanceId, paramId, value })
    },

    async getState(instanceId) {
      return call('getState', { instanceId })
    },

    async setState(instanceId, stateBase64) {
      return call('setState', { instanceId, stateBase64 })
    },

    async openEditor(instanceId, opts = {}) {
      return call('openEditor', { instanceId, ...(opts || {}) })
    },

    async renderInstrument(opts) {
      return call('renderInstrument', opts)
    },

    async processEffect(opts) {
      return call('processEffect', opts)
    },

    async shutdown() {
      if (!proc) return
      try { await call('shutdown') } catch (_) {}
      try { proc?.kill() } catch (_) {}
      proc = null
    },
  }
}

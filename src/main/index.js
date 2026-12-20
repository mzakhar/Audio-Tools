import { app, BrowserWindow, ipcMain, dialog, safeStorage, shell } from 'electron'
import { join, resolve, dirname, relative } from 'path'
import { readFile, writeFile, mkdir, copyFile, stat } from 'fs/promises'
import { fileURLToPath } from 'url'
import { importSf2Pack, importSf2Preset, listInstrumentPacks, readInstrumentSample } from './instrument-packs.js'
import { addSoundFontFolder, listSoundFontFolders, removeSoundFontFolder, scanSoundFontFolders } from './soundfont-folders.js'
import { loadConnections, saveConnections } from './music-discovery/connections.js'
import { createDiscoveryService } from './music-discovery/index.js'
import { createAssistantService } from './daw-assistant.js'
import { linkLead, listLeads, saveLead } from './music-discovery/leads.js'
import { safeOpenUrl } from '../shared/music-discovery/contracts.js'
import { loadFreesound, saveFreesound } from './music-discovery/freesound-connection.js'
import { freesoundPreviewUrl } from './music-discovery/freesound.js'
import { readFm1Flash, writeFm1Flash, createProjectDirs } from './fm1-flash-files.js'
import { readSample, writeSample, listSamples } from './project-samples.js'
import { loadFm1Catalog, importFm1Catalog } from './fm1-catalogs.js'
import { downloadFm1Firmware } from '../shared/fm1-download.js'
import { createPluginHost } from './plugin-host.js'
import { existsSync } from 'fs'
import { startAgentBridge } from './agent-bridge.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const isDev = !!process.env.ELECTRON_RENDERER_URL
let discoveryService = null
let assistantService = null
let pluginHostService = null

function pluginHost() {
  if (!pluginHostService) {
    const devScript = join(__dirname, '../../scripts/vst3-host.py')
    const prodScript = join(process.resourcesPath || '', 'scripts/vst3-host.py')
    const scriptPath = existsSync(devScript) ? devScript : prodScript
    pluginHostService = createPluginHost({ userDataDir: app.getPath('userData'), scriptPath })
  }
  return pluginHostService
}

async function discovery() {
  if (!discoveryService) discoveryService = createDiscoveryService({
    connections: await loadConnections(app.getPath('userData'), safeStorage),
    freesound: await loadFreesound(app.getPath('userData'), safeStorage),
  })
  return discoveryService
}

// Same provider connections discovery uses — this feature adds no settings
// of its own. Reset alongside discoveryService whenever connections change.
async function assistant() {
  if (!assistantService) assistantService = createAssistantService({
    connections: await loadConnections(app.getPath('userData'), safeStorage),
  })
  return assistantService
}

async function configureDiscovery({ freesoundToken, openaiKey, model, providerUrl, providerKey, providerModel }) {
  if (typeof freesoundToken !== 'string') throw new Error('Freesound API key is required')
  const userData = app.getPath('userData')
  await saveFreesound(userData, freesoundToken, safeStorage)
  const connections = await loadConnections(userData, safeStorage)
  let next = connections
  if (typeof openaiKey === 'string' && openaiKey.trim()) next = [...next.filter(connection => connection.id !== 'openai'), {
      id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com',
      model: typeof model === 'string' && model.trim() ? model.trim() : 'gpt-5.6-luna', auth: openaiKey,
      capabilities: { structuredOutput: true }
    }]
  if (typeof providerKey === 'string' && providerKey.trim()) {
    if (typeof providerUrl !== 'string' || !providerUrl.trim()) throw new Error('Provider URL is required')
    next = [...next.filter(connection => connection.id !== 'provider'), {
      id: 'provider', name: 'Personal provider', baseUrl: providerUrl.trim(),
      model: typeof providerModel === 'string' && providerModel.trim() ? providerModel.trim() : (typeof model === 'string' && model.trim() ? model.trim() : 'gpt-5.6-luna'),
      auth: providerKey, capabilities: { structuredOutput: true, webSearch: true },
    }]
  }
  if (next !== connections) await saveConnections(userData, next, safeStorage)
  discoveryService = null
  assistantService = null
}

// Auto-updater — only active in packaged builds (not dev)
function getAutoUpdater() {
  if (isDev) return null
  try {
    // electron-updater is an optional runtime dependency
    // eslint-disable-next-line
    const { autoUpdater } = require('electron-updater')
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    return autoUpdater
  } catch (e) {
    return null
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      preload: join(__dirname, '../preload/index.js'),
    },
  })

  if (isDev) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)

  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  win.once('ready-to-show', () => {
    const updater = getAutoUpdater()
    if (updater) {
      updater.checkForUpdatesAndNotify().catch(() => {
        // Silent failure — update server may not be reachable
      })
    }
  })
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) { if (win.isMinimized()) win.restore(); win.focus() }
  })

  app.whenReady().then(() => {
    createWindow()
    if (process.env.SYNTH_AGENT_BRIDGE !== '0') {
      let stop
      let quitting = false
      app.once('quit', () => {
        quitting = true
        stop?.()
      })
      startAgentBridge({
        getWindow: () => BrowserWindow.getAllWindows()[0],
        userDataDir: app.getPath('userData'),
        ipcMain
      }).then(close => {
        if (quitting) close()
        else stop = close
      }).catch(error => console.warn('Could not start the agent bridge:', error.message))
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  pluginHostService?.shutdown().catch(() => {})
})

// ─── Path validation helper ───────────────────────────────────────────────────
function assertPathWithin(filePath, allowedDir) {
  const resolved = resolve(filePath)
  const base = resolve(allowedDir)
  const rel = relative(base, resolved)
  if (rel.startsWith('..') || resolve(base, rel) !== resolved) {
    throw new Error(`Path traversal detected: ${filePath}`)
  }
  return resolved
}

// ─── IPC handlers ─────────────────────────────────────────────────────────────

ipcMain.handle('fs:readProject', async (_event, dirPath) => {
  const projectFile = assertPathWithin(join(dirPath, 'project.json'), dirPath)
  const data = await readFile(projectFile, 'utf-8')
  return JSON.parse(data)
})

ipcMain.handle('fs:writeProject', async (_event, dirPath, json) => {
  const resolvedDir = resolve(dirPath)
  await mkdir(resolvedDir, { recursive: true })
  const projectFile = assertPathWithin(join(resolvedDir, 'project.json'), resolvedDir)
  await writeFile(projectFile, JSON.stringify(json, null, 2), 'utf-8')
})

ipcMain.handle('fs:importAudio', async (_event, srcPath, projectDir) => {
  const resolvedSrc = resolve(srcPath)
  const resolvedDir = resolve(projectDir)
  const audioDir = join(resolvedDir, 'audio')
  await mkdir(audioDir, { recursive: true })
  const filename = resolvedSrc.split(/[\\/]/).pop()
  const destPath = assertPathWithin(join(audioDir, filename), audioDir)
  await copyFile(resolvedSrc, destPath)
  return join('audio', filename)
})

ipcMain.handle('fs:exportWav', async (event, buffer, defaultName) => {
  const { filePath, canceled } = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
    defaultPath: defaultName || 'recording.wav',
    filters: [{ name: 'WAV Audio', extensions: ['wav'] }],
  })
  if (canceled || !filePath) return null
  await writeFile(filePath, Buffer.from(buffer))
  return filePath
})

// Project folders this process's own open dialog returned (New / Open both pick one there); the
// handlers that write into a renderer-named project folder accept only those.
// ponytail: readProject / writeProject / importAudio / readAudioBytes still take any folder; extend projectDirs.check to them when touched
const projectDirs = createProjectDirs()

ipcMain.handle('fs:saveRecording', async (_event, projectDir, buffer, filename) => {
  projectDirs.check(projectDir)
  if (typeof projectDir !== 'string' || !/^[\w.-]+\.wav$/i.test(filename)) throw new Error('Invalid recording destination')
  const recordingsDir = assertPathWithin(join(resolve(projectDir), 'recordings'), projectDir)
  const filePath = assertPathWithin(join(recordingsDir, filename), recordingsDir)
  await mkdir(recordingsDir, { recursive: true })
  await writeFile(filePath, Buffer.from(buffer))
  return filePath
})

ipcMain.handle('fs:writeFm1Flash', (_event, projectDir, name, bytes) => writeFm1Flash(projectDirs.check(projectDir), name, bytes))
ipcMain.handle('fs:readFm1Flash', (_event, projectDir, name) => readFm1Flash(projectDirs.check(projectDir), name))
ipcMain.handle('fs:writeSample', (_event, projectDir, id, bytes) => writeSample(projectDirs.check(projectDir), id, bytes))
ipcMain.handle('fs:readSample', (_event, projectDir, id) => readSample(projectDirs.check(projectDir), id))
ipcMain.handle('fs:listSamples', (_event, projectDir) => listSamples(projectDirs.check(projectDir)))

ipcMain.handle('fs:importRackPatch', async () => {
  const { filePaths, canceled } = await dialog.showOpenDialog({ filters: [{ name: 'Synth Rack Patch', extensions: ['synthrack'] }], properties: ['openFile'] })
  return canceled || !filePaths[0] ? null : readFile(filePaths[0], 'utf-8')
})

ipcMain.handle('fs:exportRackPatch', async (_event, json, defaultName) => {
  const { filePath, canceled } = await dialog.showSaveDialog({ defaultPath: defaultName, filters: [{ name: 'Synth Rack Patch', extensions: ['synthrack'] }] })
  if (canceled || !filePath) return null
  await writeFile(filePath, json, 'utf-8')
  return filePath
})

const fm1Downloads = new Map()
ipcMain.handle('fm1:importCatalog', async () => {
  const { filePaths, canceled } = await dialog.showOpenDialog({ filters: [{ name: 'FM-1 catalog', extensions: ['json'] }], properties: ['openFile'] })
  if (canceled || !filePaths[0]) return null
  if ((await stat(filePaths[0])).size > 2 * 1024 * 1024) throw new Error('Catalog is over 2 MB')
  const data = await readFile(filePaths[0])
  if (data.byteLength > 2 * 1024 * 1024) throw new Error('Catalog is over 2 MB')
  return importFm1Catalog(app.getPath('userData'), data.toString('utf8'))
})
ipcMain.handle('fm1:download', async (event, catalogId, entryId, requestId) => {
  if (typeof requestId !== 'string' || requestId.length > 100 || !requestId) throw new Error('Invalid request')
  const key = `${event.sender.id}:${requestId}`
  if (fm1Downloads.has(key)) throw new Error('Download already running')
  const controller = new AbortController()
  fm1Downloads.set(key, controller)
  try {
    const catalog = await loadFm1Catalog(app.getPath('userData'), catalogId)
    return await downloadFm1Firmware(entryId, catalog, { signal: controller.signal, onProgress: (loaded, total) => {
      if (!event.sender.isDestroyed()) event.sender.send('fm1:progress', { requestId, loaded, total })
    } })
  } finally { fm1Downloads.delete(key) }
})
ipcMain.handle('fm1:cancel', (event, requestId) => fm1Downloads.get(`${event.sender.id}:${requestId}`)?.abort())

ipcMain.handle('dialog:showOpen', async (_event, options) => {
  const result = await dialog.showOpenDialog(options)
  projectDirs.allowFromDialog(options, result)
  return result
})

ipcMain.handle('dialog:showSave', async (_event, options) => {
  return dialog.showSaveDialog(options)
})

ipcMain.handle('fs:readAudioBytes', async (_event, dirPath, relPath) => {
  const resolvedDir = resolve(dirPath)
  const fullPath = assertPathWithin(resolve(resolvedDir, relPath), resolvedDir)
  const buf = await readFile(fullPath)
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
})

ipcMain.handle('instrumentPacks:list', () => listInstrumentPacks(app.getPath('userData')))

ipcMain.handle('instrumentPacks:importSf2', async () => {
  const { filePaths, canceled } = await dialog.showOpenDialog({
    filters: [{ name: 'SoundFont', extensions: ['sf2', 'sf3'] }],
    properties: ['openFile'],
  })
  if (canceled || !filePaths[0]) return null
  return importSf2Pack(app.getPath('userData'), filePaths[0])
})

ipcMain.handle('instrumentPacks:readSample', (_event, packId, version, sampleId) => {
  return readInstrumentSample(app.getPath('userData'), packId, version, sampleId)
})

// Registered bank folders are read-only inputs picked by the user, so they sit
// outside the pack root by design; everything written still goes under userData.
ipcMain.handle('instrumentPacks:addFolder', async () => {
  const { filePaths, canceled } = await dialog.showOpenDialog({ properties: ['openDirectory'] })
  if (canceled || !filePaths[0]) return null
  return addSoundFontFolder(app.getPath('userData'), filePaths[0])
})

ipcMain.handle('instrumentPacks:listFolders', () => listSoundFontFolders(app.getPath('userData')))

ipcMain.handle('instrumentPacks:removeFolder', (_event, folderPath) => {
  return removeSoundFontFolder(app.getPath('userData'), folderPath)
})

ipcMain.handle('instrumentPacks:scanFolders', () => scanSoundFontFolders(app.getPath('userData')))

ipcMain.handle('instrumentPacks:importPreset', (_event, sourcePath, presetIndex) => {
  return importSf2Preset(app.getPath('userData'), sourcePath, presetIndex)
})

ipcMain.handle('musicDiscovery:available', async () => (await discovery()).available())

ipcMain.handle('musicDiscovery:configure', async (_event, config) => {
  await configureDiscovery(config || {})
  return (await discovery()).available()
})

ipcMain.handle('musicDiscovery:run', async (event, request) => {
  const service = await discovery()
  return service.start(request || {}, payload => event.sender.send('musicDiscovery:event', payload))
})

ipcMain.handle('musicDiscovery:cancel', async (_event, runId) => (await discovery()).cancel(runId))

ipcMain.handle('musicDiscovery:open', async (_event, candidate) => {
  const url = safeOpenUrl(candidate)
  if (!url) throw new Error('Unsafe discovery link')
  await shell.openExternal(url)
})

ipcMain.handle('musicDiscovery:preview', (_event, candidate) => {
  const url = freesoundPreviewUrl(candidate)
  if (!url) throw new Error('Unsafe Freesound preview')
  return url
})

ipcMain.handle('musicDiscovery:listLeads', () => listLeads(app.getPath('userData')))
ipcMain.handle('musicDiscovery:saveLead', (_event, lead) => saveLead(app.getPath('userData'), lead || {}))
ipcMain.handle('musicDiscovery:linkLead', (_event, leadId, importedPreset) => linkLead(app.getPath('userData'), leadId, importedPreset))

ipcMain.handle('dawAssistant:available', async () => (await assistant()).available())
ipcMain.handle('dawAssistant:propose', async (_event, request) => (await assistant()).propose(request || {}))
ipcMain.handle('dawAssistant:ask', async (_event, request) => (await assistant()).ask(request || {}))

ipcMain.handle('dawPlugins:available', () => pluginHost().available())
ipcMain.handle('dawPlugins:listAudioDevices', () => pluginHost().listAudioDevices())
ipcMain.handle('dawPlugins:listFolders', () => pluginHost().listFolders())
ipcMain.handle('dawPlugins:addFolder', async () => {
  const { filePaths, canceled } = await dialog.showOpenDialog({ properties: ['openDirectory'] })
  if (canceled || !filePaths[0]) return null
  return pluginHost().addFolder(filePaths[0])
})
ipcMain.handle('dawPlugins:removeFolder', (_event, folderPath) => pluginHost().removeFolder(folderPath))
ipcMain.handle('dawPlugins:list', () => pluginHost().list())
ipcMain.handle('dawPlugins:scan', () => pluginHost().scan())
ipcMain.handle('dawPlugins:load', (_event, opts) => pluginHost().load(opts || {}))
ipcMain.handle('dawPlugins:unload', (_event, instanceId) => pluginHost().unload(instanceId))
ipcMain.handle('dawPlugins:setParam', (_event, instanceId, paramId, value) => pluginHost().setParam(instanceId, paramId, value))
ipcMain.handle('dawPlugins:getState', (_event, instanceId) => pluginHost().getState(instanceId))
ipcMain.handle('dawPlugins:setState', (_event, instanceId, stateBase64) => pluginHost().setState(instanceId, stateBase64))
ipcMain.handle('dawPlugins:openEditor', (_event, instanceId, opts) => pluginHost().openEditor(instanceId, opts || {}))
ipcMain.handle('dawPlugins:renderInstrument', (_event, opts) => pluginHost().renderInstrument(opts || {}))
ipcMain.handle('dawPlugins:processEffect', (_event, opts) => pluginHost().processEffect(opts || {}))

import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('agentBridge', {
  onRequest: fn => {
    const listener = (_event, message) => fn(message)
    ipcRenderer.on('agentBridge:request', listener)
    return () => ipcRenderer.removeListener('agentBridge:request', listener)
  },
  reply: message => ipcRenderer.send('agentBridge:reply', message)
})

contextBridge.exposeInMainWorld('electronFS', {
  readProject: (dirPath) => ipcRenderer.invoke('fs:readProject', dirPath),
  writeProject: (dirPath, json) => ipcRenderer.invoke('fs:writeProject', dirPath, json),
  importAudio: (srcPath, projectDir) => ipcRenderer.invoke('fs:importAudio', srcPath, projectDir),
  exportWav: (buffer, defaultName) => ipcRenderer.invoke('fs:exportWav', buffer, defaultName),
  saveRecording: (projectDir, buffer, filename) => ipcRenderer.invoke('fs:saveRecording', projectDir, buffer, filename),
  writeFm1Flash: (projectDir, name, bytes) => ipcRenderer.invoke('fs:writeFm1Flash', projectDir, name, bytes),
  readFm1Flash: (projectDir, name) => ipcRenderer.invoke('fs:readFm1Flash', projectDir, name),
  writeSample: (projectDir, id, bytes) => ipcRenderer.invoke('fs:writeSample', projectDir, id, bytes),
  readSample: (projectDir, id) => ipcRenderer.invoke('fs:readSample', projectDir, id),
  listSamples: projectDir => ipcRenderer.invoke('fs:listSamples', projectDir),
  importRackPatch: () => ipcRenderer.invoke('fs:importRackPatch'),
  exportRackPatch: (json, defaultName) => ipcRenderer.invoke('fs:exportRackPatch', json, defaultName),
  showOpenDialog: (options) => ipcRenderer.invoke('dialog:showOpen', options),
  showSaveDialog: (options) => ipcRenderer.invoke('dialog:showSave', options),
  readAudioBytes: (dirPath, relPath) => ipcRenderer.invoke('fs:readAudioBytes', dirPath, relPath),
  listInstrumentPacks: () => ipcRenderer.invoke('instrumentPacks:list'),
  importSf2Pack: () => ipcRenderer.invoke('instrumentPacks:importSf2'),
  readInstrumentSample: (packId, version, sampleId) => ipcRenderer.invoke('instrumentPacks:readSample', packId, version, sampleId),
  addSoundFontFolder: () => ipcRenderer.invoke('instrumentPacks:addFolder'),
  listSoundFontFolders: () => ipcRenderer.invoke('instrumentPacks:listFolders'),
  removeSoundFontFolder: (folderPath) => ipcRenderer.invoke('instrumentPacks:removeFolder', folderPath),
  scanSoundFontFolders: () => ipcRenderer.invoke('instrumentPacks:scanFolders'),
  importSf2Preset: (sourcePath, presetIndex) => ipcRenderer.invoke('instrumentPacks:importPreset', sourcePath, presetIndex),
})

contextBridge.exposeInMainWorld('musicDiscovery', {
  available: () => ipcRenderer.invoke('musicDiscovery:available'),
  configure: config => ipcRenderer.invoke('musicDiscovery:configure', config),
  run: (brief, providerId) => ipcRenderer.invoke('musicDiscovery:run', { brief, providerId }),
  cancel: runId => ipcRenderer.invoke('musicDiscovery:cancel', runId),
  open: candidate => ipcRenderer.invoke('musicDiscovery:open', candidate),
  preview: candidate => ipcRenderer.invoke('musicDiscovery:preview', candidate),
  listLeads: () => ipcRenderer.invoke('musicDiscovery:listLeads'),
  saveLead: lead => ipcRenderer.invoke('musicDiscovery:saveLead', lead),
  linkLead: (leadId, importedPreset) => ipcRenderer.invoke('musicDiscovery:linkLead', leadId, importedPreset),
  onEvent: listener => {
    const callback = (_event, payload) => listener(payload)
    ipcRenderer.on('musicDiscovery:event', callback)
    return () => ipcRenderer.removeListener('musicDiscovery:event', callback)
  },
})

contextBridge.exposeInMainWorld('dawAssistant', {
  available: () => ipcRenderer.invoke('dawAssistant:available'),
  propose: (prompt, digest, providerId) => ipcRenderer.invoke('dawAssistant:propose', { prompt, digest, providerId }),
  ask: (prompt, digest) => ipcRenderer.invoke('dawAssistant:ask', { prompt, digest }),
})

contextBridge.exposeInMainWorld('fm1Firmware', {
  importCatalog: () => ipcRenderer.invoke('fm1:importCatalog'),
  download: (catalogId, entryId, requestId) => ipcRenderer.invoke('fm1:download', catalogId, entryId, requestId),
  cancel: requestId => ipcRenderer.invoke('fm1:cancel', requestId),
  onProgress: listener => {
    const callback = (_event, payload) => listener(payload)
    ipcRenderer.on('fm1:progress', callback)
    return () => ipcRenderer.removeListener('fm1:progress', callback)
  },
})

contextBridge.exposeInMainWorld('dawPlugins', {
  available: () => ipcRenderer.invoke('dawPlugins:available'),
  listAudioDevices: () => ipcRenderer.invoke('dawPlugins:listAudioDevices'),
  listFolders: () => ipcRenderer.invoke('dawPlugins:listFolders'),
  addFolder: () => ipcRenderer.invoke('dawPlugins:addFolder'),
  removeFolder: folderPath => ipcRenderer.invoke('dawPlugins:removeFolder', folderPath),
  list: () => ipcRenderer.invoke('dawPlugins:list'),
  scan: () => ipcRenderer.invoke('dawPlugins:scan'),
  load: opts => ipcRenderer.invoke('dawPlugins:load', opts),
  unload: instanceId => ipcRenderer.invoke('dawPlugins:unload', instanceId),
  setParam: (instanceId, paramId, value) => ipcRenderer.invoke('dawPlugins:setParam', instanceId, paramId, value),
  getState: instanceId => ipcRenderer.invoke('dawPlugins:getState', instanceId),
  setState: (instanceId, stateBase64) => ipcRenderer.invoke('dawPlugins:setState', instanceId, stateBase64),
  openEditor: (instanceId, opts) => ipcRenderer.invoke('dawPlugins:openEditor', instanceId, opts),
  renderInstrument: opts => ipcRenderer.invoke('dawPlugins:renderInstrument', opts),
  processEffect: opts => ipcRenderer.invoke('dawPlugins:processEffect', opts),
})

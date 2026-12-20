/**
 * plugin-registry.js
 * Unified DAW plugin catalog combining built-in Web Audio plugins and
 * Electron Desktop native VST3 plugins (via window.dawPlugins).
 */

import { normalizePluginDescriptor } from '../../../shared/plugin-contract.js'
import { listWebPlugins } from './web-plugins.js'

const AUDIO_PREF_KEY = 'synth_vst3AudioPrefs'

function readAudioPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(AUDIO_PREF_KEY))
    return raw && typeof raw === 'object' ? raw : {}
  } catch (_) {
    return {}
  }
}

function writeAudioPrefs(prefs) {
  try { localStorage.setItem(AUDIO_PREF_KEY, JSON.stringify(prefs)) } catch (_) {}
}

export function createPluginRegistry({
  nativeBridge = (typeof window !== 'undefined' ? window.dawPlugins : null) || null,
} = {}) {
  const webPlugins = listWebPlugins()
  let nativePlugins = []
  let nativeStatus = { available: false, backend: null, version: null, liveAudio: false, error: null }
  let audioDevices = { available: false, inputs: [], outputs: [], defaultInputId: null, defaultOutputId: null }
  let audioPrefs = { inputDeviceId: null, outputDeviceId: null, enableInput: true, ...readAudioPrefs() }
  let folders = []
  const listeners = new Set()

  const emit = () => {
    for (const cb of listeners) {
      try { cb() } catch (_) {}
    }
  }

  const all = () => [...webPlugins, ...nativePlugins]

  return {
    hasNativeBridge: () => Boolean(nativeBridge),
    nativeStatus: () => nativeStatus,
    audioDevices: () => audioDevices,
    audioConfig: () => ({ ...audioPrefs }),
    setAudioConfig(patch = {}) {
      audioPrefs = { ...audioPrefs, ...patch }
      writeAudioPrefs(audioPrefs)
      emit()
      return { ...audioPrefs }
    },
    folders: () => folders,
    list: () => all(),
    instruments: () => all().filter(p => p.isInstrument),
    effects: () => all().filter(p => p.isEffect),
    byId: id => all().find(p => p.id === id) || null,
    subscribe(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },

    async refresh() {
      if (!nativeBridge) {
        nativeStatus = { available: false, backend: null, version: null, error: 'Web mode' }
        nativePlugins = []
        folders = []
        emit()
        return all()
      }
      try {
        nativeStatus = await nativeBridge.available()
      } catch (err) {
        nativeStatus = { available: false, backend: 'pedalboard', version: null, error: err.message }
      }
      try {
        folders = (await nativeBridge.listFolders()) || []
      } catch (_) {
        folders = []
      }
      try {
        const listed = (await nativeBridge.list()) || []
        nativePlugins = listed.map(normalizePluginDescriptor)
      } catch (_) {
        nativePlugins = []
      }
      if (typeof nativeBridge.listAudioDevices === 'function') {
        try {
          audioDevices = (await nativeBridge.listAudioDevices()) || audioDevices
        } catch (_) {}
      }
      emit()
      return all()
    },

    async scan() {
      if (!nativeBridge) return { plugins: all(), errors: [] }
      const res = await nativeBridge.scan()
      nativePlugins = (res?.plugins || []).map(normalizePluginDescriptor)
      try {
        folders = (await nativeBridge.listFolders()) || folders
      } catch (_) {}
      emit()
      return { plugins: all(), errors: res?.errors || [] }
    },

    async addFolder() {
      if (!nativeBridge) return folders
      const next = await nativeBridge.addFolder()
      if (Array.isArray(next)) {
        folders = next
        emit()
      }
      return folders
    },

    async removeFolder(folderPath) {
      if (!nativeBridge) return folders
      const next = await nativeBridge.removeFolder(folderPath)
      if (Array.isArray(next)) {
        folders = next
        emit()
      }
      return folders
    },
  }
}

export const defaultPluginRegistry = createPluginRegistry()

/**
 * plugin-session.js
 * Audio runtime for DAW plugins (Web Audio + native VST3 via IPC).
 *
 * - Web plugins run directly on AudioContext / OfflineAudioContext.
 * - VST3 instrument plugins render stereo Float32 blocks through the native
 *   host and schedule them as AudioBufferSourceNodes onto AudioContext.
 * - VST3 effect plugins bridge stereo audio blocks through the native host
 *   and fall back to clean bypass passthrough when unavailable (e.g. Web mode).
 */

import { createWebPluginEffect, createWebPluginInstrument } from './web-plugins.js'

let _instSeq = 0
const nextInstanceId = prefix => `${prefix}-${++_instSeq}-${Date.now()}`

export function base64ToFloat32(b64) {
  const binary = typeof atob === 'function'
    ? atob(b64)
    : Buffer.from(b64, 'base64').toString('binary')
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Float32Array(bytes.buffer)
}

export function float32ToBase64(arr) {
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)
  if (typeof btoa !== 'function') return Buffer.from(bytes).toString('base64')
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

/**
 * Create a live playable instrument adapter for a `type: 'plugin'` descriptor.
 */
export function createPluginInstrument(descriptor, {
  ctx,
  output,
  nativeBridge = (typeof window !== 'undefined' ? window.dawPlugins : null) || null,
  onStatus,
} = {}) {
  if (!descriptor || descriptor.type !== 'plugin') return null

  // Web plugin: synchronous Web Audio voice factory
  if (descriptor.format === 'web') {
    const inst = createWebPluginInstrument(ctx, output, descriptor.pluginId, descriptor.params || {})
    if (!inst) {
      onStatus?.('Missing web plugin')
      return null
    }
    return {
      ...inst,
      format: 'web',
      pluginId: descriptor.pluginId,
      setParam: (id, value) => inst.setParam?.(id, value),
      openEditor: async () => null,
      getState: async () => ({ stateBase64: null, params: { ...(descriptor.params || {}) } }),
    }
  }

  // Native VST3 plugin (requires Electron desktop bridge)
  if (!nativeBridge || !descriptor.path) {
    onStatus?.('VST3 requires Synth Desktop')
    return {
      format: 'vst3',
      pluginId: descriptor.pluginId,
      unavailable: true,
      noteOn() {},
      noteOff() {},
      send() {},
      setParam() {},
      openEditor: async () => null,
      getState: async () => null,
      dispose() {},
    }
  }

  const instanceId = nextInstanceId('vst3-inst')
  const gain = ctx.createGain()
  gain.connect(output)
  const sources = new Set()
  let disposed = false
  let loaded = false
  let loading = null
  const pendingEvents = []
  let pumpTimer = null
  let rendering = false
  let nextStartTime = 0
  const BLOCK_SEC = 0.06

  function ensureLoaded() {
    if (loaded) return Promise.resolve(true)
    if (loading) return loading
    onStatus?.(`Loading ${descriptor.name || 'VST3'}…`)
    loading = nativeBridge.load({
      instanceId,
      path: descriptor.path,
      pluginName: descriptor.pluginName || null,
      sampleRate: ctx.sampleRate || 44100,
      stateBase64: descriptor.state || null,
      params: descriptor.params || {},
    }).then(() => {
      if (disposed) {
        nativeBridge.unload(instanceId).catch(() => {})
        return false
      }
      loaded = true
      onStatus?.('')
      return true
    }).catch(err => {
      onStatus?.(`VST3 error: ${err.message}`)
      loading = null
      return false
    })
    return loading
  }

  async function renderBatch() {
    if (disposed || rendering || !loaded || pendingEvents.length === 0) return
    rendering = true
    const batch = pendingEvents.splice(0, pendingEvents.length)
    const now = ctx.currentTime
    const baseTime = Math.min(...batch.map(e => e.time), now)
    const maxOffset = Math.max(...batch.map(e => Math.max(0, e.time - baseTime)), 0)
    const durationSec = Math.max(BLOCK_SEC, Math.min(2.0, maxOffset + 0.35))
    const events = batch.map(e => ({
      bytes: e.bytes,
      offsetSec: Math.max(0, e.time - baseTime),
    }))
    try {
      const res = await nativeBridge.renderInstrument({
        instanceId,
        events,
        durationSec,
        sampleRate: ctx.sampleRate || 44100,
      })
      if (disposed || !res?.audioBase64 || !res.frames) return
      const pcm = base64ToFloat32(res.audioBase64)
      const channels = Math.max(1, Math.min(2, res.channels || 2))
      const frames = res.frames
      const buffer = ctx.createBuffer(channels, frames, ctx.sampleRate || 44100)
      for (let ch = 0; ch < channels; ch++) {
        buffer.getChannelData(ch).set(pcm.subarray(ch * frames, (ch + 1) * frames))
      }
      const src = ctx.createBufferSource()
      src.buffer = buffer
      src.connect(gain)
      const startAt = Math.max(ctx.currentTime + 0.005, baseTime, nextStartTime)
      nextStartTime = startAt + frames / (ctx.sampleRate || 44100)
      sources.add(src)
      src.onended = () => {
        sources.delete(src)
        try { src.disconnect() } catch (_) {}
      }
      src.start(startAt)
    } catch (err) {
      onStatus?.(`VST3 render error: ${err.message}`)
    } finally {
      rendering = false
      if (!disposed && pendingEvents.length > 0) schedulePump()
    }
  }

  function schedulePump() {
    if (pumpTimer || disposed) return
    pumpTimer = setTimeout(() => {
      pumpTimer = null
      renderBatch()
    }, 8)
  }

  function queueMidi(bytes, time) {
    if (disposed) return
    pendingEvents.push({ bytes, time: Math.max(time ?? 0, ctx.currentTime) })
    ensureLoaded().then(ok => {
      if (ok) schedulePump()
    })
  }

  return {
    format: 'vst3',
    pluginId: descriptor.pluginId,
    instanceId,
    prewarm: () => ensureLoaded(),
    noteOn(pitch, velocity = 100, time = ctx.currentTime) {
      const velByte = velocity <= 1 ? Math.round(velocity * 127) : Math.round(velocity)
      queueMidi([0x90, pitch & 0x7f, Math.max(1, Math.min(127, velByte))], time)
    },
    noteOff(pitch, time = ctx.currentTime) {
      queueMidi([0x80, pitch & 0x7f, 0], time)
    },
    send(event) {
      if (event?.type === 'pitch-bend') {
        const val = Math.max(0, Math.min(16383, Math.round(((event.value || 0) + 1) * 8191.5)))
        queueMidi([0xe0, val & 0x7f, (val >> 7) & 0x7f], ctx.currentTime)
      } else if (event?.type === 'mod') {
        queueMidi([0xb0, 1, Math.max(0, Math.min(127, Math.round((event.value || 0) * 127)))], ctx.currentTime)
      }
    },
    async setParam(paramId, value) {
      const ok = await ensureLoaded()
      if (!ok || disposed) return null
      return nativeBridge.setParam(instanceId, paramId, value)
    },
    async openEditor(opts = {}) {
      const ok = await ensureLoaded()
      if (!ok || disposed) return null
      return nativeBridge.openEditor(instanceId, opts)
    },
    async getState() {
      if (!loaded || disposed) return null
      return nativeBridge.getState(instanceId)
    },
    dispose() {
      disposed = true
      if (pumpTimer) { clearTimeout(pumpTimer); pumpTimer = null }
      pendingEvents.length = 0
      for (const src of sources) {
        try { src.stop() } catch (_) {}
        try { src.disconnect() } catch (_) {}
      }
      sources.clear()
      try { gain.disconnect() } catch (_) {}
      if (loaded || loading) {
        nativeBridge.unload(instanceId).catch(() => {})
      }
      loaded = false
    },
  }
}

/**
 * Create a mixer insert effect node for `type: 'plugin'`.
 */
export function createPluginEffectNode(ctx, params = {}, {
  nativeBridge = (typeof window !== 'undefined' ? window.dawPlugins : null) || null,
} = {}) {
  const format = params.format || 'web'
  const values = { ...(params.values || {}) }

  if (format === 'web') {
    const fx = createWebPluginEffect(ctx, params.pluginId, values)
    if (!fx) {
      const passthrough = ctx.createGain()
      return {
        inputNode: passthrough,
        outputNode: passthrough,
        internalNodes: [passthrough],
        params: { ...params, values },
        warning: `Missing web plugin: ${params.pluginId}`,
        setParam() {},
        setBypass() {},
        dispose() { try { passthrough.disconnect() } catch (_) {} },
      }
    }
    if (params.bypass) fx.setBypass(true)
    return {
      inputNode: fx.inputNode,
      outputNode: fx.outputNode,
      internalNodes: [fx.inputNode, fx.outputNode],
      params: { ...params, values },
      warning: null,
      setParam(key, val) {
        if (key === 'bypass') { fx.setBypass(Boolean(val)); return }
        values[key] = val
        fx.setParam(key, val)
      },
      setBypass(next) { fx.setBypass(Boolean(next)) },
      dispose() { fx.dispose() },
    }
  }

  // VST3 insert effect
  const input = ctx.createGain()
  const output = ctx.createGain()
  input.connect(output)

  if (!nativeBridge || !params.path) {
    return {
      inputNode: input,
      outputNode: output,
      internalNodes: [input, output],
      params: { ...params, values },
      warning: 'VST3 effect requires Synth Desktop; bypassed',
      setParam() {},
      setBypass() {},
      openEditor: async () => null,
      getState: async () => null,
      dispose() {
        try { input.disconnect() } catch (_) {}
        try { output.disconnect() } catch (_) {}
      },
    }
  }

  const instanceId = nextInstanceId('vst3-fx')
  let disposed = false
  let bypassed = Boolean(params.bypass)
  let loaded = false
  let inflight = false
  let lastOutL = null
  let lastOutR = null
  let processor = null

  const ready = nativeBridge.load({
    instanceId,
    path: params.path,
    pluginName: params.pluginName || null,
    sampleRate: ctx.sampleRate || 44100,
    stateBase64: params.state || null,
    params: values,
  }).then(() => {
    if (disposed) {
      nativeBridge.unload(instanceId).catch(() => {})
      return false
    }
    loaded = true
    if (typeof ctx.createScriptProcessor === 'function') {
      try {
        processor = ctx.createScriptProcessor(1024, 2, 2)
        processor.onaudioprocess = ev => {
          const inL = ev.inputBuffer.getChannelData(0)
          const inR = ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : inL
          const outL = ev.outputBuffer.getChannelData(0)
          const outR = ev.outputBuffer.getChannelData(1)
          if (bypassed || !loaded) {
            outL.set(inL)
            outR.set(inR)
            return
          }
          if (lastOutL && lastOutL.length === outL.length) {
            outL.set(lastOutL)
            outR.set(lastOutR)
          } else {
            outL.set(inL)
            outR.set(inR)
          }
          if (!inflight) {
            inflight = true
            const planar = new Float32Array(inL.length * 2)
            planar.set(inL, 0)
            planar.set(inR, inL.length)
            nativeBridge.processEffect({
              instanceId,
              audioBase64: float32ToBase64(planar),
              channels: 2,
              frames: inL.length,
              sampleRate: ctx.sampleRate || 44100,
            }).then(res => {
              if (!disposed && res?.audioBase64 && res.frames === inL.length) {
                const decoded = base64ToFloat32(res.audioBase64)
                lastOutL = decoded.slice(0, res.frames)
                lastOutR = res.channels > 1 ? decoded.slice(res.frames, res.frames * 2) : lastOutL
              }
            }).catch(() => {}).finally(() => { inflight = false })
          }
        }
        input.disconnect()
        input.connect(processor)
        processor.connect(output)
      } catch (_) {}
    }
    return true
  }).catch(() => false)

  return {
    inputNode: input,
    outputNode: output,
    internalNodes: [input, output],
    params: { ...params, values },
    instanceId,
    warning: null,
    ready,
    setParam(key, val) {
      if (key === 'bypass') { bypassed = Boolean(val); return }
      values[key] = val
      ready.then(ok => { if (ok && !disposed) nativeBridge.setParam(instanceId, key, val).catch(() => {}) })
    },
    setBypass(next) { bypassed = Boolean(next) },
    async openEditor(opts = {}) {
      const ok = await ready
      if (!ok || disposed) return null
      return nativeBridge.openEditor(instanceId, opts)
    },
    async getState() {
      const ok = await ready
      if (!ok || disposed) return null
      return nativeBridge.getState(instanceId)
    },
    dispose() {
      disposed = true
      if (processor) {
        processor.onaudioprocess = null
        try { processor.disconnect() } catch (_) {}
        processor = null
      }
      try { input.disconnect() } catch (_) {}
      try { output.disconnect() } catch (_) {}
      nativeBridge.unload(instanceId).catch(() => {})
    },
  }
}

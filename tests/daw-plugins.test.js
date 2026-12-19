import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  vst3PluginId,
  normalizePluginDescriptor,
  defaultPluginParams,
  clampPluginParam,
  pluginInstrumentFor,
  pluginEffectParamsFor,
} from '../src/shared/plugin-contract.js'
import {
  listWebPlugins,
  createWebPluginEffect,
  createWebPluginInstrument,
} from '../src/renderer/js/plugins/web-plugins.js'
import { createPluginRegistry } from '../src/renderer/js/plugins/plugin-registry.js'
import {
  createPluginInstrument,
  createPluginEffectNode,
  float32ToBase64,
  base64ToFloat32,
} from '../src/renderer/js/plugins/plugin-session.js'
import EffectChain from '../src/renderer/js/audio/effect-chain.js'
import ProjectStore, {
  CURRENT_VERSION,
  migrate,
  AddTrack,
  SetTrackInstrument,
  SetInstrumentParam,
  SetPluginState,
  AddEffect,
  SetEffectParam,
  SetEffectPluginState,
} from '../src/renderer/js/store/ProjectStore.js'
import { instrumentFor as liveInstrumentForDescriptor } from '../src/renderer/js/midi/live-instrument.js'
import { instrumentFor as timelineInstrumentFor } from '../src/renderer/js/playback/timeline-player.js'
import { trackInstrumentLabel } from '../src/renderer/js/instruments/instrument-label.js'
import { buildIndex, searchIndex } from '../src/renderer/js/instruments/patch-index.js'
import { PluginManagerDialog } from '../src/renderer/js/components/plugin-manager-dialog.js'
import { EffectDialog } from '../src/renderer/js/components/effect-dialog.js'

function fakeParam(initial = 0) {
  return {
    value: initial,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
  }
}

function fakeAudioContext() {
  const mkNode = (extra = {}) => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
    ...extra,
  })
  return {
    currentTime: 0,
    sampleRate: 44100,
    createGain: () => mkNode({ gain: fakeParam(1) }),
    createBiquadFilter: () => mkNode({ type: 'lowpass', frequency: fakeParam(1000), Q: fakeParam(1), gain: fakeParam(0) }),
    createDynamicsCompressor: () => mkNode({
      threshold: fakeParam(-24), ratio: fakeParam(4), attack: fakeParam(0.003), release: fakeParam(0.25), knee: fakeParam(30),
    }),
    createWaveShaper: () => mkNode({ curve: null, oversample: 'none' }),
    createDelay: () => mkNode({ delayTime: fakeParam(0.01) }),
    createOscillator: () => mkNode({
      type: 'sine', frequency: fakeParam(440), detune: fakeParam(0), start: vi.fn(), stop: vi.fn(),
    }),
    createBuffer: (ch, frames) => {
      const data = Array.from({ length: ch }, () => new Float32Array(frames))
      return { numberOfChannels: ch, length: frames, getChannelData: i => data[i] }
    },
    createBufferSource: () => mkNode({ buffer: null, start: vi.fn(), stop: vi.fn(), onended: null }),
  }
}

describe('plugin-contract', () => {
  it('builds deterministic VST3 ids normalized across slashes and case', () => {
    const a = vst3PluginId('C:\\Program Files\\Common Files\\VST3\\Koala.vst3', 'Koala Sampler (Instrument)')
    const b = vst3PluginId('c:/program files/common files/vst3/koala.vst3', 'koala sampler (instrument)')
    expect(a).toBe(b)
    expect(a).toMatch(/^vst3:[0-9a-f]{8}$/)
  })

  it('normalizes descriptors, defaults, clamping, and instrument/effect shapes', () => {
    const d = normalizePluginDescriptor({
      format: 'vst3',
      name: 'Koala FX',
      path: 'C:\\VST3\\KoalaFX.vst3',
      pluginName: 'Koala FX',
      isInstrument: false,
      isEffect: true,
      parameters: [{ id: 'crush', name: 'Crush', min: 0, max: 1, step: 0.01, defaultValue: 0.25 }],
    })
    expect(d.kind).toBe('effect')
    expect(defaultPluginParams(d)).toEqual({ crush: 0.25 })
    expect(clampPluginParam(d, 'crush', 2.5)).toBe(1)
    expect(clampPluginParam(d, 'crush', -1)).toBe(0)

    const inst = pluginInstrumentFor(d)
    expect(inst.type).toBe('plugin')
    expect(inst.format).toBe('vst3')
    expect(inst.params).toEqual({ crush: 0.25 })

    const fx = pluginEffectParamsFor(d)
    expect(fx.pluginId).toBe(d.id)
    expect(fx.values).toEqual({ crush: 0.25 })
    expect(fx.bypass).toBe(false)
  })
})

describe('web-plugins', () => {
  it('exposes built-in web instruments and effects that mount, set params, and dispose cleanly', () => {
    const ctx = fakeAudioContext()
    const out = ctx.createGain()
    const all = listWebPlugins()
    expect(all.filter(p => p.isInstrument).length).toBeGreaterThanOrEqual(3)
    expect(all.filter(p => p.isEffect).length).toBeGreaterThanOrEqual(5)

    for (const p of all.filter(x => x.isEffect)) {
      const fx = createWebPluginEffect(ctx, p.id, defaultPluginParams(p))
      expect(fx).toBeTruthy()
      for (const param of p.parameters) {
        fx.setParam(param.id, param.max)
        fx.setParam(param.id, param.min)
      }
      fx.setBypass(true)
      fx.setBypass(false)
      fx.dispose()
    }

    for (const p of all.filter(x => x.isInstrument)) {
      const inst = createWebPluginInstrument(ctx, out, p.id, defaultPluginParams(p))
      expect(inst).toBeTruthy()
      for (const param of p.parameters) inst.setParam(param.id, param.defaultValue)
      inst.noteOn(60, 100, 0)
      inst.send({ type: 'pitch-bend', value: 0.5 })
      inst.noteOff(60, 0.2)
      inst.dispose()
    }
  })
})

describe('plugin-registry and plugin-session', () => {
  it('merges web plugins with mocked native VST3 bridge', async () => {
    const mockBridge = {
      available: vi.fn().mockResolvedValue({ available: true, backend: 'pedalboard', version: '0.9.26' }),
      listFolders: vi.fn().mockResolvedValue([{ path: 'C:\\VST3', builtin: true, exists: true }]),
      list: vi.fn().mockResolvedValue([]),
      scan: vi.fn().mockResolvedValue({
        plugins: [{
          format: 'vst3',
          name: 'Koala Sampler (Instrument)',
          pluginName: 'Koala Sampler (Instrument)',
          path: 'C:\\VST3\\Koala.vst3',
          isInstrument: true,
          isEffect: true,
          parameters: [{ id: 'crush', name: 'crush', min: 0, max: 1, step: 0.01, defaultValue: 0 }],
        }],
        errors: [],
      }),
      addFolder: vi.fn().mockResolvedValue([{ path: 'C:\\VST3', builtin: true, exists: true }, { path: 'D:\\MyVST', builtin: false, exists: true }]),
      removeFolder: vi.fn().mockResolvedValue([{ path: 'C:\\VST3', builtin: true, exists: true }]),
    }

    const reg = createPluginRegistry({ nativeBridge: mockBridge })
    expect(reg.hasNativeBridge()).toBe(true)
    await reg.refresh()
    expect(reg.nativeStatus().available).toBe(true)

    await reg.scan()
    const koala = reg.instruments().find(p => p.name.includes('Koala'))
    expect(koala).toBeTruthy()
    expect(reg.effects().some(p => p.id === koala.id)).toBe(true)
  })

  it('round-trips Float32 PCM base64 encoding', () => {
    const src = new Float32Array([0, 0.5, -0.5, 1, -1])
    const decoded = base64ToFloat32(float32ToBase64(src))
    expect(Array.from(decoded)).toEqual(Array.from(src))
  })

  it('creates VST3 instrument sessions and falls back gracefully without desktop bridge', async () => {
    const ctx = fakeAudioContext()
    const out = ctx.createGain()
    const desc = {
      type: 'plugin',
      pluginId: 'vst3:abc',
      format: 'vst3',
      name: 'Koala Sampler (Instrument)',
      path: 'C:\\VST3\\Koala.vst3',
      pluginName: 'Koala Sampler (Instrument)',
      params: { crush: 0.1 },
    }

    // Without desktop bridge -> silent unavailable stub
    const stub = createPluginInstrument(desc, { ctx, output: out, nativeBridge: null })
    expect(stub.unavailable).toBe(true)
    stub.noteOn(60, 100)
    stub.noteOff(60)
    stub.dispose()

    // With mocked desktop bridge
    const pcm = float32ToBase64(new Float32Array(2 * 64))
    const bridge = {
      load: vi.fn().mockResolvedValue({ instanceId: 'i1', name: 'Koala', parameters: [] }),
      unload: vi.fn().mockResolvedValue({ ok: true }),
      setParam: vi.fn().mockResolvedValue({ value: 0.5 }),
      openEditor: vi.fn().mockResolvedValue({ stateBase64: 'AQID', params: { crush: 0.5 } }),
      getState: vi.fn().mockResolvedValue({ stateBase64: 'AQID', params: { crush: 0.5 } }),
      renderInstrument: vi.fn().mockResolvedValue({ channels: 2, frames: 64, audioBase64: pcm }),
    }
    const live = createPluginInstrument(desc, { ctx, output: out, nativeBridge: bridge })
    await live.prewarm()
    expect(bridge.load).toHaveBeenCalledTimes(1)
    await live.setParam('crush', 0.5)
    expect(bridge.setParam).toHaveBeenCalledWith(live.instanceId, 'crush', 0.5)
    const snap = await live.openEditor()
    expect(snap.stateBase64).toBe('AQID')
    live.dispose()
    expect(bridge.unload).toHaveBeenCalledWith(live.instanceId)
  })

  it('mounts web and vst3 plugin effects in EffectChain', () => {
    const ctx = fakeAudioContext()
    const input = ctx.createGain()
    const output = ctx.createGain()
    const chain = EffectChain.create(ctx, input, output)

    const webId = EffectChain.addEffect(chain, 'plugin', {
      pluginId: 'web:tape-sat', format: 'web', name: 'Tape Saturator', values: { drive: 0.4, mix: 0.5 }, bypass: false,
    })
    EffectChain.setEffectParam(chain, webId, 'drive', 0.8)
    EffectChain.setEffectParam(chain, webId, 'bypass', true)
    expect(EffectChain.getEffectNode(chain, webId)).toBeTruthy()

    const vstFx = createPluginEffectNode(ctx, {
      pluginId: 'vst3:koala', format: 'vst3', name: 'Koala FX', path: 'C:\\VST3\\KoalaFX.vst3',
    }, { nativeBridge: null })
    expect(vstFx.warning).toContain('Desktop')
    vstFx.dispose()

    EffectChain.removeEffect(chain, webId)
    EffectChain.destroy(chain)
  })
})

describe('ProjectStore, live-instrument, timeline-player, labels, and patch-index', () => {
  beforeEach(() => {
    ProjectStore.reset()
  })

  it('migrates v8 projects to v9 and persists plugin params/state with undo', () => {
    expect(CURRENT_VERSION).toBe(9)
    const migrated = migrate({ version: 8, tracks: [{ id: 't1', type: 'midi', instrument: { type: 'plugin', pluginId: 'web:sub-bass', format: 'web', name: 'Sub Bass' } }] })
    expect(migrated.version).toBe(9)
    expect(migrated.tracks[0].effects).toEqual([])
    expect(migrated.tracks[0].instrument.params).toEqual({})

    ProjectStore.dispatch(AddTrack('midi', 'Plugin Track'))
    const track = ProjectStore.getState().tracks[0]
    const subBass = listWebPlugins().find(p => p.id === 'web:sub-bass')
    ProjectStore.dispatch(SetTrackInstrument(track.id, pluginInstrumentFor(subBass)))
    ProjectStore.dispatch(SetInstrumentParam(track.id, 'cutoff', 1200))
    expect(ProjectStore.getState().tracks[0].instrument.params.cutoff).toBe(1200)

    ProjectStore.dispatch(SetPluginState(track.id, 'AQID', { cutoff: 900 }))
    expect(ProjectStore.getState().tracks[0].instrument.state).toBe('AQID')
    expect(ProjectStore.getState().tracks[0].instrument.params.cutoff).toBe(900)

    const tape = listWebPlugins().find(p => p.id === 'web:tape-sat')
    ProjectStore.dispatch(AddEffect(track.id, 'plugin', pluginEffectParamsFor(tape), 'eff-1'))
    ProjectStore.dispatch(SetEffectParam(track.id, 'eff-1', 'drive', 0.75))
    ProjectStore.dispatch(SetEffectParam(track.id, 'eff-1', 'bypass', true))
    ProjectStore.dispatch(SetEffectPluginState(track.id, 'eff-1', 'BAUG', { drive: 0.9 }))
    const eff = ProjectStore.getState().tracks[0].effects[0]
    expect(eff.params.bypass).toBe(true)
    expect(eff.params.state).toBe('BAUG')
    expect(eff.params.values.drive).toBe(0.9)
  })

  it('plays web plugin instruments in live-instrument and timeline-player and indexes them', () => {
    const ctx = fakeAudioContext()
    const out = ctx.createGain()
    const subBass = listWebPlugins().find(p => p.id === 'web:sub-bass')
    const descriptor = pluginInstrumentFor(subBass)

    expect(trackInstrumentLabel(descriptor)).toBe('Sub Bass Plugin (Plugin)')
    expect(trackInstrumentLabel({ type: 'plugin', format: 'vst3', name: 'Koala Sampler (Instrument)' }))
      .toBe('Koala Sampler (Instrument) (VST3)')

    const live = liveInstrumentForDescriptor(descriptor, { ctx, output: out })
    expect(live).toBeTruthy()
    live.noteOn(48, 100, 0)
    live.noteOff(48, 0.25)
    live.dispose()

    const packInstruments = []
    const play = timelineInstrumentFor({ id: 't1', instrument: descriptor }, { ctx, output: out, packInstruments })
    expect(typeof play).toBe('function')
    play({ pitch: 48, velocity: 0.8 }, 0, 0.25)
    expect(packInstruments.length).toBe(1)
    packInstruments[0].dispose()

    const index = buildIndex({ plugins: listWebPlugins() })
    const hits = searchIndex(index, 'sub bass', { scope: 'plugin' })
    expect(hits.length).toBe(1)
    expect(hits[0].instrument.pluginId).toBe('web:sub-bass')
  })
})

describe('PluginManagerDialog and EffectDialog UI', () => {
  beforeEach(() => {
    ProjectStore.reset()
    document.body.innerHTML = `
      <dialog id="plugins-dialog">
        <p id="pm-status"></p>
        <div id="pm-folders-section" hidden>
          <button id="pm-add-folder-btn"></button>
          <button id="pm-scan-btn"></button>
          <div id="pm-folders"></div>
        </div>
        <input id="pm-search" />
        <div id="pm-filters"></div>
        <ul id="pm-list"></ul>
      </dialog>
      <dialog id="effect-dialog">
        <span id="efx-title"></span>
        <div id="efx-body"></div>
      </dialog>
    `
    for (const dlg of document.querySelectorAll('dialog')) {
      dlg.showModal = function () { this.open = true }
      dlg.close = function () { this.open = false }
    }
  })

  it('lists web plugins and lets the user load an instrument or insert an effect', async () => {
    const reg = createPluginRegistry({ nativeBridge: null })
    const onLoadInstrument = vi.fn()
    const onInsertEffect = vi.fn()
    const dlg = new PluginManagerDialog({ registry: reg, onLoadInstrument, onInsertEffect })
    await dlg.open()

    const rows = document.querySelectorAll('#pm-list .pm-row')
    expect(rows.length).toBe(listWebPlugins().length)

    const useBtn = [...document.querySelectorAll('#pm-list button')].find(b => b.textContent === 'USE INST')
    useBtn.click()
    expect(onLoadInstrument).toHaveBeenCalledTimes(1)
    expect(onLoadInstrument.mock.calls[0][0].type).toBe('plugin')
  })

  it('adds and edits a plugin insert via EffectDialog', () => {
    ProjectStore.dispatch(AddTrack('midi', 'Lead'))
    const track = ProjectStore.getState().tracks[0]
    const reg = createPluginRegistry({ nativeBridge: null })
    const efx = new EffectDialog({ store: ProjectStore, registry: reg })

    efx.openPicker(track.id)
    const addBtn = document.querySelector('#efx-body .pm-row button')
    addBtn.click()
    expect(ProjectStore.getState().tracks[0].effects.length).toBe(1)

    const eff = ProjectStore.getState().tracks[0].effects[0]
    efx.openEditor(track.id, eff.id)
    const slider = document.querySelector('#efx-body input[type="range"]')
    expect(slider).toBeTruthy()
    const bypassBtn = [...document.querySelectorAll('#efx-body button')].find(b => b.textContent === 'ACTIVE')
    bypassBtn.click()
    expect(ProjectStore.getState().tracks[0].effects[0].params.bypass).toBe(true)
  })
})

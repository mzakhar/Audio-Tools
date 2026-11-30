import { describe, it, expect, beforeEach, vi } from 'vitest'

// Mock AudioEngine
vi.mock('../src/renderer/js/audio-engine.js', () => {
  const sources = []
  const mockCtx = {
    currentTime: 0,
    createBufferSource() {
      const src = {
        buffer: null,
        _startArgs: null,
        start: vi.fn(function(when, offset, duration) { this._startArgs = { when, offset, duration } }),
        stop: vi.fn(),
        connect: vi.fn(),
      }
      sources.push(src)
      return src
    }
  }
  return {
    default: {
      getContext: vi.fn(() => mockCtx),
      getMasterInput: vi.fn(() => ({ connect: vi.fn() })),
      init: vi.fn()
    },
    _mockCtx: mockCtx,
    _mockSources: sources
  }
})

vi.mock('../src/renderer/js/utils/timeline-math.js', async () => {
  const actual = await vi.importActual('../src/renderer/js/utils/timeline-math.js')
  return actual
})

vi.mock('../src/renderer/js/utils/wav-encoder.js', () => ({
  audioBufferToWAV: vi.fn(() => new ArrayBuffer(44))
}))

// jsdom doesn't provide OfflineAudioContext — supply a minimal stub
if (typeof globalThis.OfflineAudioContext === 'undefined') {
  globalThis.OfflineAudioContext = class {
    constructor(channels, length, sampleRate) {
      this.channels = channels; this.length = length; this.sampleRate = sampleRate
      this.destination = {}
    }
    createBufferSource() {
      return { buffer: null, connect: vi.fn(), start: vi.fn() }
    }
    startRendering() {
      return Promise.resolve({ numberOfChannels: 2, length: this.length, sampleRate: this.sampleRate,
        getChannelData: () => new Float32Array(this.length) })
    }
  }
}

import { sampleSlot } from '../src/renderer/js/pads/kit.js'
import TimelinePlayer, { instrumentFor as scheduledInstrumentFor, kitSampleIds, preloadKitSamples, kitSlotPacks } from '../src/renderer/js/playback/timeline-player.js'

function makeAudioStore(buffers = {}) {
  return {
    getBuffer: vi.fn(key => buffers[key] ?? null)
  }
}

function makeMixerEngine() {
  return {
    getOutput: vi.fn(() => ({ connect: vi.fn() }))
  }
}

function makeAudioBuf(length = 1024, sampleRate = 44100) {
  return { duration: length / sampleRate, length, sampleRate, numberOfChannels: 2 }
}

beforeEach(() => {
  TimelinePlayer.stop()
  TimelinePlayer._sources = []
  TimelinePlayer._startBeat = 0
  TimelinePlayer._isPlaying = false
})

describe('TimelinePlayer.play', () => {
  it('ignores pattern clips in Arrange playback', () => {
    vi.useFakeTimers()
    const createVoice = vi.fn(() => ({ stop: vi.fn() }))
    const note = { pitch: 60, startBeat: 0, duration: 1 }
    const tracks = [{ type: 'midi', instrument: { type: 'palette', paletteKey: 'classic' }, clips: [
      { type: 'midi', loop: true, startBeat: 0, notes: [note] },
      { type: 'midi', startBeat: 0, notes: [note] }
    ] }]
    TimelinePlayer.play({ bpm: 120, tracks, palettes: { classic: { createVoice } } })
    vi.runAllTimers()
    expect(createVoice).toHaveBeenCalledTimes(1)
    TimelinePlayer.stop()
    vi.useRealTimers()
  })
  it('does not throw with empty tracks', () => {
    expect(() => TimelinePlayer.play({ beat: 0, bpm: 120, tracks: [], audioStore: makeAudioStore(), mixerEngine: makeMixerEngine() })).not.toThrow()
  })

  it('does not schedule clip with no loaded buffer', () => {
    const tracks = [{ type: 'audio', mixerChannelId: 'ch-1', clips: [
      { type: 'audio', file: 'audio/missing.wav', startBeat: 0, duration: 4, offset: 0 }
    ]}]
    TimelinePlayer.play({ beat: 0, bpm: 120, tracks, audioStore: makeAudioStore({}), mixerEngine: makeMixerEngine() })
    expect(TimelinePlayer._sources.length).toBe(0)
  })

  it('does not substitute a palette for an unavailable pack instrument', () => {
    const tracks = [{ type: 'midi', mixerChannelId: 'ch-1', instrument: { type: 'pack', packId: 'missing' }, clips: [
      { type: 'midi', startBeat: 0, notes: [{ pitch: 60, startBeat: 0, duration: 1, velocity: 1 }] }
    ] }]
    expect(() => TimelinePlayer.play({ beat: 0, bpm: 120, tracks, palettes: {}, mixerEngine: makeMixerEngine() })).not.toThrow()
  })

  it('schedules a clip that starts at beat 0', () => {
    const buf = makeAudioBuf(44100 * 2)  // 2 second buffer
    const tracks = [{ type: 'audio', mixerChannelId: 'ch-1', clips: [
      { type: 'audio', file: 'audio/a.wav', startBeat: 0, duration: 4, offset: 0 }
    ]}]
    TimelinePlayer.play({ beat: 0, bpm: 120, tracks, audioStore: makeAudioStore({ 'audio/a.wav': buf }), mixerEngine: makeMixerEngine() })
    expect(TimelinePlayer._sources.length).toBe(1)
  })

  it('does not schedule a clip that ends before the playhead', () => {
    const buf = makeAudioBuf(44100 * 2)
    const tracks = [{ type: 'audio', mixerChannelId: 'ch-1', clips: [
      { type: 'audio', file: 'audio/a.wav', startBeat: 0, duration: 4, offset: 0 }
    ]}]
    // Playhead at beat 8 — clip ends at beat 4
    TimelinePlayer.play({ beat: 8, bpm: 120, tracks, audioStore: makeAudioStore({ 'audio/a.wav': buf }), mixerEngine: makeMixerEngine() })
    expect(TimelinePlayer._sources.length).toBe(0)
  })

  it('skips non-audio tracks', () => {
    const tracks = [{ type: 'pattern', mixerChannelId: 'ch-1', clips: [] }]
    expect(() => TimelinePlayer.play({ beat: 0, bpm: 120, tracks, audioStore: makeAudioStore(), mixerEngine: makeMixerEngine() })).not.toThrow()
    expect(TimelinePlayer._sources.length).toBe(0)
  })
})

describe('TimelinePlayer.stop', () => {
  it('clears sources array', () => {
    TimelinePlayer._sources = [{ stop: vi.fn() }, { stop: vi.fn() }]
    TimelinePlayer.stop()
    expect(TimelinePlayer._sources.length).toBe(0)
  })

  it('sets isPlaying to false', () => {
    TimelinePlayer._isPlaying = true
    TimelinePlayer.stop()
    expect(TimelinePlayer._isPlaying).toBe(false)
  })
})

describe('TimelinePlayer.getCurrentBeat', () => {
  it('returns startBeat when not playing', () => {
    TimelinePlayer._isPlaying = false
    TimelinePlayer._startBeat = 4
    expect(TimelinePlayer.getCurrentBeat(120)).toBe(4)
  })
})

describe('TimelinePlayer.bounce', () => {
  it('ignores pattern clips in offline bounce', async () => {
    const createVoice = vi.fn(() => ({ stop: vi.fn() }))
    const note = { pitch: 60, startBeat: 0, duration: 1 }
    const tracks = [{ type: 'midi', instrument: { type: 'palette', paletteKey: 'classic' }, clips: [
      { type: 'midi', loop: true, startBeat: 0, notes: [note] },
      { type: 'midi', startBeat: 0, notes: [note] }
    ] }]
    await TimelinePlayer.bounce({ bpm: 120, durationBeats: 4, tracks, palettes: { classic: { createVoice } } })
    expect(createVoice).toHaveBeenCalledTimes(1)
  })
  it('returns an ArrayBuffer', async () => {
    const result = await TimelinePlayer.bounce({
      bpm: 120,
      tracks: [],
      audioStore: makeAudioStore(),
      durationBeats: 4,
      sampleRate: 44100
    })
    expect(result).toBeInstanceOf(ArrayBuffer)
  })
})

describe('instrumentFor kit', () => {
  const kitCtx = () => {
    const param = () => ({ value: 0, setValueAtTime() {}, setTargetAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, cancelScheduledValues() {} })
    const node = extra => ({ connect: d => d, disconnect() {}, ...extra })
    const sources = []
    return {
      sources,
      ctx: {
        currentTime: 0,
        sampleRate: 44100,
        createGain: () => node({ gain: param() }),
        createBiquadFilter: () => node({ frequency: param(), Q: param(), gain: param(), detune: param() }),
        createWaveShaper: () => node({}),
        createOscillator: () => { const s = node({ frequency: param(), detune: param(), start() {}, stop() {} }); sources.push(s); return s },
        createBufferSource: () => { const s = node({ playbackRate: param(), start() {}, stop() {} }); sources.push(s); return s },
        createBuffer: (ch, len) => ({ getChannelData: () => new Float32Array(len) })
      }
    }
  }

  it('plays a scheduled note through the kit, so a kit track is not silent on the timeline', () => {
    const { ctx, sources } = kitCtx()
    const play = scheduledInstrumentFor({ instrument: { type: 'kit', kitId: 'default-909' } }, { ctx, output: ctx.createGain() })
    play({ pitch: 36, velocity: 0.8 }, 1, 1.5)
    expect(sources.length).toBeGreaterThan(0)
  })

  it('plays a palette instrument slot (Arrange and bounce are not silent); a rack slot is', () => {
    const { ctx } = kitCtx()
    const createVoice = vi.fn(() => ({ stop: vi.fn() }))
    const kits = { pk: { id: 'pk', slots: {
      36: { voice: 'instrument', instrument: { type: 'palette', paletteKey: 'classic' }, note: 60, name: 'Lead' },
      37: { voice: 'instrument', instrument: { type: 'rack', rackId: 'r1' }, note: 60, name: 'Rack' }
    } } }
    const packInstruments = []
    const play = scheduledInstrumentFor({ instrument: { type: 'kit', kitId: 'pk' } }, { palettes: { classic: { createVoice } }, ctx, output: ctx.createGain(), kits, packInstruments })
    play({ pitch: 36, velocity: 0.8 }, 1, 1.5)
    play({ pitch: 37, velocity: 0.8 }, 1, 1.5)
    expect(createVoice).toHaveBeenCalledTimes(1)
    expect(createVoice.mock.calls[0][2]).toBeCloseTo(440 * 2 ** ((60 - 69) / 12))
    expect(packInstruments).toHaveLength(1)   // disposed with playback
  })

  it('kitSlotPacks lists the pack descriptors of instrument slots', () => {
    const pack = { type: 'pack', packId: 'p', packVersion: '1', patchId: 'x' }
    const kits = { pk: { slots: { 36: { voice: 'instrument', instrument: pack }, 37: { voice: 'instrument', instrument: { type: 'palette' } }, 38: { voice: 'sd' } } } }
    expect(kitSlotPacks([{ type: 'midi', instrument: { type: 'kit', kitId: 'pk' } }], kits)).toEqual([pack])
  })

  it('is silent for an unknown kit', () => {
    const { ctx } = kitCtx()
    expect(scheduledInstrumentFor({ instrument: { type: 'kit', kitId: 'nope' } }, { ctx, output: {} })).toBeNull()
  })
})

describe('TimelinePlayer.bounce preloads kit sample slots', () => {
  it('asks the offline store for each distinct sample id of kit tracks only', async () => {
    const get = vi.fn(() => Promise.resolve({ duration: 1 }))
    const userSampleStoreFor = vi.fn(() => ({ get, peek: () => null }))
    const kits = { k: { id: 'k', slots: { 36: sampleSlot({ sampleId: 'smp-a', name: 'a', start: 0, end: 1 }), 37: sampleSlot({ sampleId: 'smp-a', name: 'a', start: 0, end: 1 }), 38: { voice: 'sd', params: {} } } } }
    const tracks = [{ type: 'midi', instrument: { type: 'kit', kitId: 'k' }, clips: [] }]
    await TimelinePlayer.bounce({ bpm: 120, tracks, audioStore: { getBuffer: () => null }, durationBeats: 4, kits, userSampleStoreFor })
    expect(get.mock.calls.map(c => c[0])).toEqual(['smp-a'])
  })
})

describe('kitSampleIds / preloadKitSamples', () => {
  it('dedupes sample ids of kit tracks and loads them; missing ones do not reject', async () => {
    const kits = { k: { id: 'k', slots: { 36: sampleSlot({ sampleId: 'a', name: 'a', start: 0, end: 1 }), 37: sampleSlot({ sampleId: 'b', name: 'b', start: 0, end: 1 }), 38: sampleSlot({ sampleId: 'a', name: 'a', start: 0, end: 1 }) } } }
    const tracks = [{ type: 'midi', instrument: { type: 'kit', kitId: 'k' }, clips: [] }, { type: 'midi', instrument: { type: 'kit', kitId: 'k' }, clips: [] }]
    expect(kitSampleIds(tracks, kits)).toEqual(['a', 'b'])
    const get = vi.fn(id => (id === 'a' ? Promise.reject(new Error('x')) : Promise.resolve({})))
    await preloadKitSamples({ get }, tracks, kits)
    expect(get.mock.calls.map(c => c[0])).toEqual(['a', 'b'])
  })
})

it('schedules kit gate release at note end and uses recorded keyboard offset', () => {
  const gains = [], sources = []
  const param = () => ({ value: 1, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), setTargetAtTime: vi.fn(), cancelScheduledValues: vi.fn() })
  const ctx = {
    currentTime: 0,
    createGain() { const node = { gain: param(), connect: vi.fn() }; gains.push(node); return node },
    createBufferSource() { const node = { playbackRate: param(), connect: vi.fn(), start: vi.fn(), stop: vi.fn() }; sources.push(node); return node }
  }
  const kits = { k: { slots: { 36: { voice: 'sample', sampleId: 's', gate: true, start: 0, end: 2 } } } }
  const play = scheduledInstrumentFor({ id: 't', instrument: { type: 'kit', kitId: 'k' } }, { ctx, output: {}, kits, userSampleStoreFor: () => ({ peek: () => ({ duration: 2 }) }) })
  play({ pitch: 40, kitNote: 36, pitchSt: 12, velocity: 1 }, 1, 1.5)
  expect(sources[0].playbackRate.value).toBe(2)
  expect(gains[0].gain.setTargetAtTime).toHaveBeenCalledWith(0, 1.5, expect.any(Number))
})

it('tracks ordinary kit voices for transport disposal', () => {
  const ctx = {}
  const packInstruments = []
  const kits = { k: { slots: { 36: { voice: 'bd' } } } }
  scheduledInstrumentFor({ id: 't', instrument: { type: 'kit', kitId: 'k' } }, { ctx, output: {}, kits, packInstruments })
  expect(packInstruments).toHaveLength(1)
  expect(packInstruments[0].dispose).toBeTypeOf('function')
})

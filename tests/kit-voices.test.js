import { describe, it, expect, vi } from 'vitest'
import { kitFor } from '../src/renderer/js/pads/kit.js'
import { kitInstrument, missesOf } from '../src/renderer/js/pads/kit-voices.js'

function makeCtx() {
  const gains = []
  const sources = []
  const param = () => ({ value: 0, setValueAtTime: vi.fn(), setTargetAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() })
  const node = (extra = {}) => ({ connect: vi.fn(d => d), disconnect: vi.fn(), ...extra })
  const source = extra => { const s = node({ start: vi.fn(), stop: vi.fn(), ...extra }); sources.push(s); return s }
  return {
    gains, sources, panners: [],
    currentTime: 0,
    sampleRate: 44100,
    createGain: () => { const g = node({ gain: param() }); gains.push(g); return g },
    createStereoPanner() { const p = node({ pan: param() }); this.panners.push(p); return p },
    createBiquadFilter: () => node({ frequency: param(), Q: param(), gain: param(), detune: param() }),
    createWaveShaper: () => node({}),
    createOscillator: () => source({ frequency: param(), detune: param() }),
    createBufferSource: () => source({ playbackRate: param() }),
    createBuffer: (ch, len) => ({ getChannelData: () => new Float32Array(len) })
  }
}

const kit = kitFor('default-909')

describe('kitInstrument', () => {
  it('a hit starts sources; an unmapped note or zero velocity is silent', () => {
    const ctx = makeCtx()
    const inst = kitInstrument(kit, { ctx, output: ctx.createGain() })
    inst.noteOn(36, 100, 0)
    expect(ctx.sources.length).toBeGreaterThan(0)
    const n = ctx.sources.length
    inst.noteOn(20, 100, 0)
    inst.noteOn(36, 0, 0)
    expect(ctx.sources.length).toBe(n)
  })

  it('noteOff and send are inert (one-shot)', () => {
    const ctx = makeCtx()
    const inst = kitInstrument(kit, { ctx, output: ctx.createGain() })
    expect(() => { inst.noteOff(36); inst.send({ type: 'mod', value: 1 }) }).not.toThrow()
  })

  it('a closed hat ducks the sounding open hat on its own gain, at the hit time', () => {
    const ctx = makeCtx()
    const out = ctx.createGain()
    const inst = kitInstrument(kit, { ctx, output: out })
    const mark = ctx.gains.length
    inst.noteOn(46, 100, 0)
    const openGain = ctx.gains[mark] // the choke gain is made before the voice
    expect(openGain.connect).toHaveBeenCalledWith(out)
    inst.noteOn(42, 100, 0.5)
    expect(openGain.gain.cancelScheduledValues).toHaveBeenCalledWith(0.5)
    expect(openGain.gain.setTargetAtTime).toHaveBeenCalledWith(0, 0.5, expect.any(Number))
  })

  it('pedal hat (44) chokes too; a second closed hat has nothing left to duck', () => {
    const ctx = makeCtx()
    const inst = kitInstrument(kit, { ctx, output: ctx.createGain() })
    const mark = ctx.gains.length
    inst.noteOn(46, 100, 0)
    const openGain = ctx.gains[mark] // the choke gain is made before the voice
    inst.noteOn(44, 100, 0.2)
    inst.noteOn(42, 100, 0.4)
    expect(openGain.gain.setTargetAtTime).toHaveBeenCalledTimes(1)
  })

  it('non-hat hits never touch the open hat', () => {
    const ctx = makeCtx()
    const inst = kitInstrument(kit, { ctx, output: ctx.createGain() })
    const mark = ctx.gains.length
    inst.noteOn(46, 100, 0)
    const openGain = ctx.gains[mark] // the choke gain is made before the voice
    inst.noteOn(36, 100, 0.1)
    inst.noteOn(49, 100, 0.1)
    expect(openGain.gain.setTargetAtTime).not.toHaveBeenCalled()
  })

  it('chokes are per instance: another kit instance keeps its open hat', () => {
    const ctx = makeCtx()
    const a = kitInstrument(kit, { ctx, output: ctx.createGain() })
    const b = kitInstrument(kit, { ctx, output: ctx.createGain() })
    const mark = ctx.gains.length
    a.noteOn(46, 100, 0)
    const openGain = ctx.gains[mark]
    b.noteOn(42, 100, 0.1)
    expect(openGain.gain.setTargetAtTime).not.toHaveBeenCalled()
  })

  it('prewarm builds the ROM buffers once; dispose ducks the open hat', () => {
    const ctx = makeCtx()
    ctx.createBuffer = vi.fn((ch, len) => ({ getChannelData: () => new Float32Array(len) }))
    const inst = kitInstrument(kit, { ctx, output: ctx.createGain() })
    inst.prewarm()
    const built = ctx.createBuffer.mock.calls.length
    expect(built).toBeGreaterThanOrEqual(3)
    const mark = ctx.gains.length
    inst.noteOn(46, 100, 0)
    expect(ctx.createBuffer.mock.calls.length).toBe(built)
    const openGain = ctx.gains[mark]
    inst.dispose()
    expect(openGain.gain.setTargetAtTime).toHaveBeenCalled()
  })
})

describe('kitInstrument override', () => {
  const stops = ctx => ctx.sources.flatMap(s => s.stop.mock.calls.map(c => c[0]))
  const longest = (override, slotPerf) => {
    const ctx = makeCtx()
    const k = slotPerf ? { ...kit, slots: { ...kit.slots, 36: { ...kit.slots[36], perf: slotPerf } } } : kit
    kitInstrument(k, { ctx, output: ctx.createGain() }).noteOn(36, 100, 0, override)
    return Math.max(...stops(ctx))
  }

  it('decayMul shortens the voice; slot perf combines with the per-hit layer', () => {
    expect(longest({ decayMul: 0.5 })).toBeLessThan(longest())
    expect(longest({ decayMul: 0.5 }, { decayMul: 0.5 })).toBeLessThan(longest({ decayMul: 0.5 }))
  })

  it('tuneSt and unknown keys are harmless and never touch the stored tune', () => {
    const ctx = makeCtx()
    const inst = kitInstrument(kit, { ctx, output: ctx.createGain() })
    expect(() => inst.noteOn(36, 100, 0, { tuneSt: 5, bogus: 1, filterMul: 0.5, level: 0.5 })).not.toThrow()
    expect(kit.slots[36].params.tune).toBeUndefined()
  })
})

describe('kitInstrument perfFor', () => {
  it('reads the slot perf layer live, so a knob move needs no rebuild', () => {
    const ctx = makeCtx()
    let perf
    const inst = kitInstrument(kit, { ctx, output: ctx.createGain(), perfFor: () => perf })
    const longest = () => { ctx.sources.length = 0; inst.noteOn(36, 100, 0); return Math.max(...ctx.sources.flatMap(s => s.stop.mock.calls.map(c => c[0]))) }
    const plain = longest()
    perf = { decayMul: 0.5 }
    expect(longest()).toBeLessThan(plain)
  })
})

describe('kitInstrument missing sample', () => {
  const k = { slots: { 36: { voice: 'sample', sampleId: 'smp-x', start: 0, end: 1 } } }
  it('a failed load is not retried per hit; prewarm retries; deleting the miss re-enables', async () => {
    const ctx = makeCtx()
    const get = vi.fn(() => Promise.reject(new Error('gone')))
    const sampleStore = { peek: () => null, get }
    const inst = kitInstrument(k, { ctx, output: {}, sampleStore })
    inst.hit(36, 1); await Promise.resolve(); await Promise.resolve()
    inst.hit(36, 1); inst.hit(36, 1)
    expect(get).toHaveBeenCalledTimes(1)
    await inst.prewarm()
    expect(get).toHaveBeenCalledTimes(2)
    missesOf(sampleStore).delete('smp-x')
    inst.hit(36, 1)
    expect(get).toHaveBeenCalledTimes(3)
  })
})

describe('kitInstrument: instrument slots', () => {
  const lead = { type: 'palette', paletteKey: 'classic' }
  const fake = () => ({ noteOn: vi.fn(), noteOff: vi.fn(), prewarm: vi.fn(() => Promise.resolve()), dispose: vi.fn() })
  const setup = (slots, perfFor) => {
    const ctx = makeCtx()
    const built = []
    const buildInstrument = vi.fn((desc, key) => { const f = fake(); built.push({ desc, key, inst: f }); return f })
    const k = { slots }
    const inst = kitInstrument(k, { ctx, output: ctx.createGain(), buildInstrument, perfFor, key: 'trk' })
    return { ctx, inst, built, buildInstrument, k }
  }

  it('builds once per pad (cached), plays note + tune, and schedules the release', () => {
    const { inst, built, buildInstrument } = setup({ 36: { voice: 'instrument', instrument: lead, note: 60, name: 'Lead', perf: { tuneSt: 2.4 } } })
    inst.hit(36, 0.5, 1)
    inst.hit(36, 1, 2)
    expect(buildInstrument).toHaveBeenCalledTimes(1)
    expect(built[0].key).toBe('trk:pad36')
    const f = built[0].inst
    expect(f.noteOn).toHaveBeenNthCalledWith(1, 62, 64, 1)
    expect(f.noteOff.mock.calls[0][0]).toBe(62)
    expect(f.noteOff.mock.calls[0][1]).toBeGreaterThan(1)
  })

  it('scales instrument velocity by both level layers and silences zero', () => {
    const { inst, built } = setup({ 36: { voice: 'instrument', instrument: lead, perf: { level: 0.5 } } })
    inst.hit(36, 1, 0, { level: 0.5 })
    expect(built[0].inst.noteOn).toHaveBeenCalledWith(60, 32, 0)
    inst.hit(36, 1, 1, { level: 0 })
    expect(built[0].inst.noteOn).toHaveBeenCalledTimes(1)
  })

  it('does not prewarm a disposed slot or cache an unavailable builder', async () => {
    const { inst, built } = setup({ 36: { voice: 'instrument', instrument: lead } })
    const warming = inst.prewarm()
    inst.dispose()
    await warming
    expect(built[0].inst.prewarm).toHaveBeenCalledOnce()
    expect(built[0].inst.dispose).toHaveBeenCalledOnce()
    await inst.prewarm()
    expect(built).toHaveLength(1)
    const ctx = makeCtx()
    const buildInstrument = vi.fn().mockReturnValueOnce(null).mockReturnValue(fake())
    const retry = kitInstrument({ slots: { 36: { voice: 'instrument', instrument: lead } } }, { ctx, output: {}, buildInstrument })
    retry.hit(36, 1)
    retry.hit(36, 1)
    expect(buildInstrument).toHaveBeenCalledTimes(2)
  })

  it('rebuilds when the descriptor changes, disposing the old one', () => {
    const { inst, built, k } = setup({ 36: { voice: 'instrument', instrument: lead, note: 60 } })
    inst.hit(36, 1, 0)
    k.slots[36] = { ...k.slots[36], instrument: { type: 'palette', paletteKey: 'fm' } }
    inst.hit(36, 1, 0)
    expect(built).toHaveLength(2)
    expect(built[0].inst.dispose).toHaveBeenCalled()
  })

  it('prewarm warms slot instruments; dispose disposes them', async () => {
    const { inst, built } = setup({ 36: { voice: 'instrument', instrument: lead, note: 60 } })
    await inst.prewarm()
    expect(built[0].inst.prewarm).toHaveBeenCalled()
    inst.dispose()
    expect(built[0].inst.dispose).toHaveBeenCalled()
  })

  it('no kit inside a kit, no builder, or an unknown voice: silent', () => {
    const { ctx, inst, buildInstrument } = setup({ 36: { voice: 'instrument', instrument: { type: 'kit', kitId: 'default-909' } }, 37: { voice: 'laser', params: {} } })
    inst.hit(36, 1, 0)
    inst.hit(37, 1, 0)
    expect(buildInstrument).not.toHaveBeenCalled()
    expect(ctx.sources).toHaveLength(0)
    const bare = kitInstrument({ slots: { 36: { voice: 'instrument', instrument: lead } } }, { ctx, output: ctx.createGain() })
    expect(() => bare.hit(36, 1, 0)).not.toThrow()
  })
})


describe('gate, pan and choke', () => {
  it('keeps a choked instrument tail silent when the pad is hit again', () => {
    const ctx = makeCtx()
    const children = []
    const buildInstrument = vi.fn((descriptor, key, target) => {
      const child = { target, noteOn: vi.fn(), noteOff: vi.fn(), dispose: vi.fn() }
      children.push(child)
      return child
    })
    const slots = { 36: { voice: 'instrument', instrument: { type: 'palette' }, group: 1, gate: true }, 37: { voice: 'bd', group: 1 } }
    const inst = kitInstrument({ slots }, { ctx, output: ctx.createGain(), buildInstrument })
    inst.hit(36, 1, 0).release(0.1)
    const oldGain = children[0].target
    inst.hit(37, 1, 0.2)
    expect(oldGain.gain.setTargetAtTime).toHaveBeenCalledWith(0, 0.2, expect.any(Number))
    inst.hit(36, 1, 0.3)
    expect(children[1].target).not.toBe(oldGain)
    expect(oldGain.gain.setValueAtTime).not.toHaveBeenCalledWith(1, 0.3)
    ctx.currentTime = 0.4
    inst.hit(36, 1, 0.4)
    expect(children[0].dispose).toHaveBeenCalledOnce()
    expect(oldGain.disconnect).toHaveBeenCalledOnce()
    inst.dispose()
    expect(children.every(child => child.dispose.mock.calls.length && child.target.disconnect.mock.calls.length)).toBe(true)
  })
  it('chokes a long instrument release after ten seconds', () => {
    const ctx = makeCtx()
    const inst = kitInstrument({ slots: { 36: { voice: 'instrument', instrument: { type: 'palette' }, group: 1 }, 37: { voice: 'bd', group: 1 } } }, {
      ctx, output: ctx.createGain(), buildInstrument: () => ({ noteOn() {}, noteOff() {}, dispose() {} })
    })
    inst.hit(36, 1, 0)
    const gain = ctx.gains[1]
    ctx.currentTime = 11
    inst.hit(37, 1, 11)
    expect(gain.gain.setTargetAtTime).toHaveBeenCalledWith(0, 11, expect.any(Number))
    inst.dispose()
  })
  it('chokes a gate before its already scheduled release and stops it on dispose', () => {
    const ctx = makeCtx()
    const inst = kitInstrument({ slots: { 36: { voice: 'bd', gate: true, group: 1 }, 37: { voice: 'bd', group: 1 } } }, { ctx, output: ctx.createGain() })
    inst.hit(36, 1, 1).release(4)
    inst.hit(37, 1, 2)
    expect(ctx.gains[1].gain.setTargetAtTime).toHaveBeenCalledWith(0, 2, expect.any(Number))
    inst.dispose()
    expect(ctx.gains[1].gain.setTargetAtTime).toHaveBeenCalledWith(0, 0, expect.any(Number))
  })
  it('does not choke a future scheduled hit', () => {
    const ctx = makeCtx()
    const inst = kitInstrument({ slots: { 36: { voice: 'bd', group: 1 }, 37: { voice: 'bd', group: 1 } } }, { ctx, output: ctx.createGain() })
    inst.hit(36, 1, 5)
    inst.hit(37, 1, 1)
    expect(ctx.gains[1].gain.setTargetAtTime).not.toHaveBeenCalled()
  })

  it('disconnects per-hit nodes when a voice ends and stops sources on dispose', () => {
    const ctx = makeCtx()
    const inst = kitInstrument({ slots: { 36: { voice: 'bd', gate: true, perf: { pan: 0.5 } } } }, { ctx, output: ctx.createGain() })
    inst.hit(36, 1, 0)
    const osc = ctx.sources.find(s => s.detune)
    inst.dispose()
    expect(osc.stop).toHaveBeenCalledWith(expect.any(Number))
    osc.onended()
    expect(ctx.panners[0].disconnect).toHaveBeenCalled()
    expect(ctx.gains[1].disconnect).toHaveBeenCalled()
    const count = ctx.sources.length
    inst.hit(36, 1, 0)
    expect(ctx.sources).toHaveLength(count)
  })
  it('releases one instrument key without muting other held keys on that pad', () => {
    const ctx = makeCtx()
    const child = { noteOn: vi.fn(), noteOff: vi.fn(), dispose: vi.fn() }
    const inst = kitInstrument({ slots: { 36: { voice: 'instrument', instrument: { type: 'palette' }, gate: true, group: 1 } } }, { ctx, output: ctx.createGain(), buildInstrument: () => child })
    const a = inst.hit(36, 1, 0)
    inst.hit(36, 1, 0, { pitchSt: 4 })
    a.release(1)
    expect(child.noteOff).toHaveBeenCalledWith(60, 1)
    expect(ctx.gains[1].gain.setTargetAtTime).not.toHaveBeenCalled()
  })
  it('disconnects instrument routing nodes on rebuild and dispose', () => {
    const ctx = makeCtx()
    const slot = { voice: 'instrument', instrument: { type: 'palette' }, group: 1, perf: { pan: 0.5 } }
    const inst = kitInstrument({ slots: { 36: slot } }, { ctx, output: ctx.createGain(), buildInstrument: () => ({ noteOn() {}, noteOff() {}, dispose() {} }) })
    inst.hit(36, 1, 0)
    slot.perf.pan = -0.5
    inst.hit(36, 1, 1)
    inst.dispose()
    expect(ctx.panners[0].disconnect).toHaveBeenCalled()
    expect(ctx.panners[1].disconnect).toHaveBeenCalled()
  })
  it('gates on release but leaves one-shots playing, with pan applied', () => {
    const ctx = makeCtx()
    const slots = { 36: { voice: 'bd', perf: { pan: -0.7 }, gate: true }, 37: { voice: 'bd' } }
    const inst = kitInstrument({ slots }, { ctx, output: ctx.createGain() })
    inst.noteOn(36, 100, 0)
    expect(ctx.panners[0].pan.value).toBe(-0.7)
    const gate = ctx.gains[1]
    inst.noteOff(36, 0.1)
    expect(gate.gain.setTargetAtTime).toHaveBeenCalledWith(0, 0.1, expect.any(Number))
    const before = ctx.gains.length
    inst.noteOn(37, 100, 0.2)
    inst.noteOff(37, 0.3)
    expect(ctx.gains[before].gain.setTargetAtTime).not.toHaveBeenCalledWith(0, 0.3, expect.any(Number))
  })
  it('chokes all other pads in the group, not the same pad or another group', () => {
    const ctx = makeCtx()
    const slots = Object.fromEntries([36, 37, 38, 39].map(n => [n, { voice: 'bd', group: n === 39 ? 2 : 1 }]))
    const inst = kitInstrument({ slots }, { ctx, output: ctx.createGain() })
    inst.noteOn(36, 100, 0)
    const first = ctx.gains[1]
    inst.noteOn(36, 100, 0.1)
    expect(first.gain.setTargetAtTime).not.toHaveBeenCalled()
    inst.noteOn(39, 100, 0.2)
    expect(first.gain.setTargetAtTime).not.toHaveBeenCalled()
    inst.noteOn(37, 100, 0.3)
    expect(first.gain.setTargetAtTime).toHaveBeenCalledWith(0, 0.3, expect.any(Number))
  })
  it('schedules a gate release for the specific hit', () => {
    const ctx = makeCtx()
    const inst = kitInstrument({ slots: { 36: { voice: 'bd', gate: true } } }, { ctx, output: ctx.createGain() })
    const hit = inst.hit(36, 1, 1)
    hit.release(1.5)
    expect(ctx.gains[1].gain.setTargetAtTime).toHaveBeenCalledWith(0, 1.5, expect.any(Number))
  })
})

it('transposes 909 oscillators and sample playback with keyboard offsets', () => {
  const ctx = makeCtx()
  const inst = kitInstrument({ slots: { 36: { voice: 'bd' }, 37: { voice: 'sample', sampleId: 's', end: 1 } } }, { ctx, output: ctx.createGain(), sampleStore: { peek: () => ({ duration: 1 }) } })
  inst.hit(36, 1, 0, { pitchSt: 12 })
  expect(ctx.sources.find(s => s.detune)?.detune.value).toBe(1200)
  inst.hit(37, 1, 0, { pitchSt: 12 })
  expect(ctx.sources.at(-1).playbackRate.value).toBe(2)
})

// kit-voices.js — shell: plays a kit's 909 voices. One instance per
// (kit, ctx, output); no globals, so the offline bounce builds its own.
// Shared by live-instrument.js and timeline-player.js.

import { createTr909Voice, metalBuffer } from '../drums/tr909-kit.js'
import { slotParams, velocityTimbre, chokeGroup, chokeTargets } from './kit.js'
import { velocityGain } from '../utils/velocity.js'

const CHOKE_TC = 0.005 // seconds, duck time constant
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

/** Performance layer: tuneSt (semitones; 12 = the tune knob's whole range; `tune` itself is never touched), decayMul, filterMul (tone), level (multiplier). */
function combine(a, b) {
  if (!a || !b) return a || b || null
  return {
    tuneSt: (a.tuneSt ?? 0) + (b.tuneSt ?? 0),
    decayMul: (a.decayMul ?? 1) * (b.decayMul ?? 1),
    filterMul: (a.filterMul ?? 1) * (b.filterMul ?? 1),
    level: (a.level ?? 1) * (b.level ?? 1),
    pan: (a.pan ?? 0) + (b.pan ?? 0),
    pitchSt: (a.pitchSt ?? 0) + (b.pitchSt ?? 0)
  }
}

/** Fresh params with the layer applied; voices without a knob for a key ignore it. */
function perform(params, o) {
  if (!o) return params
  const out = { ...params }
  if (o.tuneSt && out.tune != null) out.tune = clamp(out.tune + o.tuneSt / 12, 0, 1)
  if (o.decayMul != null && out.decay != null) out.decay = clamp(out.decay * o.decayMul, 0.03, 1.8)
  if (o.filterMul != null && out.tone != null) out.tone = clamp(out.tone * o.filterMul, 0, 1)
  if (o.level != null && out.level != null) out.level = clamp(out.level * o.level, 0, 1)
  return out
}

/** perfFor(note) -> the slot's current perf layer; lets a live instrument follow knob moves without being rebuilt (default: the layer the kit carried at build time). */
/** One-shot region of a decoded buffer. Tune bends the rate, decayMul shortens the tail, level scales gain. */
function playSample(ctx, target, def, vel01, t, perf, buffer, onended) {
  const start = clamp(def.start ?? 0, 0, buffer.duration)
  const end = clamp(def.end ?? buffer.duration, start, buffer.duration)
  const rate = 2 ** (((perf?.tuneSt ?? 0) + (perf?.pitchSt ?? 0)) / 12)
  const len = Math.max((end - start) / rate * Math.min(1, perf?.decayMul ?? 1), 0.005)
  const fade = Math.min(0.02, len / 2)
  const level = velocityGain(vel01 * 127) * (def.gain ?? 1) * (perf?.level ?? 1)
  const gain = ctx.createGain()
  gain.gain.setValueAtTime(level, t)
  gain.gain.setValueAtTime(level, t + len - fade)
  gain.gain.linearRampToValueAtTime(0, t + len)
  gain.connect(target)
  const src = ctx.createBufferSource()
  src.buffer = buffer
  src.playbackRate.value = rate
  src.connect(gain)
  src.start(t, start, len * rate)
  src.stop(t + len + 0.01)
  src.onended = () => { src.disconnect(); gain.disconnect(); onended() }
  return { stop(time) { src.stop(time + 0.03) } }
}

const misses = new WeakMap()
/** Per-sample-store set of ids whose load failed: a missing sample is not re-read on every hit. */
export function missesOf(store) {
  if (!misses.has(store)) misses.set(store, new Set())
  return misses.get(store)
}

const INSTRUMENT_GATE = 0.25 // seconds an instrument pad holds its note (pads have no length)
const VOICE_IDS = new Set(['bd', 'sd', 'lt', 'mt', 'ht', 'rs', 'cp', 'ch', 'oh', 'cr', 'rd'])

/**
 * buildInstrument(descriptor, key) -> { noteOn, noteOff, prewarm?, preload?, dispose } | null:
 * builds the instrument an `instrument` slot plays. Injected (live-instrument imports this file).
 * `key` is unique per pad, so device-keyed builders (FM-1) do not share one device.
 */
export function kitInstrument(kit, { ctx, output, perfFor, sampleStore, buildInstrument, key = 'kit' }) {
  let active = []
  let disposed = false
  const slotInsts = new Map() // note → { sig, inst } for instrument slots, built on first hit
  const isolated = new Set()

  function slotInstrument(note, def) {
    if (disposed || !buildInstrument || !def.instrument || def.instrument.type === 'kit') return null   // no kit in a kit
    const pan = clamp((perfFor ? perfFor(note) : def.perf)?.pan ?? 0, -1, 1)
    const sig = JSON.stringify([def.instrument, pan, chokeGroup(def)])
    const cached = slotInsts.get(note)
    if (cached?.sig === sig) return cached.inst
    try { cached?.inst?.dispose() } catch { /* already gone */ }
    cached?.nodes.forEach(node => node.disconnect())
    let inst = null
    let target = output
    const nodes = []
    if (pan && ctx.createStereoPanner) { target = ctx.createStereoPanner(); nodes.push(target); target.pan.value = pan; target.connect(output) }
    let gain = null
    if (chokeGroup(def)) { gain = ctx.createGain(); nodes.push(gain); gain.connect(target); target = gain }
    try { inst = buildInstrument(def.instrument, `${key}:pad${note}`, target) } catch { inst = null }
    if (inst) slotInsts.set(note, { sig, inst, gain, nodes })
    else { nodes.forEach(node => node.disconnect()); slotInsts.delete(note) }
    return inst
  }

  function stopVoice(voice, t, choke = false) {
    if (voice.gain && (!voice.instrument || choke) && (voice.duckTime ?? Infinity) > t) {
      voice.duckTime = t
      voice.gain.gain.cancelScheduledValues(t)
      voice.gain.gain.setTargetAtTime(0, t, CHOKE_TC)
    }
    if ((voice.stopTime ?? Infinity) <= t) return
    voice.stopTime = t
    voice.stop?.(t)
  }

  function hit(pitch, vel01, time = ctx.currentTime, override) {
    const def = kit.slots[pitch]
    if (disposed || !def || !(vel01 > 0)) return
    for (const entry of isolated) {
      const v = entry.voice
      // ponytail: free a per-hit instrument once choked, 10 s after release, or 60 s after the hit (a release longer than that is cut); use instrument completion callbacks if one ever exposes them.
      if (Math.min((v.duckTime ?? Infinity) + CHOKE_TC * 20, (v.stopTime ?? Infinity) + 10, (v.time ?? 0) + 60) > ctx.currentTime) continue
      try { entry.inst.dispose() } catch { /* already gone */ }
      entry.nodes.forEach(node => node.disconnect())
      isolated.delete(entry)
      active = active.filter(v => v !== entry.voice)
    }
    const t = Math.max(time, ctx.currentTime)
    const group = chokeGroup(def)
    active = active.filter(v => (v.endTime ?? Infinity) > ctx.currentTime)
    for (const voice of chokeTargets(active.filter(v => v.time <= t), pitch, group)) stopVoice(voice, t, true)
    const perf = combine(perfFor ? perfFor(pitch) : def.perf, override)
    const voice = { pitch, group, time: t, gate: def.gate === true }
    if (def.voice === 'instrument') {
      voice.instrument = true
      const note = clamp(Math.round((def.note ?? 60) + (perf?.tuneSt ?? 0) + (perf?.pitchSt ?? 0)), 0, 127)
      const velocity = Math.round(clamp(vel01 * (perf?.level ?? 1), 0, 1) * 127)
      if (!velocity) return
      let inst
      if (group) {
        if (!buildInstrument || !def.instrument || def.instrument.type === 'kit') return
        const nodes = []
        let target = output
        const pan = clamp(perf?.pan ?? 0, -1, 1)
        if (pan && ctx.createStereoPanner) { target = ctx.createStereoPanner(); nodes.push(target); target.pan.value = pan; target.connect(output) }
        voice.gain = ctx.createGain(); nodes.push(voice.gain); voice.gain.connect(target)
        try { inst = buildInstrument(def.instrument, `${key}:pad${pitch}`, voice.gain) } catch { inst = null }
        if (!inst) { nodes.forEach(node => node.disconnect()); return }
        isolated.add({ inst, nodes, voice })
      } else inst = slotInstrument(pitch, def)
      if (!inst) return
      inst.noteOn(note, velocity, t)
      voice.stop = at => inst.noteOff(note, at)
      if (!voice.gate) { inst.noteOff(note, t + INSTRUMENT_GATE); if (!group) voice.endTime = t + INSTRUMENT_GATE + 10 }
    } else {
      if (def.voice !== 'sample' && !VOICE_IDS.has(def.voice)) return
      const buffer = def.voice === 'sample' ? sampleStore?.peek(def.sampleId) : null
      if (def.voice === 'sample' && !buffer) {
        if (sampleStore && !missesOf(sampleStore).has(def.sampleId)) sampleStore.get(def.sampleId).catch(() => missesOf(sampleStore).add(def.sampleId))
        return
      }
      let target = output
      const nodes = []
      const ended = () => { nodes.forEach(node => node.disconnect()); active = active.filter(v => v !== voice) }
      const pan = clamp(perf?.pan ?? 0, -1, 1)
      if (pan && ctx.createStereoPanner) { const node = ctx.createStereoPanner(); nodes.push(node); node.pan.value = pan; node.connect(target); target = node }
      if (group || voice.gate) { voice.gain = ctx.createGain(); nodes.push(voice.gain); voice.gain.connect(target); target = voice.gain }
      if (def.voice === 'sample') {
        if (buffer) {
          voice.stop = playSample(ctx, target, def, vel01, t, perf, buffer, ended).stop
          voice.endTime = t + buffer.duration / (2 ** (((perf?.tuneSt ?? 0) + (perf?.pitchSt ?? 0)) / 12)) + 0.1
        }
      } else {
        const { params, accent } = velocityTimbre(vel01, perform(slotParams(def), perf))
        voice.stop = createTr909Voice(ctx, target, def.voice, { [def.voice]: params }, { velocity: vel01, accent, kitManaged: true, pitchSt: perf?.pitchSt ?? 0, onended: ended }, t).stop
        voice.endTime = t + 5
      }
    }
    active.push(voice)
    return { release(at) { if (voice.gate) stopVoice(voice, Math.max(at ?? ctx.currentTime, t)) } }
  }

  return {
    hit,
    noteOn: (pitch, velocity, time, override) => hit(pitch, velocity / 127, time, override),
    noteOff(pitch, time = ctx.currentTime) { for (const voice of active) if (voice.pitch === pitch && voice.gate) stopVoice(voice, Math.max(time, voice.time)) },
    send() {},
    // Build the ROM buffers now so the first hat/crash is not a synth stall.
    // Resolves once this kit's user samples are decoded; a missing one must not fail the rest.
    prewarm() {
      for (const kind of ['hat', 'crash', 'ride']) metalBuffer(ctx, kind)
      const slotWarm = Object.entries(kit.slots).filter(([, d]) => d?.voice === 'instrument').map(([note, d]) => {
        const inst = slotInstrument(Number(note), d)
        try { return Promise.resolve(inst?.prewarm?.() ?? inst?.preload?.()) } catch (error) { return Promise.reject(error) }
      })
      const ids = Object.values(kit.slots).filter(d => d.voice === 'sample').map(d => d.sampleId)
      if (!sampleStore || !ids.length) return Promise.allSettled(slotWarm).then(() => {})
      const miss = missesOf(sampleStore)
      return Promise.allSettled([...slotWarm, ...[...new Set(ids)].map(id => {
        miss.delete(id) // prewarm retries
        return sampleStore.get(id).catch(error => { miss.add(id); throw error })
      })]).then(() => {})
    },
    dispose() {
      disposed = true
      for (const voice of active) stopVoice(voice, ctx.currentTime)
      active = []
      for (const { inst, nodes } of slotInsts.values()) { try { inst?.dispose() } catch { /* already gone */ } nodes.forEach(node => node.disconnect()) }
      slotInsts.clear()
      for (const { inst, nodes } of isolated) { try { inst?.dispose() } catch { /* already gone */ } nodes.forEach(node => node.disconnect()) }
      isolated.clear()
    }
  }
}

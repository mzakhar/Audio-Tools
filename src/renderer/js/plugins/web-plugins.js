/**
 * web-plugins.js
 * Built-in Web Audio API DAW plugins (instruments + effects).
 * Pure Web Audio API (no AudioWorklet) so every plugin works in Electron,
 * HTTPS, plain-HTTP LAN, and OfflineAudioContext bounce.
 */

import { normalizePluginDescriptor } from '../../../shared/plugin-contract.js'
import { velocityGain } from '../utils/velocity.js'

const midiToFreq = note => 440 * Math.pow(2, (note - 69) / 12)

function makeTanhCurve(drive) {
  const n = 256
  const curve = new Float32Array(n)
  const k = Math.max(1, drive * 18)
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1
    curve[i] = Math.tanh(x * k) / Math.tanh(k)
  }
  return curve
}

function makeBitcrushCurve(bits) {
  const n = 256
  const curve = new Float32Array(n)
  const steps = Math.max(2, Math.pow(2, Math.max(2, Math.min(12, bits)) - 1))
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1
    curve[i] = Math.round(x * steps) / steps
  }
  return curve
}

function createBypassWrapper(ctx, buildWet) {
  const inputNode = ctx.createGain()
  const outputNode = ctx.createGain()
  const dryGain = ctx.createGain()
  const wetGain = ctx.createGain()
  const bypassGain = ctx.createGain()
  bypassGain.gain.value = 0

  const wet = buildWet(inputNode, wetGain)
  inputNode.connect(dryGain)
  dryGain.connect(outputNode)
  wetGain.connect(outputNode)
  inputNode.connect(bypassGain)
  bypassGain.connect(outputNode)

  let bypassed = false
  let mix = wet.initialMix ?? 0.5

  function applyMix() {
    if (bypassed) {
      dryGain.gain.value = 0
      wetGain.gain.value = 0
      bypassGain.gain.value = 1
    } else {
      dryGain.gain.value = 1 - mix
      wetGain.gain.value = mix
      bypassGain.gain.value = 0
    }
  }
  applyMix()

  return {
    inputNode,
    outputNode,
    setParam(key, value) {
      if (key === 'mix') {
        mix = Math.max(0, Math.min(1, Number(value) || 0))
        applyMix()
        return
      }
      wet.setParam?.(key, Number(value))
    },
    setBypass(next) {
      bypassed = Boolean(next)
      applyMix()
    },
    dispose() {
      wet.dispose?.()
      for (const n of [inputNode, outputNode, dryGain, wetGain, bypassGain]) {
        try { n.disconnect() } catch (_) {}
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Built-in Web Effect Plugins
// ---------------------------------------------------------------------------

const WEB_EFFECT_DEFS = [
  {
    descriptor: normalizePluginDescriptor({
      id: 'web:tape-sat',
      format: 'web',
      kind: 'effect',
      isInstrument: false,
      isEffect: true,
      name: 'Tape Saturator',
      vendor: 'Synth Web',
      parameters: [
        { id: 'drive', name: 'Drive', min: 0, max: 1, step: 0.01, defaultValue: 0.35, label: 'Drive' },
        { id: 'tone', name: 'Tone', min: 800, max: 14000, step: 100, defaultValue: 6500, label: 'Tone', unit: 'Hz' },
        { id: 'mix', name: 'Mix', min: 0, max: 1, step: 0.01, defaultValue: 0.6, label: 'Mix' },
        { id: 'output', name: 'Output', min: 0.2, max: 2, step: 0.01, defaultValue: 1, label: 'Output' },
      ],
    }),
    create(ctx, values = {}) {
      return createBypassWrapper(ctx, (input, wetOut) => {
        const shaper = ctx.createWaveShaper()
        shaper.oversample = '2x'
        const tone = ctx.createBiquadFilter()
        tone.type = 'lowpass'
        const outGain = ctx.createGain()

        const drive = values.drive ?? 0.35
        shaper.curve = makeTanhCurve(drive)
        tone.frequency.value = values.tone ?? 6500
        outGain.gain.value = values.output ?? 1

        input.connect(shaper)
        shaper.connect(tone)
        tone.connect(outGain)
        outGain.connect(wetOut)

        return {
          initialMix: values.mix ?? 0.6,
          setParam(key, val) {
            if (key === 'drive') shaper.curve = makeTanhCurve(Math.max(0, Math.min(1, val)))
            else if (key === 'tone') tone.frequency.value = Math.max(200, Math.min(20000, val))
            else if (key === 'output') outGain.gain.value = Math.max(0.1, Math.min(3, val))
          },
          dispose() {
            for (const n of [shaper, tone, outGain]) { try { n.disconnect() } catch (_) {} }
          },
        }
      })
    },
  },
  {
    descriptor: normalizePluginDescriptor({
      id: 'web:stereo-chorus',
      format: 'web',
      kind: 'effect',
      isInstrument: false,
      isEffect: true,
      name: 'Stereo Chorus',
      vendor: 'Synth Web',
      parameters: [
        { id: 'rate', name: 'Rate', min: 0.1, max: 6, step: 0.05, defaultValue: 0.9, label: 'Rate', unit: 'Hz' },
        { id: 'depth', name: 'Depth', min: 0.0005, max: 0.01, step: 0.0005, defaultValue: 0.003, label: 'Depth', unit: 's' },
        { id: 'delay', name: 'Delay', min: 0.005, max: 0.04, step: 0.001, defaultValue: 0.018, label: 'Delay', unit: 's' },
        { id: 'mix', name: 'Mix', min: 0, max: 1, step: 0.01, defaultValue: 0.45, label: 'Mix' },
      ],
    }),
    create(ctx, values = {}) {
      return createBypassWrapper(ctx, (input, wetOut) => {
        const delayNode = ctx.createDelay(0.1)
        const lfo = ctx.createOscillator()
        const lfoGain = ctx.createGain()
        lfo.type = 'sine'
        lfo.frequency.value = values.rate ?? 0.9
        lfoGain.gain.value = values.depth ?? 0.003
        delayNode.delayTime.value = values.delay ?? 0.018

        lfo.connect(lfoGain)
        lfoGain.connect(delayNode.delayTime)
        input.connect(delayNode)
        delayNode.connect(wetOut)
        lfo.start()

        return {
          initialMix: values.mix ?? 0.45,
          setParam(key, val) {
            if (key === 'rate') lfo.frequency.value = Math.max(0.05, Math.min(10, val))
            else if (key === 'depth') lfoGain.gain.value = Math.max(0, Math.min(0.02, val))
            else if (key === 'delay') delayNode.delayTime.value = Math.max(0.001, Math.min(0.08, val))
          },
          dispose() {
            try { lfo.stop() } catch (_) {}
            for (const n of [lfo, lfoGain, delayNode]) { try { n.disconnect() } catch (_) {} }
          },
        }
      })
    },
  },
  {
    descriptor: normalizePluginDescriptor({
      id: 'web:bitcrusher',
      format: 'web',
      kind: 'effect',
      isInstrument: false,
      isEffect: true,
      name: 'Lo-Fi Crusher',
      vendor: 'Synth Web',
      parameters: [
        { id: 'bits', name: 'Bits', min: 2, max: 12, step: 0.5, defaultValue: 6, label: 'Bits' },
        { id: 'tone', name: 'Tone', min: 500, max: 16000, step: 100, defaultValue: 8000, label: 'Tone', unit: 'Hz' },
        { id: 'mix', name: 'Mix', min: 0, max: 1, step: 0.01, defaultValue: 0.5, label: 'Mix' },
      ],
    }),
    create(ctx, values = {}) {
      return createBypassWrapper(ctx, (input, wetOut) => {
        const shaper = ctx.createWaveShaper()
        const tone = ctx.createBiquadFilter()
        tone.type = 'lowpass'
        shaper.curve = makeBitcrushCurve(values.bits ?? 6)
        tone.frequency.value = values.tone ?? 8000

        input.connect(shaper)
        shaper.connect(tone)
        tone.connect(wetOut)

        return {
          initialMix: values.mix ?? 0.5,
          setParam(key, val) {
            if (key === 'bits') shaper.curve = makeBitcrushCurve(val)
            else if (key === 'tone') tone.frequency.value = Math.max(200, Math.min(20000, val))
          },
          dispose() {
            for (const n of [shaper, tone]) { try { n.disconnect() } catch (_) {} }
          },
        }
      })
    },
  },
  {
    descriptor: normalizePluginDescriptor({
      id: 'web:phaser',
      format: 'web',
      kind: 'effect',
      isInstrument: false,
      isEffect: true,
      name: 'Analog Phaser',
      vendor: 'Synth Web',
      parameters: [
        { id: 'rate', name: 'Rate', min: 0.1, max: 5, step: 0.05, defaultValue: 0.6, label: 'Rate', unit: 'Hz' },
        { id: 'depth', name: 'Depth', min: 100, max: 2000, step: 25, defaultValue: 700, label: 'Depth', unit: 'Hz' },
        { id: 'freq', name: 'Center', min: 200, max: 4000, step: 50, defaultValue: 1100, label: 'Center', unit: 'Hz' },
        { id: 'mix', name: 'Mix', min: 0, max: 1, step: 0.01, defaultValue: 0.5, label: 'Mix' },
      ],
    }),
    create(ctx, values = {}) {
      return createBypassWrapper(ctx, (input, wetOut) => {
        const stages = Array.from({ length: 4 }, () => {
          const f = ctx.createBiquadFilter()
          f.type = 'allpass'
          f.frequency.value = values.freq ?? 1100
          f.Q.value = 0.7
          return f
        })
        const lfo = ctx.createOscillator()
        const lfoGain = ctx.createGain()
        lfo.frequency.value = values.rate ?? 0.6
        lfoGain.gain.value = values.depth ?? 700

        input.connect(stages[0])
        for (let i = 0; i < stages.length - 1; i++) stages[i].connect(stages[i + 1])
        stages[stages.length - 1].connect(wetOut)
        lfo.connect(lfoGain)
        for (const f of stages) lfoGain.connect(f.frequency)
        lfo.start()

        return {
          initialMix: values.mix ?? 0.5,
          setParam(key, val) {
            if (key === 'rate') lfo.frequency.value = Math.max(0.05, Math.min(10, val))
            else if (key === 'depth') lfoGain.gain.value = Math.max(10, Math.min(4000, val))
            else if (key === 'freq') for (const f of stages) f.frequency.value = Math.max(100, Math.min(8000, val))
          },
          dispose() {
            try { lfo.stop() } catch (_) {}
            for (const n of [lfo, lfoGain, ...stages]) { try { n.disconnect() } catch (_) {} }
          },
        }
      })
    },
  },
  {
    descriptor: normalizePluginDescriptor({
      id: 'web:stereo-delay',
      format: 'web',
      kind: 'effect',
      isInstrument: false,
      isEffect: true,
      name: 'Echo Delay',
      vendor: 'Synth Web',
      parameters: [
        { id: 'time', name: 'Time', min: 0.04, max: 1.0, step: 0.01, defaultValue: 0.3, label: 'Time', unit: 's' },
        { id: 'feedback', name: 'Feedback', min: 0, max: 0.85, step: 0.01, defaultValue: 0.4, label: 'Feedback' },
        { id: 'tone', name: 'Tone', min: 600, max: 12000, step: 100, defaultValue: 4500, label: 'Tone', unit: 'Hz' },
        { id: 'mix', name: 'Mix', min: 0, max: 1, step: 0.01, defaultValue: 0.35, label: 'Mix' },
      ],
    }),
    create(ctx, values = {}) {
      return createBypassWrapper(ctx, (input, wetOut) => {
        const delayNode = ctx.createDelay(2.0)
        const fb = ctx.createGain()
        const tone = ctx.createBiquadFilter()
        tone.type = 'lowpass'
        delayNode.delayTime.value = values.time ?? 0.3
        fb.gain.value = values.feedback ?? 0.4
        tone.frequency.value = values.tone ?? 4500

        input.connect(delayNode)
        delayNode.connect(tone)
        tone.connect(wetOut)
        tone.connect(fb)
        fb.connect(delayNode)

        return {
          initialMix: values.mix ?? 0.35,
          setParam(key, val) {
            if (key === 'time') delayNode.delayTime.value = Math.max(0.01, Math.min(1.9, val))
            else if (key === 'feedback') fb.gain.value = Math.max(0, Math.min(0.92, val))
            else if (key === 'tone') tone.frequency.value = Math.max(200, Math.min(20000, val))
          },
          dispose() {
            for (const n of [delayNode, fb, tone]) { try { n.disconnect() } catch (_) {} }
          },
        }
      })
    },
  },
]

// ---------------------------------------------------------------------------
// Built-in Web Instrument Plugins
// ---------------------------------------------------------------------------

function createPolyVoiceHost(ctx, output, initialParams, spawnVoice) {
  const params = { ...initialParams }
  const active = new Map()
  let bendSemitones = 0
  let modAmount = 0

  return {
    noteOn(pitch, velocity = 100, time = ctx.currentTime) {
      const t = Math.max(time ?? 0, ctx.currentTime)
      const prev = active.get(pitch)
      if (prev) {
        prev.stop(t)
        active.delete(pitch)
      }
      const normVel = velocity > 1 ? velocityGain(velocity) : Math.max(0.02, Math.min(1, velocity))
      const freq = midiToFreq(pitch + bendSemitones)
      const voice = spawnVoice(ctx, output, freq, normVel, t, params, { modAmount })
      active.set(pitch, voice)
    },
    noteOff(pitch, time = ctx.currentTime) {
      const voice = active.get(pitch)
      if (!voice) return
      active.delete(pitch)
      voice.stop(Math.max(time ?? 0, ctx.currentTime))
    },
    setParam(key, value) {
      params[key] = Number(value)
    },
    send(event) {
      if (event?.type === 'pitch-bend') bendSemitones = (event.value || 0) * 2
      else if (event?.type === 'mod') modAmount = event.value || 0
    },
    dispose() {
      const now = ctx.currentTime
      for (const voice of active.values()) {
        try { voice.stop(now) } catch (_) {}
      }
      active.clear()
    },
  }
}

const WEB_INSTRUMENT_DEFS = [
  {
    descriptor: normalizePluginDescriptor({
      id: 'web:sub-bass',
      format: 'web',
      kind: 'instrument',
      isInstrument: true,
      isEffect: false,
      name: 'Sub Bass Plugin',
      vendor: 'Synth Web',
      parameters: [
        { id: 'cutoff', name: 'Cutoff', min: 80, max: 4000, step: 10, defaultValue: 620, label: 'Cutoff', unit: 'Hz' },
        { id: 'resonance', name: 'Resonance', min: 0.5, max: 14, step: 0.1, defaultValue: 2.5, label: 'Resonance' },
        { id: 'subLevel', name: 'Sub', min: 0, max: 1, step: 0.01, defaultValue: 0.65, label: 'Sub' },
        { id: 'attack', name: 'Attack', min: 0.002, max: 0.4, step: 0.002, defaultValue: 0.01, label: 'Attack', unit: 's' },
        { id: 'release', name: 'Release', min: 0.02, max: 1.5, step: 0.01, defaultValue: 0.18, label: 'Release', unit: 's' },
      ],
    }),
    create(ctx, output, initialParams = {}) {
      return createPolyVoiceHost(ctx, output, {
        cutoff: 620, resonance: 2.5, subLevel: 0.65, attack: 0.01, release: 0.18, ...initialParams,
      }, (c, out, freq, vel, t, p) => {
        const saw = c.createOscillator()
        const sub = c.createOscillator()
        const sawGain = c.createGain()
        const subGain = c.createGain()
        const filter = c.createBiquadFilter()
        const amp = c.createGain()

        saw.type = 'sawtooth'
        saw.frequency.setValueAtTime(freq, t)
        sub.type = 'sine'
        sub.frequency.setValueAtTime(freq * 0.5, t)
        sawGain.gain.value = 0.5
        subGain.gain.value = p.subLevel ?? 0.65

        filter.type = 'lowpass'
        filter.frequency.setValueAtTime(Math.max(60, p.cutoff ?? 620), t)
        filter.Q.setValueAtTime(p.resonance ?? 2.5, t)

        const atk = Math.max(0.002, p.attack ?? 0.01)
        amp.gain.setValueAtTime(0.0001, t)
        amp.gain.linearRampToValueAtTime(vel * 0.55, t + atk)

        saw.connect(sawGain)
        sub.connect(subGain)
        sawGain.connect(filter)
        subGain.connect(filter)
        filter.connect(amp)
        amp.connect(out)

        saw.start(t)
        sub.start(t)

        return {
          stop(stopTime = c.currentTime) {
            const rel = Math.max(0.015, p.release ?? 0.18)
            const end = Math.max(stopTime, t + atk)
            amp.gain.cancelScheduledValues(end)
            amp.gain.setValueAtTime(Math.max(0.0001, amp.gain.value || vel * 0.55), end)
            amp.gain.exponentialRampToValueAtTime(0.0001, end + rel)
            saw.stop(end + rel + 0.02)
            sub.stop(end + rel + 0.02)
          },
        }
      })
    },
  },
  {
    descriptor: normalizePluginDescriptor({
      id: 'web:chiptune',
      format: 'web',
      kind: 'instrument',
      isInstrument: true,
      isEffect: false,
      name: '8-Bit Pulse Plugin',
      vendor: 'Synth Web',
      parameters: [
        { id: 'detune', name: 'Detune', min: 0, max: 35, step: 1, defaultValue: 8, label: 'Detune', unit: 'c' },
        { id: 'cutoff', name: 'Filter', min: 400, max: 12000, step: 100, defaultValue: 5500, label: 'Filter', unit: 'Hz' },
        { id: 'attack', name: 'Attack', min: 0.001, max: 0.2, step: 0.002, defaultValue: 0.005, label: 'Attack', unit: 's' },
        { id: 'release', name: 'Release', min: 0.02, max: 1.0, step: 0.01, defaultValue: 0.12, label: 'Release', unit: 's' },
      ],
    }),
    create(ctx, output, initialParams = {}) {
      return createPolyVoiceHost(ctx, output, {
        detune: 8, cutoff: 5500, attack: 0.005, release: 0.12, ...initialParams,
      }, (c, out, freq, vel, t, p) => {
        const osc1 = c.createOscillator()
        const osc2 = c.createOscillator()
        const filter = c.createBiquadFilter()
        const amp = c.createGain()

        osc1.type = 'square'
        osc2.type = 'square'
        osc1.frequency.setValueAtTime(freq, t)
        osc2.frequency.setValueAtTime(freq, t)
        osc1.detune.setValueAtTime(-(p.detune ?? 8), t)
        osc2.detune.setValueAtTime(p.detune ?? 8, t)

        filter.type = 'lowpass'
        filter.frequency.setValueAtTime(p.cutoff ?? 5500, t)

        const atk = Math.max(0.001, p.attack ?? 0.005)
        amp.gain.setValueAtTime(0.0001, t)
        amp.gain.linearRampToValueAtTime(vel * 0.3, t + atk)

        osc1.connect(filter)
        osc2.connect(filter)
        filter.connect(amp)
        amp.connect(out)

        osc1.start(t)
        osc2.start(t)

        return {
          stop(stopTime = c.currentTime) {
            const rel = Math.max(0.015, p.release ?? 0.12)
            const end = Math.max(stopTime, t + atk)
            amp.gain.cancelScheduledValues(end)
            amp.gain.setValueAtTime(Math.max(0.0001, amp.gain.value || vel * 0.3), end)
            amp.gain.exponentialRampToValueAtTime(0.0001, end + rel)
            osc1.stop(end + rel + 0.02)
            osc2.stop(end + rel + 0.02)
          },
        }
      })
    },
  },
  {
    descriptor: normalizePluginDescriptor({
      id: 'web:electric-piano',
      format: 'web',
      kind: 'instrument',
      isInstrument: true,
      isEffect: false,
      name: 'EP Tine Plugin',
      vendor: 'Synth Web',
      parameters: [
        { id: 'tine', name: 'Tine', min: 0, max: 1, step: 0.01, defaultValue: 0.45, label: 'Tine' },
        { id: 'decay', name: 'Decay', min: 0.2, max: 4.0, step: 0.05, defaultValue: 1.6, label: 'Decay', unit: 's' },
        { id: 'release', name: 'Release', min: 0.04, max: 1.5, step: 0.02, defaultValue: 0.28, label: 'Release', unit: 's' },
      ],
    }),
    create(ctx, output, initialParams = {}) {
      return createPolyVoiceHost(ctx, output, {
        tine: 0.45, decay: 1.6, release: 0.28, ...initialParams,
      }, (c, out, freq, vel, t, p) => {
        const carrier = c.createOscillator()
        const mod = c.createOscillator()
        const modGain = c.createGain()
        const amp = c.createGain()

        carrier.type = 'sine'
        mod.type = 'sine'
        carrier.frequency.setValueAtTime(freq, t)
        mod.frequency.setValueAtTime(freq * 7, t)

        const tineAmt = (p.tine ?? 0.45) * freq * 1.4
        modGain.gain.setValueAtTime(tineAmt, t)
        modGain.gain.exponentialRampToValueAtTime(Math.max(0.01, tineAmt * 0.05), t + 0.18)

        const decay = Math.max(0.2, p.decay ?? 1.6)
        amp.gain.setValueAtTime(0.0001, t)
        amp.gain.linearRampToValueAtTime(vel * 0.45, t + 0.006)
        amp.gain.exponentialRampToValueAtTime(0.001, t + decay)

        mod.connect(modGain)
        modGain.connect(carrier.frequency)
        carrier.connect(amp)
        amp.connect(out)

        carrier.start(t)
        mod.start(t)

        return {
          stop(stopTime = c.currentTime) {
            const rel = Math.max(0.02, p.release ?? 0.28)
            const end = Math.max(stopTime, t + 0.01)
            amp.gain.cancelScheduledValues(end)
            amp.gain.setValueAtTime(Math.max(0.0001, amp.gain.value || vel * 0.25), end)
            amp.gain.exponentialRampToValueAtTime(0.0001, end + rel)
            carrier.stop(end + rel + 0.02)
            mod.stop(end + rel + 0.02)
          },
        }
      })
    },
  },
]

const EFFECT_BY_ID = new Map(WEB_EFFECT_DEFS.map(d => [d.descriptor.id, d]))
const INSTRUMENT_BY_ID = new Map(WEB_INSTRUMENT_DEFS.map(d => [d.descriptor.id, d]))

export function listWebPlugins() {
  return [
    ...WEB_INSTRUMENT_DEFS.map(d => d.descriptor),
    ...WEB_EFFECT_DEFS.map(d => d.descriptor),
  ]
}

export function webPluginDescriptor(pluginId) {
  return INSTRUMENT_BY_ID.get(pluginId)?.descriptor || EFFECT_BY_ID.get(pluginId)?.descriptor || null
}

export function createWebPluginEffect(ctx, pluginId, values = {}) {
  const def = EFFECT_BY_ID.get(pluginId)
  if (!def) return null
  return def.create(ctx, values)
}

export function createWebPluginInstrument(ctx, output, pluginId, params = {}) {
  const def = INSTRUMENT_BY_ID.get(pluginId)
  if (!def) return null
  return def.create(ctx, output, params)
}

import { describe, expect, it } from 'vitest'
import { decodeWav, encodeWav } from '../src/shared/sample-lab/wav.js'
import {
  applyOps, biquad, bitcrush, fade, gain, loop, normalize, pitch, resample, reverse, saturate, stretch, toMono, trim,
} from '../src/shared/sample-lab/dsp.js'
import { classifyHit, detectBpm, detectKey, extractDrums, fft, keyShift, levels, peaks } from '../src/shared/sample-lab/analyze.js'
import { flip, sliceAudio } from '../src/shared/sample-lab/chop.js'

const SR = 48000
const audio = (samples, sampleRate = SR) => ({ sampleRate, channels: [samples] })
const sine = (hz, seconds = 1, amplitude = 0.8) => Float32Array.from(
  { length: Math.round(seconds * SR) }, (_, i) => amplitude * Math.sin(2 * Math.PI * hz * i / SR),
)
const rms = samples => Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length)
const frequency = samples => {
  let crossings = 0
  for (let i = 1; i < samples.length; i++) if (samples[i - 1] <= 0 && samples[i] > 0) crossings++
  return crossings * SR / samples.length
}
const noise = seed => () => {
  seed = (seed * 16807) % 2147483647
  return 2 * seed / 2147483647 - 1
}

function drumSounds() {
  const random = noise(1)
  const kick = sine(60, 0.18).map((value, i) => value * Math.exp(-i / 1700))
  const snare = sine(200, 0.13, 0.55).map((value, i) => (value + 0.6 * random()) * Math.exp(-i / 1000))
  const raw = Float32Array.from({ length: SR * 0.08 }, () => random())
  const [hat] = biquad([raw], SR, 'highpass', 8000, undefined, 24)
  return { kick, snare, hat: hat.map((value, i) => value * Math.exp(-i / 700)) }
}

function pcmWav(bits, samples, extensible = false) {
  const sampleBytes = bits / 8
  const fmtSize = extensible ? 40 : 16
  const dataSize = samples.length * sampleBytes
  const bytes = new Uint8Array(12 + 10 + 8 + fmtSize + 8 + dataSize + (dataSize & 1))
  const view = new DataView(bytes.buffer)
  const tag = (offset, value) => bytes.set(Array.from(value, char => char.charCodeAt(0)), offset)
  tag(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  tag(8, 'WAVE')
  tag(12, 'JUNK')
  view.setUint32(16, 1, true)
  bytes[20] = 5
  tag(22, 'fmt ')
  view.setUint32(26, fmtSize, true)
  view.setUint16(30, extensible ? 0xFFFE : 1, true)
  view.setUint16(32, 1, true)
  view.setUint32(34, SR, true)
  view.setUint32(38, SR * sampleBytes, true)
  view.setUint16(42, sampleBytes, true)
  view.setUint16(44, bits, true)
  if (extensible) {
    view.setUint16(46, 22, true)
    view.setUint16(48, bits, true)
    bytes.set([1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xAA, 0, 0x38, 0x9B, 0x71], 54)
  }
  const data = 30 + fmtSize
  tag(data, 'data')
  view.setUint32(data + 4, dataSize, true)
  for (let i = 0; i < samples.length; i++) {
    for (let byte = 0; byte < sampleBytes; byte++) bytes[data + 8 + i * sampleBytes + byte] = samples[i] >> (8 * byte)
  }
  return bytes
}

describe('sample lab WAV', () => {
  it('round trips stereo PCM16 and clamps out-of-range samples', () => {
    const channels = [Float32Array.of(-1.2, 0, 0.12345, 1.2), Float32Array.of(0.5, -0.25, -1, 0.75)]
    const decoded = decodeWav(encodeWav({ channels, sampleRate: 44100 }, { bits: 16 }))
    expect(decoded.sampleRate).toBe(44100)
    expect(decoded.channels[1]).toEqual(channels[1])
    expect(decoded.channels[0][0]).toBe(-1)
    expect(decoded.channels[0][2]).toBeCloseTo(channels[0][2], 4)
    expect(decoded.channels[0][3]).toBe(32767 / 32768)
  })

  it('preserves float samples and honors a Buffer view of the WAV', () => {
    const input = audio(Float32Array.of(-1.25, 0.12345678, 0, 2))
    const wrapped = Buffer.concat([Buffer.alloc(3), encodeWav(input, { bits: 32 }), Buffer.alloc(7)])
    expect(decodeWav(wrapped.subarray(3, -7))).toEqual(input)
  })

  it('decodes 8, 24, 32-bit PCM and extensible PCM with odd-size RIFF chunks', () => {
    expect(decodeWav(pcmWav(8, [0, 128, 192])).channels[0]).toEqual(Float32Array.of(-1, 0, 0.5))
    for (const extensible of [false, true]) {
      const wav = pcmWav(24, [-8388608, -4194304, 2097152], extensible)
      expect(decodeWav(wav).channels[0]).toEqual(Float32Array.of(-1, -0.5, 0.25))
    }
    expect(decodeWav(pcmWav(32, [-2147483648, 1073741824])).channels[0]).toEqual(Float32Array.of(-1, 0.5))
  })

  it('decodes float32 with the extensible subformat GUID', () => {
    const wav = pcmWav(32, [0, 0], true)
    const view = new DataView(wav.buffer)
    view.setUint32(54, 3, true)
    view.setFloat32(78, -1.5, true)
    view.setFloat32(82, 0.12345, true)
    expect(decodeWav(wav).channels[0]).toEqual(Float32Array.of(-1.5, 0.12345))
    wav[69] = 0
    expect(() => decodeWav(wav)).toThrow(/unsupported extensible subformat/)
  })

  it('accepts a missing final pad byte', () => {
    const wav = pcmWav(24, [4194304])
    expect(decodeWav(wav.subarray(0, -1)).channels[0]).toEqual(Float32Array.of(0.5))
  })

  it('reads only whole frames from truncated and streaming WAV data', () => {
    const left = Float32Array.of(0.5, -0.5)
    const right = Float32Array.of(0.25, -0.25)
    const wav = encodeWav({ sampleRate: SR, channels: [left, right] })
    const truncated = wav.subarray(0, -1)
    const firstFrame = [left.subarray(0, 1), right.subarray(0, 1)]
    expect(decodeWav(truncated).channels).toEqual(firstFrame)
    const view = new DataView(wav.buffer)
    view.setUint32(4, 0xFFFFFFFF, true)
    view.setUint32(40, 0xFFFFFFFF, true)
    expect(decodeWav(wav).channels).toEqual([left, right])
    expect(decodeWav(truncated).channels).toEqual(firstFrame)
  })

  it('rejects missing chunks and unsupported WAV formats clearly', () => {
    const wav = pcmWav(24, [0])
    expect(() => decodeWav(wav.subarray(0, 46))).toThrow(/missing fmt or data/)
    const missingFormat = wav.slice()
    missingFormat.set([74, 85, 78, 75], 22) // JUNK
    expect(() => decodeWav(missingFormat)).toThrow(/missing fmt or data/)
    wav[30] = 6
    expect(() => decodeWav(wav)).toThrow(/unsupported format 6/)
  })
})

describe('sample lab DSP', () => {
  it('reverses, gains, normalizes, and applies ops without mutating the input', () => {
    const input = audio(Float32Array.of(0.5, -0.25, 0.125))
    expect(reverse(input.channels)[0]).toEqual(Float32Array.of(0.125, -0.25, 0.5))
    expect(gain(input.channels, 20 * Math.log10(2))[0]).toEqual(Float32Array.of(1, -0.5, 0.25))
    expect(normalize(input.channels, 0)[0]).toEqual(Float32Array.of(1, -0.5, 0.25))
    expect(applyOps(input, [{ op: 'reverse' }, { op: 'normalize', peakDb: 0 }]).channels[0])
      .toEqual(Float32Array.of(0.25, -0.5, 1))
    expect(input.channels[0]).toEqual(Float32Array.of(0.5, -0.25, 0.125))
    expect(() => applyOps(input, [{ op: 'missing' }])).toThrow('unknown op: missing')
  })

  it('trims, fades, folds down, repeats, and holds crushed samples', () => {
    const channels = [Float32Array.of(0.25, 0.5, -0.25, -0.5)]
    expect(trim(channels, 4, 0.25, 0.75)[0]).toEqual(Float32Array.of(0.5, -0.25))
    expect(fade(channels, 4, 0.5, 0.5)[0]).toEqual(Float32Array.of(0, 0.5, -0.25, -0))
    expect(toMono([channels[0], reverse(channels)[0]])[0]).toEqual(Float32Array.of(-0.125, 0.125, 0.125, -0.125))
    expect(loop(channels, 2)[0]).toEqual(Float32Array.of(...channels[0], ...channels[0]))
    expect(bitcrush(channels, 2, 2)[0]).toEqual(Float32Array.of(0.5, 0.5, 0, 0))
  })

  it('lowpass passes 100 Hz and highpass passes 5 kHz with rejection in the other band', () => {
    const low = sine(100), high = sine(5000)
    const response = (input, type, slope) => {
      const [filtered] = biquad([input], SR, type, 1000, undefined, slope)
      return 20 * Math.log10(rms(filtered.subarray(SR / 10)) / rms(input))
    }
    for (const slope of [12, 24]) {
      expect(response(low, 'lowpass', slope)).toBeGreaterThan(-1)
      expect(response(high, 'lowpass', slope)).toBeLessThan(-20)
      expect(response(low, 'highpass', slope)).toBeLessThan(-20)
      expect(response(high, 'highpass', slope)).toBeGreaterThan(-1)
    }
    expect(rms(applyOps(audio(high), [{ op: 'lowend' }]).channels[0])).toBeLessThan(0.05)
    expect(rms(applyOps(audio(low), [{ op: 'highend' }]).channels[0])).toBeLessThan(0.05)
  })

  it('adds saturation harmonics with output RMS within 3 dB', () => {
    const dry = sine(375, 4096 / SR)
    const harmonic = samples => {
      const { real, imag } = fft(Float64Array.from(samples))
      return Math.hypot(real[96], imag[96]) / Math.hypot(real[32], imag[32])
    }
    expect(harmonic(dry)).toBeLessThan(1e-6)
    for (const mode of ['tanh', 'hard', 'fold']) {
      const [wet] = saturate([dry], 18, mode)
      expect(Math.abs(20 * Math.log10(rms(wet) / rms(dry)))).toBeLessThan(3)
      expect(harmonic(wet)).toBeGreaterThan(0.05)
    }
    const [blended] = saturate([dry], 18, 'fold', 0.5)
    expect(Math.abs(20 * Math.log10(rms(blended) / rms(dry)))).toBeLessThan(3)
  })

  it('repitches with resampling or at the original duration', () => {
    const source = sine(220)
    const [varispeed] = pitch([source], SR, 12, 'varispeed')
    expect(varispeed).toHaveLength(SR / 2)
    expect(frequency(varispeed)).toBeCloseTo(440, 0)
    expect(resample([source], 2)[0]).toEqual(varispeed)
    const [preserved] = pitch([source], SR, 12, 'preserve')
    expect(Math.abs(preserved.length / SR - 1)).toBeLessThan(0.02)
    expect(Math.abs(frequency(preserved) - 440)).toBeLessThan(5)
    const [down] = pitch([source], SR, -12, 'preserve')
    expect(down).toHaveLength(SR)
    expect(Math.abs(frequency(down) - 110)).toBeLessThan(3)
  })

  it('lengthens and shortens at the original pitch', () => {
    const source = sine(220)
    for (const ratio of [1.5, 0.65]) {
      const [out] = stretch([source], SR, ratio)
      expect(Math.abs(out.length / (SR * ratio) - 1)).toBeLessThan(0.02)
      expect(Math.abs(frequency(out) - 220)).toBeLessThan(3)
    }
  })
})

describe('sample lab analysis', () => {
  it('finds a 120 BPM click train', () => {
    const source = new Float32Array(SR * 4)
    for (let at = 0; at < source.length; at += SR / 2) source.fill(0.7, at, at + 100)
    const result = detectBpm(audio(source))
    expect(Math.abs(result.bpm - 120)).toBeLessThan(1)
    expect(result.confidence).toBeGreaterThan(0.5)
    expect(detectBpm(audio(new Float32Array(SR)))).toEqual({ bpm: null, confidence: 0 })
  })

  it('finds C major and A minor in synthetic tonal material', () => {
    for (const [notes, key] of [[[60, 64, 67], 'C major'], [[57, 60, 64], 'A minor']]) {
      const tones = notes.map(note => sine(440 * 2 ** ((note - 69) / 12), 0.6, 0.2))
      const material = tones[0].map((value, i) => value + tones[1][i] + tones[2][i])
      expect(detectKey(audio(material))).toMatchObject({ key })
    }
    const sequence = [60, 62, 64, 65, 67, 69, 71, 72, 60]
    const scale = new Float32Array(sequence.length * Math.round(0.2 * SR))
    sequence.forEach((note, i) => scale.set(sine(440 * 2 ** ((note - 69) / 12), 0.2), i * SR / 5))
    expect(detectKey(audio(scale)).key).toBe('C major')
    const random = noise(5)
    expect(detectKey(audio(Float32Array.from({ length: SR }, () => random()))).confidence).toBeLessThan(0.1)
  })

  it('finds a quiet major triad under a loud bass note in the same key', () => {
    const tone = (note, amplitude) => sine(440 * 2 ** ((note - 69) / 12), 0.6, amplitude)
    const [root, third, fifth] = [60, 64, 67].map(note => tone(note, 0.08))
    const bass = tone(28, 0.75) // E1 under C major
    const mixed = bass.map((value, i) => value + root[i] + third[i] + fifth[i])
    expect(detectKey(audio(mixed)).key).toBe('C major')
  })

  it('shifts enharmonic and relative keys by the nearest interval', () => {
    expect(keyShift('C major', 'D major')).toBe(2)
    expect(keyShift('C major', 'B major')).toBe(-1)
    expect(keyShift('A minor', 'C major')).toBe(0)
    expect(keyShift('C major', 'A minor')).toBe(0)
    expect(keyShift('D major', 'A minor')).toBe(-2)
    expect(keyShift('Bb minor', 'A# minor')).toBe(0)
    expect(Math.abs(keyShift('C', 'F#'))).toBe(6)
    expect(() => keyShift('Q', 'C')).toThrow(/invalid key/)
  })

  it('measures peaks and RMS across all channels', () => {
    const stereo = { sampleRate: SR, channels: [Float32Array.of(0.5, 1), Float32Array.of(-0.5, -1)] }
    expect(peaks(stereo, 2)).toEqual([{ min: -0.5, max: 0.5 }, { min: -1, max: 1 }])
    expect(levels(stereo)).toEqual({ peakDb: 0, rmsDb: 20 * Math.log10(Math.sqrt(0.625)) })
  })

  it('classifies kick, snare, and hat and recovers a one-bar pattern', () => {
    const sounds = drumSounds()
    for (const [kind, segment] of Object.entries(sounds)) expect(classifyHit(segment, SR)).toBe(kind)
    const source = new Float32Array(SR * 2)
    for (const [kind, beats] of Object.entries({ kick: [0, 2], snare: [1, 3], hat: [0.5, 1.5, 2.5, 3.5] })) {
      for (const beat of beats) source.set(sounds[kind], beat * SR / 2)
    }
    const result = extractDrums(audio(source), { bpm: 120 })
    expect(result.hits).toHaveLength(8)
    expect(result.hits[0]).toMatchObject({ at: 0, class: 'kick' })
    expect(result.pattern).toEqual({
      kick: 'x.......x.......',
      snare: '....x.......x...',
      hat: '..x...x...x...x.',
    })
  })
})

describe('layered drum extraction', () => {
  it('finds snares and hats layered on kicks and quiet off-beat hats', () => {
    const sr = 44100, beat = sr / 2, mix = new Float32Array(sr * 2)
    const random = noise(7)
    const [hat] = biquad([Float32Array.from({ length: 3000 }, () => random())], sr, 'highpass', 8000, undefined, 24)
    for (let b = 0; b < 4; b++) {
      const t0 = b * beat
      for (let i = 0; i < 9000; i++) mix[t0 + i] += 0.8 * Math.exp(-i / 2500) * Math.sin(2 * Math.PI * (55 + 60 * Math.exp(-i / 800)) * i / sr)
      if (b % 2) for (let i = 0; i < 6000; i++) mix[t0 + i] += 0.5 * Math.exp(-i / 1500) * (random() + 0.3 * Math.sin(2 * Math.PI * 200 * i / sr))
      for (const offset of [0, beat / 2]) for (let i = 0; i < 3000; i++) mix[t0 + offset + i] += 0.3 * Math.exp(-i / 400) * hat[i]
    }
    const { pattern } = extractDrums({ sampleRate: sr, channels: [mix] }, { bpm: 120 })
    expect(pattern.kick).toBe('x...x...x...x...')
    expect(pattern.snare).toBe('....x.......x...')
    // A hat under a snare is masked by the snare's noise: a known limit of classification.
    expect(pattern.hat).toBe('x.x...x.x.x...x.')
  })
})

describe('sample lab chops', () => {
  it('covers the full source with contiguous grid, equal and onset regions', () => {
    const source = new Float32Array(SR * 2)
    const { kick } = drumSounds()
    for (const beat of [0, 1, 2, 3]) source.set(kick, beat * SR / 2)
    for (const mode of ['grid', 'equal', 'onsets']) {
      const regions = sliceAudio(audio(source), { mode, count: 4, bpm: 120, beats: 1 })
      expect(regions).toHaveLength(4)
      expect(regions[0].start).toBe(0)
      expect(regions.at(-1).end).toBe(source.length)
      regions.forEach(({ start, end }, i) => {
        expect(end).toBeGreaterThan(start)
        if (i) expect(start).toBe(regions[i - 1].end)
      })
    }
    const silent = sliceAudio(audio(new Float32Array(SR)), { mode: 'onsets', count: 16 })
    expect(silent).toHaveLength(16)
    expect(silent.at(-1).end).toBe(SR)
  })

  it('flips, truncates and pads slots, with reverse, silence and per-slot pitch', () => {
    const rate = 1000
    const slices = [
      audio(Float32Array.from({ length: 160 }, (_, i) => i / 160), rate),
      audio(new Float32Array(50).fill(0.5), rate),
    ]
    const { channels: [out] } = flip(slices, { order: [1, 'r0', null, 0], bpm: 120, stepBeats: 0.25, pitch: [0, 0, null, 12] })
    expect(out).toHaveLength(500)
    expect(out[0]).toBe(0.5)
    expect(out[49]).toBe(0)
    expect(out[100]).toBe(0)
    expect(out[125]).toBeCloseTo(159 / 160)
    expect(out[126]).toBeCloseTo(158 / 160)
    expect(out[249]).toBe(0)
    expect(out.subarray(250, 375).every(value => value === 0)).toBe(true)
    expect(out[376]).toBeCloseTo(2 / 160)
    expect(out[455]).toBe(0)
  })
})

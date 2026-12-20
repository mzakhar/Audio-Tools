import { biquad } from './dsp.js'
import { estimateBars, mono, onsetEnvelope, pickOnsets } from '../../renderer/js/pads/slicer.js'

/** Forward radix-2 FFT. Real and imaginary arrays are updated in place. */
export function fft(real, imag = new Float64Array(real.length)) {
  const n = real.length
  if (!n || (n & (n - 1)) || imag.length !== n) throw new Error('FFT requires matching power-of-two buffers')
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const r = real[i], q = imag[i]
      real[i] = real[j]
      imag[i] = imag[j]
      real[j] = r
      imag[j] = q
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2
    const rotationReal = Math.cos(-2 * Math.PI / size)
    const rotationImag = Math.sin(-2 * Math.PI / size)
    for (let start = 0; start < n; start += size) {
      let cos = 1, sin = 0
      for (let k = start; k < start + half; k++) {
        const j = k + half
        const r = real[j] * cos - imag[j] * sin
        const q = real[j] * sin + imag[j] * cos
        real[j] = real[k] - r
        imag[j] = imag[k] - q
        real[k] += r
        imag[k] += q
        const nextCos = cos * rotationReal - sin * rotationImag
        sin = cos * rotationImag + sin * rotationReal
        cos = nextCos
      }
    }
  }
  return { real, imag }
}

function spectrum(size) {
  const real = new Float64Array(size)
  const imag = new Float64Array(size)
  const window = real.map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size))
  const power = new Float64Array(size / 2 + 1)
  return (samples, offset = 0, length = size) => {
    for (let i = 0; i < size; i++) {
      real[i] = i < length ? (samples[offset + i] ?? 0) * window[Math.floor(i * size / length)] : 0
    }
    imag.fill(0)
    fft(real, imag)
    for (let i = 0; i < power.length; i++) power[i] = real[i] ** 2 + imag[i] ** 2
    return power
  }
}

function transients(samples, sampleRate, sensitivity) {
  const { env, hop } = onsetEnvelope(samples, sampleRate)
  const onsets = pickOnsets(env, hop, sampleRate, { sensitivity })
  // The slicer's envelope starts at frame 1. Include attacks already in progress at frame 0.
  let earlyEnergy = 0
  const window = Math.min(hop * 2, samples.length)
  for (let i = 0; i < window; i++) earlyEnergy += samples[i] ** 2
  if (earlyEnergy / window > 1e-6 && (!onsets.length || onsets[0].at >= 2 * hop)) {
    onsets.unshift({ at: 0, strength: Math.log1p(earlyEnergy / window / 1e-8) })
  }
  return { env, hop, onsets }
}

export function detectOnsets({ sampleRate, channels }, { sensitivity = 0.5 } = {}) {
  return transients(mono(channels), sampleRate, sensitivity).onsets.map(hit => hit.at / sampleRate)
}

function tempoFrom({ env, hop, onsets }, sampleRate) {
  const framesPerSecond = sampleRate / hop
  const minLag = Math.max(1, Math.round(framesPerSecond * 60 / 250))
  const maxLag = Math.min(env.length - 1, Math.ceil(framesPerSecond * 60 / 35))
  if (onsets.length < 2 || maxLag < minLag) return { bpm: null, confidence: 0 }
  const attacks = new Float64Array(env.length)
  for (const { at, strength } of onsets) {
    const frame = at / hop
    const amplitude = Math.min(strength, 12)
    attacks[frame] = amplitude
    // A triangular peak tolerates onset jitter and gives sub-hop interpolation room.
    for (let delta = 1; delta <= 2; delta++) {
      if (frame - delta >= 0) attacks[frame - delta] = amplitude * (1 - delta / 3)
      if (frame + delta < attacks.length) attacks[frame + delta] = amplitude * (1 - delta / 3)
    }
  }
  const power = attacks.reduce((sum, value) => sum + value * value, 0)
  const scores = new Float64Array(maxLag + 1)
  let best = minLag
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0
    for (let i = lag; i < attacks.length; i++) sum += attacks[i] * attacks[i - lag]
    scores[lag] = sum / power
    if (scores[lag] > scores[best]) best = lag
  }
  const confidence = scores[best]
  if (confidence <= 0) return { bpm: null, confidence: 0 }
  let lag = best
  if (best > minLag && best < maxLag) {
    const left = scores[best - 1], right = scores[best + 1]
    const curvature = left + right - 2 * confidence
    if (curvature < 0) lag += 0.5 * (left - right) / curvature
  }
  let bpm = framesPerSecond * 60 / lag
  while (bpm < 70) bpm *= 2
  while (bpm > 180) bpm /= 2
  return { bpm: Math.round(bpm * 100) / 100, confidence }
}

export function detectBpm({ sampleRate, channels }) {
  return tempoFrom(transients(mono(channels), sampleRate, 0.65), sampleRate)
}

const TONICS = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']
const PROFILES = {
  major: [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
  minor: [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17],
}

function centeredUnit(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const centered = values.map(value => value - mean)
  const norm = Math.hypot(...centered)
  return centered.map(value => norm ? value / norm : 0)
}

const KEY_PROFILES = Object.entries(PROFILES).map(([mode, values]) => [mode, centeredUnit(values)])

export function detectKey({ sampleRate, channels }) {
  const samples = mono(channels)
  const size = 8192
  const readSpectrum = spectrum(size)
  const chroma = new Float64Array(12)
  const low = Math.max(1, Math.ceil(80 * size / sampleRate))
  const high = Math.min(size / 2 - 1, Math.ceil(5000 * size / sampleRate))
  let tonalFrames = 0
  for (let start = 0; start < samples.length; start += size / 2) {
    const length = Math.min(size, samples.length - start)
    if (length < 3 || (start > 0 && length < size / 2)) break
    const power = readSpectrum(samples, start, length)
    let total = 0
    for (let k = low; k < power.length; k++) total += power[k]
    if (total < 1e-9) continue
    const peaks = []
    for (let k = low; k <= high; k++) {
      if (power[k] > power[k - 1] && power[k] >= power[k + 1]) peaks.push(k)
    }
    peaks.sort((a, b) => power[b] - power[a])
    const leading = peaks.slice(0, 12)
    const concentrated = leading.reduce((sum, k) => sum + power[k] + power[k - 1] + power[k + 1], 0)
    if (concentrated < 0.18 * total) continue
    tonalFrames++
    for (const k of leading) {
      if (power[k] < power[leading[0]] * 0.01) break
      const left = Math.log(Math.max(power[k - 1], 1e-30))
      const mid = Math.log(power[k])
      const right = Math.log(Math.max(power[k + 1], 1e-30))
      const offset = 0.5 * (left - right) / (left + right - 2 * mid)
      const hz = (k + offset) * sampleRate / size
      const note = Math.round(69 + 12 * Math.log2(hz / 440))
      chroma[((note % 12) + 12) % 12] += Math.log1p(Math.sqrt(power[k]))
    }
  }
  if (!tonalFrames) return { key: null, tonic: null, mode: null, confidence: 0 }
  const unit = centeredUnit(chroma)
  const scores = KEY_PROFILES.flatMap(([mode, profile]) => TONICS.map((tonic, root) => ({
    key: `${tonic} ${mode}`, tonic, mode,
    score: profile.reduce((sum, weight, index) => sum + weight * unit[(root + index) % 12], 0),
  })))
  scores.sort((a, b) => b.score - a.score)
  const [{ key, tonic, mode, score }, second] = scores
  return { key, tonic, mode, confidence: score - second.score }
}

const db = amplitude => amplitude > 0 ? 20 * Math.log10(amplitude) : -Infinity

export function levels({ channels }) {
  let peak = 0, energy = 0
  for (const channel of channels) {
    for (const value of channel) {
      peak = Math.max(peak, Math.abs(value))
      energy += value * value
    }
  }
  const count = channels.length * channels[0].length
  return { peakDb: db(peak), rmsDb: db(count ? Math.sqrt(energy / count) : 0) }
}

/** Min/max across channels per column, including antiphase stereo signals. */
export function peaks({ channels }, columns = 64) {
  if (!Number.isSafeInteger(columns) || columns < 1) throw new Error('columns must be a positive integer')
  const length = channels[0].length
  return Array.from({ length: columns }, (_, column) => {
    const from = Math.floor(column * length / columns)
    const to = Math.min(length, Math.max(from + 1, Math.floor((column + 1) * length / columns)))
    let min = Infinity, max = -Infinity
    for (const channel of channels) {
      for (let i = from; i < to; i++) {
        min = Math.min(min, channel[i])
        max = Math.max(max, channel[i])
      }
    }
    return from < to ? { min, max } : { min: 0, max: 0 }
  })
}

export function classifyHit(segment, sampleRate) {
  const length = Math.min(segment.length, Math.round(0.06 * sampleRate))
  if (length < 4) return 'other'
  const size = 2 ** Math.ceil(Math.log2(length))
  const power = spectrum(size)(segment, 0, length)
  const hatBand = Math.min(5000, sampleRate * 0.35)
  let low = 0, mid = 0, high = 0, sum = 0, weighted = 0
  for (let i = 1; i < power.length; i++) {
    const hz = i * sampleRate / size
    const p = power[i]
    if (hz < 150) low += p
    else if (hz < 2000) mid += p
    else if (hz >= hatBand) high += p
    sum += p
    weighted += hz * p
  }
  if (sum < 1e-9) return 'other'
  const centroid = weighted / sum
  if (low / sum >= 0.58 && centroid < 600) return 'kick'
  const midWidth = Math.min(2000, hatBand) - 150
  const highWidth = sampleRate / 2 - hatBand
  // Compare energy density so wide high-frequency bands don't mistake white noise for hats.
  if (high / sum >= 0.55 && centroid >= hatBand && high * midWidth > 2.4 * mid * highWidth) return 'hat'
  if (mid / sum >= 0.18 || (mid / sum >= 0.035 && high / sum >= 0.2)) return 'snare'
  return 'other'
}

// Transient classification, not ML separation. Each onset gets its dominant class. A kick is
// high-passed and the remainder classified again, so a snare or hat layered on a kick still
// registers. Hats too quiet to make an onset in the full mix are found on a high-passed copy.
const LAYER_GATE = 0.25
const HAT_HZ = 7000
const KICK_HZ = 100
const MAX_HIT_SEC = 1
const peakOf = (segment) => { let p = 0; for (const v of segment) p = Math.max(p, Math.abs(v)); return p }
const highpass = (samples, sampleRate, hz) => biquad([samples], sampleRate, 'highpass', hz, Math.SQRT1_2, 24)[0]

export function extractDrums({ sampleRate, channels }, { bpm, sensitivity = 0.65 } = {}) {
  const samples = mono(channels)
  const attacks = transients(samples, sampleRate, sensitivity)
  const seconds = samples.length / sampleRate
  bpm ??= tempoFrom(attacks, sampleRate).bpm ?? estimateBars(seconds)?.bpm ?? 120
  if (!Number.isFinite(bpm) || bpm <= 0) throw new Error('bpm must be greater than zero')
  const look = Math.round(sampleRate * 0.06)
  const aboveKick = highpass(samples, sampleRate, 300)
  const hatBand = highpass(samples, sampleRate, HAT_HZ)
  const hatOnsets = transients(hatBand, sampleRate, sensitivity).onsets
  const hatPeaks = hatOnsets.map(({ at }) => peakOf(hatBand.subarray(at, at + look)))
  const hatFloor = Math.max(0.005, Math.max(0, ...hatPeaks) * LAYER_GATE)
  const kickBand = biquad([samples], sampleRate, 'lowpass', KICK_HZ, Math.SQRT1_2, 24)[0]
  const kickPeaks = attacks.onsets.map(({ at }) => peakOf(kickBand.subarray(at, at + look)))
  const kickFloor = Math.max(0.01, Math.max(0, ...kickPeaks) * LAYER_GATE)
  const hits = []
  attacks.onsets.forEach(({ at }, i) => {
    const end = Math.min(attacks.onsets[i + 1]?.at ?? samples.length, at + MAX_HIT_SEC * sampleRate)
    const segment = samples.subarray(at, Math.min(end, at + look))
    const kind = classifyHit(segment, sampleRate)
    const strength = peakOf(segment)
    if (kind !== 'other') hits.push({ at, end, class: kind, strength })
    if (kind !== 'kick' && kickPeaks[i] >= kickFloor) hits.push({ at, end, class: 'kick', strength: kickPeaks[i] })
    if (kind !== 'kick' && kind !== 'other') return
    const rest = aboveKick.subarray(at, Math.min(end, at + look))
    const restPeak = peakOf(rest)
    const layered = restPeak >= strength * LAYER_GATE ? classifyHit(rest, sampleRate) : 'other'
    if (layered === 'snare' || layered === 'hat') hits.push({ at, end, class: layered, strength: restPeak })
    // Snare noise also fills the hat band, so only a kick without a layered snare is checked for a hat.
    const hatPeak = peakOf(hatBand.subarray(at, Math.min(end, at + look)))
    if (layered === 'other' && hatPeak >= hatFloor) hits.push({ at, end, class: 'hat', strength: hatPeak })
  })
  const near = Math.round(sampleRate * 0.03)
  hatOnsets.forEach(({ at }, i) => {
    if (hatPeaks[i] < hatFloor) return
    if (attacks.onsets.some(onset => Math.abs(onset.at - at) <= near)) return
    const next = attacks.onsets.find(onset => onset.at > at)?.at ?? samples.length
    hits.push({ at, end: Math.min(next, at + MAX_HIT_SEC * sampleRate), class: 'hat', strength: hatPeaks[i] })
  })
  hits.sort((a, b) => a.at - b.at || a.class.localeCompare(b.class))
  const bars = Math.max(1, Math.round(seconds * bpm / 240))
  const rows = Object.fromEntries(['kick', 'snare', 'hat'].map(name => [name, Array(bars * 16).fill('.')]))
  for (const hit of hits) if (rows[hit.class]) rows[hit.class][Math.min(bars * 16 - 1, Math.round(hit.at / sampleRate * bpm / 15))] = 'x'
  return {
    bpm,
    hits: hits.map(hit => ({ ...hit, at: hit.at / sampleRate, end: hit.end / sampleRate })),
    pattern: Object.fromEntries(Object.entries(rows).map(([name, row]) => [name, row.join('')])),
  }
}

function parseKey(key) {
  const match = typeof key === 'string' && /^\s*([A-G])([#b♯♭]?)\s*(major|minor|maj|min|m)?\s*$/i.exec(key)
  if (!match) throw new Error(`invalid key: ${key}; use a name such as A minor or C# major`)
  const [, letter, accidental, name = 'major'] = match
  const tonic = TONICS.indexOf(letter.toUpperCase()) + (/[#♯]/.test(accidental) ? 1 : /[b♭]/i.test(accidental) ? -1 : 0)
  return { tonic, mode: /^m(?:in(?:or)?)?$/i.test(name) ? 'minor' : 'major' }
}

export function keyShift(fromKey, toKey) {
  const from = parseKey(fromKey), to = parseKey(toKey)
  const relative = from.mode === to.mode ? 0 : from.mode === 'major' ? 3 : -3
  return ((to.tonic + relative - from.tonic + 18) % 12) - 6
}

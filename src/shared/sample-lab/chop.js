import { mono, onsetEnvelope, pickOnsets, sliceRegions, snapToZero } from '../../renderer/js/pads/slicer.js'
import { resample, reverse } from './dsp.js'

function beatFrames(sampleRate, beats, bpm) {
  if (!Number.isFinite(bpm) || bpm <= 0) throw new Error('bpm must be greater than zero')
  const frames = beats * sampleRate * 60 / bpm
  if (!Number.isFinite(beats) || frames < 1 || !Number.isFinite(frames)) {
    throw new Error('beat length must be finite and at least one sample')
  }
  return frames
}

export function sliceAudio({ sampleRate, channels }, {
  mode = 'onsets', count = 16, bpm = 120, beats = 1, sensitivity = 0.5,
} = {}) {
  if (!['onsets', 'grid', 'equal'].includes(mode)) throw new Error(`unknown slice mode: ${mode}`)
  if (mode !== 'grid' && (!Number.isSafeInteger(count) || count < 1)) throw new Error('count must be a positive integer')
  const samples = mono(channels)
  const length = samples.length
  if (!length) return []
  if (mode === 'onsets') {
    const { env, hop } = onsetEnvelope(samples, sampleRate)
    const onsets = pickOnsets(env, hop, sampleRate, { sensitivity })
    // The pad slicer trims quiet tails. Here the regions must cover the full source.
    if (Math.abs(samples[length - 1]) <= 0.001) samples[length - 1] = 0.002
    return sliceRegions(samples, sampleRate, onsets, { count: Math.min(count, length) })
  }
  const step = mode === 'grid' ? beatFrames(sampleRate, beats, bpm) : length / Math.min(count, length)
  const regions = []
  let start = 0
  for (let k = 1; Math.round(k * step) < length; k++) {
    const position = Math.round(k * step)
    const end = snapToZero(samples, position, Math.min(256, position - start - 1))
    regions.push({ start, end })
    start = end
  }
  regions.push({ start, end: length })
  return regions
}

/** Assemble audio objects at the first slice's rate. Mono slices are duplicated if needed. */
export function flip(slices, { order, stepBeats = 0.25, bpm = 120, pitch = [] } = {}) {
  if (!slices.length) throw new Error('flip requires at least one slice')
  if (!Array.isArray(order) || !order.length) throw new Error('order must contain at least one slot')
  if (!Array.isArray(pitch) || pitch.length > order.length) throw new Error('pitch needs at most one entry per slot')
  const { sampleRate } = slices[0]
  const count = Math.max(...slices.map(slice => slice.channels.length))
  if (slices.some(slice => ![1, count].includes(slice.channels.length))) {
    throw new Error('slices must have matching channel counts or be mono')
  }
  const step = beatFrames(sampleRate, stepBeats, bpm)
  const length = Math.round(step * order.length)
  if (length > 0x3FFFFFFF) throw new Error('flip exceeds the PCM frame limit')
  const channels = Array.from({ length: count }, () => new Float32Array(length))
  for (let slot = 0; slot < order.length; slot++) {
    const entry = order[slot]
    if (entry === null) continue
    const reversed = typeof entry === 'string' && /^r\d+$/.test(entry)
    const index = reversed ? Number(entry.slice(1)) : entry
    const slice = Number.isInteger(index) && slices[index]
    if (!slice) throw new Error(`invalid slice index: ${entry}`)
    const semitones = pitch[slot] ?? 0
    const rate = 2 ** (semitones / 12) * slice.sampleRate / sampleRate
    if (!Number.isFinite(semitones) || !Number.isFinite(rate) || rate <= 0) throw new Error('invalid slot pitch')
    const start = Math.round(slot * step)
    const end = Math.round((slot + 1) * step)
    // Only resample the part of the slice that can fit in this slot.
    const frames = Math.ceil((end - start) * rate) + 1
    const segment = slice.channels.map(channel => reversed ? channel.subarray(Math.max(0, channel.length - frames)) : channel.subarray(0, frames))
    const source = reversed ? reverse(segment) : segment
    const inputs = rate === 1 ? source : resample(source, rate)
    for (let c = 0; c < count; c++) {
      const input = inputs[c] ?? inputs[0]
      const filled = Math.min(end - start, input.length)
      channels[c].set(input.subarray(0, filled), start)
      const fade = Math.min(filled, Math.round(sampleRate * 0.005))
      for (let i = 0; i < fade; i++) channels[c][start + filled - 1 - i] *= i / Math.max(1, fade - 1)
    }
  }
  return { sampleRate, channels }
}

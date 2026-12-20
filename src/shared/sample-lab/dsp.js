import { mono } from '../../renderer/js/pads/slicer.js'

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const copy = channels => channels.map(channel => channel.slice())

function finite(value, name) {
  if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number`)
  return value
}

function positive(value, name) {
  if (finite(value, name) <= 0) throw new Error(`${name} must be greater than zero`)
  return value
}

function framesFor(length, ratio) {
  const frames = Math.round(length * ratio)
  if (frames > 0x3FFFFFFF) throw new Error('operation exceeds the PCM frame limit')
  return length ? Math.max(1, frames) : 0
}

export function trim(channels, sampleRate, start = 0, end = channels[0].length / sampleRate) {
  const length = channels[0].length
  const from = clamp(Math.round(finite(start, 'start') * sampleRate), 0, length)
  const to = clamp(Math.round(finite(end, 'end') * sampleRate), from, length)
  return channels.map(channel => channel.slice(from, to))
}

export const reverse = channels => channels.map(channel => channel.slice().reverse())
const scale = (channels, factor) => channels.map(channel => channel.map(value => value * factor))
export const gain = (channels, db) => scale(channels, 10 ** (finite(db, 'db') / 20))

export function normalize(channels, peakDb = -1) {
  const target = 10 ** (finite(peakDb, 'peakDb') / 20)
  let peak = 0
  for (const channel of channels) {
    for (const sample of channel) peak = Math.max(peak, Math.abs(sample))
  }
  return scale(channels, peak ? target / peak : 1)
}

export function fade(channels, sampleRate, inSec = 0, outSec = 0) {
  const length = channels[0].length
  const inFrames = clamp(Math.round(finite(inSec, 'in') * sampleRate), 0, length)
  const outFrames = clamp(Math.round(finite(outSec, 'out') * sampleRate), 0, length)
  return channels.map(channel => {
    const result = channel.slice()
    for (let i = 0; i < inFrames; i++) result[i] *= i / Math.max(1, inFrames - 1)
    for (let i = 0; i < outFrames; i++) result[length - 1 - i] *= i / Math.max(1, outFrames - 1)
    return result
  })
}

export function biquad(channels, sampleRate, type, hz, q = Math.SQRT1_2, slope = 12) {
  if (slope !== 12 && slope !== 24) throw new Error('filter slope must be 12 or 24 dB/octave')
  const angle = 2 * Math.PI * Math.min(positive(hz, 'hz'), sampleRate * 0.499) / sampleRate
  const cosine = Math.cos(angle)
  const alpha = Math.sin(angle) / (2 * positive(q, 'q'))
  let b0, b1, b2
  switch (type) {
    case 'lowpass':
      b0 = b2 = (1 - cosine) / 2
      b1 = 2 * b0
      break
    case 'highpass':
      b0 = b2 = (1 + cosine) / 2
      b1 = -2 * b0
      break
    case 'bandpass':
      b0 = alpha
      b1 = 0
      b2 = -alpha
      break
    default:
      throw new Error(`unknown filter: ${type}`)
  }
  const a0 = 1 + alpha
  const a1 = -2 * cosine / a0
  const a2 = (1 - alpha) / a0
  b0 /= a0
  b1 /= a0
  b2 /= a0
  function pass(source, dest) {
    let z1 = 0, z2 = 0
    for (let i = 0; i < source.length; i++) {
      const x = source[i]
      const y = b0 * x + z1
      z1 = b1 * x - a1 * y + z2
      z2 = b2 * x - a2 * y
      dest[i] = y
    }
  }
  return channels.map(channel => {
    const result = new Float32Array(channel.length)
    pass(channel, result)
    if (slope === 24) pass(result, result)
    return result
  })
}

const shapers = {
  tanh: Math.tanh,
  hard: x => clamp(x, -1, 1),
  fold: x => 1 - Math.abs(((x + 1) % 4 + 4) % 4 - 2),
}

export function saturate(channels, drive = 6, mode = 'tanh', mix = 1) {
  if (!Object.hasOwn(shapers, mode)) throw new Error(`unknown saturation mode: ${mode}`)
  const shape = shapers[mode]
  const wet = clamp(finite(mix, 'mix'), 0, 1)
  if (wet === 0) return copy(channels)
  const factor = 10 ** (finite(drive, 'drive') / 20)
  let dryEnergy = 0, wetEnergy = 0, crossEnergy = 0
  const result = channels.map(channel => {
    const output = new Float32Array(channel.length)
    for (let i = 0; i < channel.length; i++) {
      const x = channel[i]
      const y = shape(factor * x)
      output[i] = y
      dryEnergy += x * x
      wetEnergy += y * y
      crossEnergy += x * y
    }
    return output
  })
  const dryMix = 1 - wet
  const wetMix = wetEnergy ? wet * Math.sqrt(dryEnergy / wetEnergy) : wet
  const blendedEnergy = dryMix ** 2 * dryEnergy + wetMix ** 2 * wetEnergy + 2 * dryMix * wetMix * crossEnergy
  const compensation = blendedEnergy > dryEnergy * 1e-12 ? Math.sqrt(dryEnergy / blendedEnergy) : 1
  const dryGain = dryMix * compensation
  const wetGain = wetMix * compensation
  for (let c = 0; c < channels.length; c++) {
    const channel = channels[c]
    const output = result[c]
    for (let i = 0; i < channel.length; i++) output[i] = dryGain * channel[i] + wetGain * output[i]
  }
  return result
}

export function bitcrush(channels, bits = 8, downsample = 1) {
  if (!Number.isInteger(bits) || bits < 1 || bits > 32) throw new Error('bits must be an integer from 1 to 32')
  if (!Number.isSafeInteger(downsample) || downsample < 1) throw new Error('downsample must be a positive integer')
  const scale = 2 ** (bits - 1)
  return channels.map(channel => {
    const result = new Float32Array(channel.length)
    for (let i = 0; i < channel.length; i += downsample) {
      const value = clamp(Math.round(channel[i] * scale), -scale, scale - 1) / scale || 0
      result.fill(value, i, i + downsample)
    }
    return result
  })
}

export const toMono = channels => [mono(channels)]

export function loop(channels, times) {
  if (!Number.isSafeInteger(times) || times < 1) throw new Error('times must be a positive integer')
  const length = channels[0].length
  return channels.map(channel => {
    const result = new Float32Array(framesFor(length, times))
    for (let at = 0; at < result.length; at += length) result.set(channel, at)
    return result
  })
}

/** Varispeed ratio: 2 reads twice as fast and returns half as many frames. */
export function resample(channels, ratio) {
  return interpolate(channels, ratio, framesFor(channels[0].length, 1 / positive(ratio, 'ratio')))
}

function interpolate(channels, step, length) {
  return channels.map(channel => {
    const result = new Float32Array(length)
    const last = channel.length - 1
    for (let i = 0; i < length; i++) {
      const at = Math.min(last, i * step)
      const from = Math.floor(at)
      const left = channel[from]
      result[i] = left + (at - from) * (channel[Math.min(last, from + 1)] - left)
    }
    return result
  })
}

// Use a common alignment for every channel to preserve stereo imaging.
function alignFrame(reference, prev, center, radius, overlap, end, stride) {
  const lo = Math.max(0, center - radius)
  const hi = Math.min(end, center + radius)
  let anchorEnergy = 0
  for (let i = 0; i < overlap; i += stride) anchorEnergy += reference[prev + i] ** 2
  if (anchorEnergy < 1e-12 || lo === hi) return center

  let best = center, score = -Infinity
  function search(from, to, step) {
    for (let candidate = from; candidate <= to; candidate += step) {
      let dot = 0, energy = 0
      for (let i = 0; i < overlap; i += stride) {
        const sample = reference[candidate + i]
        dot += sample * reference[prev + i]
        energy += sample * sample
      }
      if (energy < 1e-12) continue
      const similarity = dot / Math.sqrt(energy * anchorEnergy) - 0.015 * Math.abs(candidate - center) / radius
      if (similarity > score) {
        best = candidate
        score = similarity
      }
    }
  }
  search(center, center, 1)
  search(lo, hi, stride)
  if (stride > 1) search(Math.max(lo, best - stride + 1), Math.min(hi, best + stride - 1), 1)
  return best
}

/** WSOLA with approximately 40 ms frames and half-frame crossfades. */
export function stretch(channels, sampleRate, ratio) {
  const inputLength = channels[0].length
  const length = framesFor(inputLength, positive(ratio, 'ratio'))
  if (length === inputLength) return copy(channels)
  const frame = Math.min(Math.floor(Math.min(inputLength, length) / 2), Math.round(sampleRate * 0.02) * 2)
  if (frame < 4) return interpolate(channels, 1 / ratio, length)
  const hop = Math.floor(frame / 2)
  const overlap = frame - hop
  const radius = Math.max(1, Math.floor(frame / 4))
  const stride = Math.max(1, Math.round(sampleRate / 8000))
  const end = inputLength - frame
  let reference = mono(channels)
  // Opposite-polarity stereo can cancel in the mono alignment signal.
  if (channels.length > 1 && !reference.some(value => Math.abs(value) > 1e-7)) reference = channels[0]
  const output = channels.map(channel => {
    const result = new Float32Array(length)
    result.set(channel.subarray(0, Math.min(length, frame)))
    return result
  })
  let prev = 0
  const last = Math.max(0, Math.ceil((length - frame) / hop))
  for (let k = 1; k <= last; k++) {
    const dest = k * hop
    const center = Math.round(end * k / last)
    const at = alignFrame(reference, prev + hop, center, radius, overlap, end, stride)
    const count = Math.min(frame, length - dest)
    for (let c = 0; c < channels.length; c++) {
      const channel = channels[c], result = output[c]
      for (let i = 0; i < overlap; i++) {
        const mix = i / (overlap - 1)
        result[dest + i] = (1 - mix) * result[dest + i] + mix * channel[at + i]
      }
      result.set(channel.subarray(at + overlap, at + count), dest + overlap)
    }
    prev = at
  }
  return output
}

export function pitch(channels, sampleRate, semitones, mode = 'varispeed') {
  const ratio = positive(2 ** (finite(semitones, 'semitones') / 12), 'pitch ratio')
  if (mode === 'varispeed') return resample(channels, ratio)
  if (mode === 'preserve') {
    if (ratio === 1) return copy(channels)
    return interpolate(stretch(channels, sampleRate, ratio), ratio, channels[0].length)
  }
  throw new Error(`unknown pitch mode: ${mode}`)
}

function applyOp(channels, sampleRate, input) {
  const { op } = input ?? {}
  switch (op) {
    case 'trim': return trim(channels, sampleRate, input.start, input.end)
    case 'reverse': return reverse(channels)
    case 'gain': return gain(channels, input.db)
    case 'normalize': return normalize(channels, input.peakDb)
    case 'fade': return fade(channels, sampleRate, input.in, input.out)
    case 'pitch': return pitch(channels, sampleRate, input.semitones, input.mode)
    case 'stretch': return stretch(channels, sampleRate, input.ratio)
    case 'lowpass':
    case 'highpass':
    case 'bandpass': return biquad(channels, sampleRate, op, input.hz, input.q, input.slope)
    case 'lowend': return biquad(channels, sampleRate, 'lowpass', input.hz ?? 200, input.q, input.slope)
    case 'highend': return biquad(channels, sampleRate, 'highpass', input.hz ?? 2000, input.q, input.slope)
    case 'saturate': return saturate(channels, input.drive, input.mode, input.mix)
    case 'bitcrush': return bitcrush(channels, input.bits, input.downsample)
    case 'mono': return toMono(channels)
    case 'loop': return loop(channels, input.times)
    default: throw new Error(`unknown op: ${op}`)
  }
}

export function applyOps({ sampleRate, channels }, ops) {
  return { sampleRate, channels: ops.reduce((result, input) => applyOp(result, sampleRate, input), channels) }
}

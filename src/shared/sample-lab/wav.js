import { text } from '../riff.js'

const invalid = message => { throw new Error(`Invalid WAV: ${message}`) }
const typedArray = (value, type) => ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === `[object ${type}]`

function readFormat(view, offset, size) {
  if (size < 16) invalid('fmt chunk is too short')
  let format = view.getUint16(offset, true)
  const count = view.getUint16(offset + 2, true)
  const sampleRate = view.getUint32(offset + 4, true)
  const align = view.getUint16(offset + 12, true)
  const bits = view.getUint16(offset + 14, true)
  if (format === 0xFFFE) {
    if (size < 40) invalid('extensible fmt chunk is too short')
    const extension = view.getUint16(offset + 16, true)
    if (extension < 22 || extension + 18 > size) invalid('bad extensible fmt size')
    const validBits = view.getUint16(offset + 18, true)
    format = view.getUint32(offset + 24, true)
    if (view.getUint32(offset + 28, true) !== 0x00100000 ||
        view.getUint32(offset + 32, true) !== 0xAA000080 ||
        view.getUint32(offset + 36, true) !== 0x719B3800) {
      invalid('unsupported extensible subformat')
    }
    if (validBits > bits || (format === 3 && validBits !== 0 && validBits !== 32)) {
      invalid('bad extensible sample precision')
    }
  }
  if (format !== 1 && format !== 3) invalid(`unsupported format ${format}`)
  if (format === 3 ? bits !== 32 : ![8, 16, 24, 32].includes(bits)) {
    invalid(`unsupported ${bits}-bit ${format === 3 ? 'float' : 'PCM'} samples`)
  }
  if (!count || !sampleRate || align !== count * bits / 8) invalid('bad channel count, rate or block alignment')
  return { format, count, sampleRate, align, bits }
}

const pcmReaders = {
  8: (view, at) => (view.getUint8(at) - 128) / 128,
  16: (view, at) => view.getInt16(at, true) / 32768,
  24: (view, at) => (view.getUint16(at, true) + view.getInt8(at + 2) * 65536) / 8388608,
  32: (view, at) => view.getInt32(at, true) / 2147483648,
}

export function decodeWav(bytes) {
  if (!typedArray(bytes, 'Uint8Array')) invalid('expected a Uint8Array')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.byteLength < 12 || text(view, 0, 4) !== 'RIFF' || text(view, 8, 4) !== 'WAVE') {
    invalid('expected a little-endian RIFF/WAVE header')
  }
  const end = 8 + view.getUint32(4, true)
  if (end < 12 || end > view.byteLength) invalid('bad RIFF size')
  let fmt, data
  for (let at = 12; at < end;) {
    if (at + 8 > end) invalid('truncated chunk header')
    const id = text(view, at, 4)
    const size = view.getUint32(at + 4, true)
    const offset = at + 8
    at = offset + size + (size & 1)
    if (at > end) invalid(`truncated "${id}" chunk or padding`)
    if (id === 'fmt ' && !fmt) fmt = readFormat(view, offset, size)
    if (id === 'data' && !data) data = { offset, size }
  }
  if (!fmt || !data) invalid('missing fmt or data chunk')
  const { format, count, sampleRate, align, bits } = fmt
  if (data.size % align) invalid('data chunk ends in a partial frame')
  const frames = data.size / align
  const channels = Array.from({ length: count }, () => new Float32Array(frames))
  const read = format === 3 ? (source, at) => source.getFloat32(at, true) : pcmReaders[bits]
  let at = data.offset
  for (let i = 0; i < frames; i++) {
    for (const channel of channels) {
      const value = read(view, at)
      channel[i] = Number.isFinite(value) ? value : 0
      at += bits / 8
    }
  }
  return { sampleRate, channels }
}

export function encodeWav({ sampleRate, channels }, { bits = 16 } = {}) {
  if (bits !== 16 && bits !== 32) throw new Error('WAV output bits must be 16 or 32')
  const float = bits === 32
  const frames = channels[0]?.length
  const align = channels.length * bits / 8
  if (!channels.length || align > 65535 ||
      channels.some(channel => !typedArray(channel, 'Float32Array') || channel.length !== frames)) {
    throw new Error('WAV output requires equal-length Float32Array channels')
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate * align > 0xFFFFFFFF) {
    throw new Error('Invalid WAV output sample rate')
  }
  const headerSize = float ? 58 : 44
  const dataSize = frames * align
  if (headerSize + dataSize - 8 > 0xFFFFFFFF) throw new Error('WAV output exceeds the RIFF size limit')
  const bytes = new Uint8Array(headerSize + dataSize)
  const view = new DataView(bytes.buffer)
  const tag = (at, id) => {
    for (let i = 0; i < id.length; i++) bytes[at + i] = id.charCodeAt(i)
  }
  tag(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  tag(8, 'WAVE')
  tag(12, 'fmt ')
  view.setUint32(16, float ? 18 : 16, true)
  view.setUint16(20, float ? 3 : 1, true)
  view.setUint16(22, channels.length, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * align, true)
  view.setUint16(32, align, true)
  view.setUint16(34, bits, true)
  if (float) {
    view.setUint16(36, 0, true)
    tag(38, 'fact')
    view.setUint32(42, 4, true)
    view.setUint32(46, frames, true)
  }
  tag(headerSize - 8, 'data')
  view.setUint32(headerSize - 4, dataSize, true)
  let at = headerSize
  for (let i = 0; i < frames; i++) {
    for (const channel of channels) {
      const value = channel[i]
      if (float) view.setFloat32(at, value, true)
      else view.setInt16(at, Math.max(-32768, Math.min(32767, Math.round(value * 32768))), true)
      at += bits / 8
    }
  }
  return bytes
}

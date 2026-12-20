import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHandler, workspaceContext } from '../src/mcp/server.js'
import { sampleTools } from '../src/mcp/sample-tools.js'
import { decodeWav, encodeWav } from '../src/shared/sample-lab/wav.js'
import { biquad } from '../src/shared/sample-lab/dsp.js'

const SR = 24000
const tone = Float32Array.from({ length: SR / 2 }, (_, i) =>
  [60, 64, 67].reduce((value, note) => value + 0.2 * Math.sin(2 * Math.PI * 440 * 2 ** ((note - 69) / 12) * i / SR), 0))

let temp, workspace, handle

function writeWav(path, samples, bits = 16) {
  writeFileSync(join(workspace, path), encodeWav({ sampleRate: SR, channels: [samples] }, { bits }))
}

function readWav(path) {
  return decodeWav(readFileSync(join(workspace, path)))
}

async function callRaw(name, args = {}) {
  const response = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  return response.result
}

async function call(name, args) {
  const result = await callRaw(name, args)
  expect(result.isError, result.content[0].text).toBeUndefined()
  return result.structuredContent
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'synth-sample-tools-'))
  workspace = join(temp, 'workspace')
  mkdirSync(workspace)
  writeWav('chord.wav', tone)
  handle = createHandler(sampleTools, workspaceContext(workspace))
})

afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true })
})

describe('sample MCP tools', () => {
  it('advertises the sample tools with schemas and descriptions', async () => {
    const response = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const { tools } = response.result
    expect(tools.map(tool => tool.name)).toEqual([
      'sample_list', 'sample_analyze', 'sample_process', 'sample_slice', 'sample_flip',
      'sample_extract_drums', 'sample_key_match', 'sample_tempo_match',
    ])
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(50)
      expect(tool.inputSchema.type).toBe('object')
    }
  })

  it('lists nested WAVs and analyzes a chord', async () => {
    mkdirSync(join(workspace, 'nested'))
    writeWav('nested/silence.WAV', new Float32Array(40), 32)
    writeFileSync(join(workspace, 'notes.txt'), 'ignored')
    const { files } = await call('sample_list')
    expect(files).toEqual([
      { path: 'chord.wav', seconds: 0.5, sampleRate: SR, channels: 1 },
      { path: 'nested/silence.WAV', seconds: 40 / SR, sampleRate: SR, channels: 1 },
    ])
    const result = await call('sample_analyze', { path: 'chord.wav' })
    expect(result).toMatchObject({ seconds: 0.5, sampleRate: SR, channels: 1, key: { key: 'C major' } })
    expect(result.peaks).toHaveLength(64)
    expect(result.peakDb).toBeGreaterThan(result.rmsDb)
    const silence = await call('sample_analyze', { path: 'nested/silence.WAV' })
    expect(silence).toMatchObject({ peakDb: null, rmsDb: null, bpm: { bpm: null }, key: { key: null } })
  })

  it('processes an ordered chain, defaults to the last op name, and writes requested float WAV', async () => {
    const original = readWav('chord.wav').channels[0]
    const result = await call('sample_process', {
      path: 'chord.wav', bits: 32, ops: [{ op: 'trim', end: 0.2 }, { op: 'reverse' }, { op: 'gain', db: -6 }],
    })
    expect(result).toMatchObject({ path: 'chord_gain.wav', seconds: 0.2, sampleRate: SR, channels: 1 })
    const reversed = readWav(result.path).channels[0]
    expect(reversed[100]).toBeCloseTo(original[0.2 * SR - 101] * 10 ** (-6 / 20), 7)
    const out = readFileSync(join(workspace, result.path))
    expect(out.readUInt16LE(20)).toBe(3)
    expect(readWav('chord.wav').channels[0]).toEqual(original)
  })

  it('slices, then flips either these WAVs or regions of the source', async () => {
    const result = await call('sample_slice', { path: 'chord.wav', mode: 'equal', count: 4 })
    expect(result.slices.map(slice => slice.path)).toEqual([
      'chord_slices/chord_01.wav', 'chord_slices/chord_02.wav',
      'chord_slices/chord_03.wav', 'chord_slices/chord_04.wav',
    ])
    expect(result.slices[0].start).toBe(0)
    expect(result.slices.at(-1).end).toBe(tone.length)
    expect(readWav(result.slices[0].path).channels[0]).toHaveLength(result.slices[0].end)

    const order = ['r3', null, 0]
    const stitched = await call('sample_flip', {
      slices: result.slices.map(slice => slice.path), order, bpm: 120, stepBeats: 0.25, out: 'joined.wav',
    })
    const fromSource = await call('sample_flip', {
      slicesOf: 'chord.wav', mode: 'equal', count: 4, order, bpm: 120, stepBeats: 0.25,
    })
    expect(fromSource.path).toBe('chord_flip.wav')
    const joined = readWav(stitched.path).channels[0]
    expect(joined).toEqual(readWav(fromSource.path).channels[0])
    expect(joined).toHaveLength(3 * SR / 8)
    expect(joined.subarray(SR / 8, SR / 4).every(value => value === 0)).toBe(true)
  })

  it('extracts the strongest classified hits, and saves each hit with all:true', async () => {
    let seed = 17
    const noise = () => {
      seed = (seed * 16807) % 2147483647
      return 2 * seed / 2147483647 - 1
    }
    const kick = Float32Array.from({ length: 4000 }, (_, i) => 0.8 * Math.sin(2 * Math.PI * 60 * i / SR) * Math.exp(-i / 800))
    const snare = Float32Array.from({ length: 3600 }, (_, i) =>
      (0.55 * Math.sin(2 * Math.PI * 200 * i / SR) + 0.5 * noise()) * Math.exp(-i / 500))
    const [hat] = biquad([Float32Array.from({ length: 2400 }, () => noise())], SR, 'highpass', 8000, undefined, 24)
    const drumLoop = new Float32Array(SR * 2)
    drumLoop.set(kick.map(value => value / 2))
    drumLoop.set(snare, SR / 2)
    drumLoop.set(kick, SR)
    drumLoop.set(hat.map((value, i) => value * Math.exp(-i / 350)), SR * 1.75)
    writeWav('beat.wav', drumLoop)

    const extracted = await call('sample_extract_drums', { path: 'beat.wav', bpm: 120, all: true })
    expect(extracted.pattern).toEqual({
      kick: 'x.......x.......', snare: '....x...........', hat: '..............x.',
    })
    expect(extracted.samples).toEqual({
      kick: 'beat_drums/kick.wav', snare: 'beat_drums/snare.wav', hat: 'beat_drums/hat.wav',
    })
    expect(extracted.hits.map(hit => hit.path)).toEqual([
      'beat_drums/kick_01.wav', 'beat_drums/snare_01.wav', 'beat_drums/kick_02.wav', 'beat_drums/hat_01.wav',
    ])
    const strongest = readWav(extracted.samples.kick).channels[0]
    expect(strongest).toEqual(readWav('beat_drums/kick_02.wav').channels[0])
    expect(strongest).not.toEqual(readWav('beat_drums/kick_01.wav').channels[0])
  })

  it('matches key without changing duration and stretches audio to a target tempo', async () => {
    const key = await call('sample_key_match', { path: 'chord.wav', targetKey: 'D major', bits: 32 })
    expect(key).toMatchObject({
      path: 'chord_key_match.wav', fromKey: 'C major', targetKey: 'D major', semitones: 2, seconds: 0.5,
    })
    const analyzed = await call('sample_analyze', { path: key.path })
    expect(analyzed.key.key).toBe('D major')
    const tempo = await call('sample_tempo_match', { path: 'chord.wav', bpm: 120, targetBpm: 80 })
    expect(tempo).toMatchObject({ path: 'chord_tempo_match.wav', bpm: 120, targetBpm: 80, seconds: 0.75 })
  })

  it('refuses outputs outside the workspace, including through a directory link', async ({ skip }) => {
    const outside = join(temp, 'outside')
    mkdirSync(outside)
    try { symlinkSync(outside, join(workspace, 'linked'), 'junction') }
    catch (error) {
      if (error.code === 'EPERM') return skip()
      throw error
    }
    for (const out of ['../outside/escape.wav', 'linked/nested/escape.wav']) {
      const result = await callRaw('sample_process', { path: 'chord.wav', out, ops: [{ op: 'reverse' }] })
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/inside the workspace/) }] })
    }
    expect(existsSync(join(outside, 'escape.wav'))).toBe(false)
    expect(existsSync(join(outside, 'nested'))).toBe(false)
  })

  it('writes sample output under a workspace folder whose name starts with two dots', async () => {
    const out = '..takes/chord.wav'
    const result = await call('sample_process', { path: 'chord.wav', out, ops: [{ op: 'reverse' }] })
    expect(result.path).toBe(out)
    expect(readWav(out).channels[0]).toEqual(readWav('chord.wav').channels[0].slice().reverse())
  })

  it('refuses input overwrites through paths and hard links, including flip sources', async () => {
    const input = join(workspace, 'chord.wav')
    const original = readFileSync(input)
    linkSync(input, join(workspace, 'alias.wav'))
    for (const out of ['sub/../chord.wav', input, 'alias.wav']) {
      const result = await callRaw('sample_process', { path: 'chord.wav', out, ops: [{ op: 'reverse' }] })
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/overwrite the input/) }] })
    }
    writeWav('another.wav', Float32Array.of(0.5))
    const flipResult = await callRaw('sample_flip', { slices: ['another.wav', 'chord.wav'], order: [0, 1], out: 'chord.wav' })
    expect(flipResult).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/overwrite the input/) }] })
    expect(readFileSync(input)).toEqual(original)
  })
})

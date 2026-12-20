import { readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { layoutArrangement, resolveTrack, rowNote, stepsToNotes } from '../shared/agent/patterns.js'
import { CALL_TIMEOUT, createWebPeer } from './web-peer.js'

const NOT_RUNNING = 'Synth is not running (start the desktop app; the bridge is Electron-only)'

async function readBridgeConfig() {
  if (process.env.SYNTH_BRIDGE_FILE) return readFile(process.env.SYNTH_BRIDGE_FILE, 'utf8')
  const home = homedir()
  const appData = process.platform === 'win32'
    ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || join(home, '.config')
  const candidates = await Promise.all(['synth-daw', 'Synth DAW'].map(async name => {
    const path = join(appData, name, 'agent-bridge.json')
    try { return { path, mtime: (await stat(path)).mtimeMs } }
    catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }))
  const [newest] = candidates.filter(Boolean).sort((a, b) => b.mtime - a.mtime)
  if (!newest) throw new Error(NOT_RUNNING)
  return readFile(newest.path, 'utf8')
}

async function electronLive(readConfig = readBridgeConfig) {
  let config
  try { config = await readConfig() }
  catch (error) {
    if (error?.code === 'ENOENT' || error?.message === NOT_RUNNING) return null
    throw error
  }
  if (typeof config === 'string' || Buffer.isBuffer(config)) config = JSON.parse(String(config))
  const { port, token, pid } = config ?? {}
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token ||
      !Number.isInteger(pid) || pid < 1 || pid > 0x7FFFFFFF) {
    throw new Error('Invalid Synth bridge configuration')
  }
  try { process.kill(pid, 0) }
  catch (error) {
    if (error?.code === 'ESRCH') return null
    if (error?.code !== 'EPERM') throw error
  }
  return { port, token }
}

export function bridgeClient({ readConfig = readBridgeConfig, fetch = globalThis.fetch } = {}) {
  return async (method, params = {}) => {
    const config = await electronLive(readConfig)
    if (!config) throw new Error(NOT_RUNNING)
    const { port, token } = config
    let response
    try {
      response = await fetch(`http://127.0.0.1:${port}/call`, {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params })
      })
    } catch (error) {
      if (error?.code === 'ECONNREFUSED' || error?.cause?.code === 'ECONNREFUSED') throw new Error(NOT_RUNNING)
      throw error
    }
    if (response.status === 504) throw new Error(CALL_TIMEOUT)
    const body = await response.json()
    if (!response.ok || !body.ok) throw new Error(body.error || `Synth bridge returned HTTP ${response.status}`)
    return body.result
  }
}

export function routedClient({ electron = bridgeClient(), peer } = {}) {
  return async (method, params) => {
    try { return await electron(method, params) }
    catch (error) {
      if (error?.message !== NOT_RUNNING) throw error
      if (peer?.isConnected()) return peer.call(method, params)
      throw new Error('Synth is not reachable: start the desktop app, or open Synth in Chrome/Firefox and run project_connect')
    }
  }
}

let defaultPeer
const lazyPeer = {
  isConnected: () => defaultPeer?.isConnected(),
  call: (method, params) => defaultPeer.call(method, params),
  connect: () => (defaultPeer ??= createWebPeer()).connect()
}

const string = { type: 'string' }
const object = (properties, required = []) => ({ type: 'object', properties, required })
const array = items => ({ type: 'array', items })
const bars = { type: 'integer', minimum: 1 }
const trackRef = { type: 'string', description: 'Track ID or exact track name' }
const padNote = { anyOf: [{ type: 'integer', minimum: 0, maximum: 127 }, string] }
const sampleName = path => basename(path, extname(path))

async function readWav(ctx, path, name) {
  const file = ctx.resolveIn(path)
  return { name: name ?? sampleName(file), wavBase64: (await readFile(file)).toString('base64') }
}

async function writeWav(ctx, out, base64) {
  const file = ctx.resolveOut(out)
  await writeFile(file, Buffer.from(base64, 'base64'))
  return ctx.rel(file)
}

function safeTrackName(name) {
  const safe = String(name ?? '').normalize('NFKD').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 96)
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) return `track-${safe}`
  return safe || 'track'
}

export function createProjectTools(call, { peer = lazyPeer } = {}) {
  call ??= routedClient({ peer })
  const tool = (name, description, inputSchema, run) => ({ name, description, inputSchema, run })
  return [
    tool('project_connect', 'Connect to Synth Desktop or get a pairing code for a Synth browser tab.',
      { ...object({}), additionalProperties: false }, async () => {
        if (await electronLive()) return { transport: 'electron' }
        const { code, port } = await peer.connect()
        return {
          transport: 'web', code, port,
          instructions: 'In Synth open ⋯ > Connect agent… and paste this code. Chrome asks once to allow local network access.'
        }
      }),
    tool('project_state', 'Read the open Synth project, including tempo, tracks, patterns, and kits.', object({}),
      () => call('state')),
    tool('project_apply_plan', 'Validate and apply a DAW-assistant plan as one undo step.',
      object({ plan: object({ summary: string, actions: array({ type: 'object' }) }, ['summary', 'actions']) }, ['plan']),
      ({ plan }) => call('applyPlan', { plan })),
    tool('project_set_bpm', 'Set the open project tempo.',
      object({ bpm: { type: 'number', minimum: 40, maximum: 240 } }, ['bpm']),
      ({ bpm }) => call('setBpm', { bpm })),
    tool('track_add', 'Add an audio or MIDI track with an optional palette, kit, pack, or rack instrument.',
      object({
        type: { enum: ['audio', 'midi'], default: 'midi' }, name: string,
        instrument: object({
          type: { enum: ['palette', 'kit', 'pack', 'rack'] },
          paletteKey: string, kitId: string, packId: string, packVersion: string, patchId: string, rackId: string
        }, ['type'])
      }),
      args => call('addTrack', args)),
    tool('pattern_write', 'Write a loop pattern from step rows or raw MIDI notes. Short step rows repeat to fill the pattern.',
      {
        ...object({
          track: trackRef, name: string, bars, resolution: { enum: ['1/8', '1/16', '1/32'], default: '1/16' },
          replace: { type: 'boolean', default: true }, steps: { type: 'object', additionalProperties: string },
          notes: array(object({
            pitch: { type: 'integer', minimum: 0, maximum: 127 }, startBeat: { type: 'number', minimum: 0 },
            duration: { type: 'number', exclusiveMinimum: 0 }, velocity: { type: 'number', minimum: 0, maximum: 1 }
          }, ['pitch', 'startBeat', 'duration']))
        }, ['track']),
        oneOf: [{ required: ['steps'] }, { required: ['notes'] }]
      },
      async ({ track, name, bars = 1, resolution, steps, notes, replace = true }) => {
        if ((steps === undefined) === (notes === undefined)) throw new Error('Provide either steps or MIDI notes')
        if (steps !== undefined) {
          const state = await call('state')
          const target = resolveTrack(state.tracks, track)
          if (target.type !== 'midi') throw new Error(`Track "${target.name}" must be a MIDI track`)
          track = target.id
          notes = stepsToNotes(steps, { resolution, bars, beatsPerBar: state.timeSignature?.[0], kit: target.instrument?.type === 'kit' })
        }
        return call('writePattern', { track, name, bars, notes, replace })
      }),
    tool('arrange', 'Place sections of patterns on the timeline. By default, replace overlapping non-loop MIDI clips. With clear: true, wipe all non-loop MIDI clips on the involved tracks.',
      object({
        sections: array(object({ bars, patterns: { type: 'object', additionalProperties: string } }, ['bars', 'patterns'])),
        clear: { type: 'boolean', default: false }
      }, ['sections']),
      async ({ sections, clear = false }) => {
        const state = await call('state')
        const placements = layoutArrangement(sections, { beatsPerBar: state.timeSignature?.[0] })
        for (const placement of placements) placement.trackId = resolveTrack(state.tracks, placement.trackId).id
        return call('arrange', { placements, clear })
      }),
    tool('sample_to_track', 'Import a WAV to an audio track at a 1-based bar. Omit track to create one.',
      object({ path: string, track: trackRef, bar: { ...bars, default: 1 }, name: string }, ['path']),
      async ({ path, track, bar = 1, name }, ctx) => call('importAudio', { track, bar, ...await readWav(ctx, path, name) })),
    tool('sample_to_pads', 'Load WAVs onto kit pads by MIDI note or drum alias.',
      object({
        track: trackRef, kitId: string,
        pads: { anyOf: [
          { type: 'object', additionalProperties: string },
          array(object({ note: padNote, path: string, name: string }, ['note', 'path']))
        ] }
      }, ['pads']),
      async ({ track, kitId, pads }, ctx) => {
        if (!pads || typeof pads !== 'object') throw new Error('pads must map notes to WAV paths')
        const inputs = Array.isArray(pads) ? pads : Object.entries(pads).map(([note, path]) => ({ note, path }))
        const samples = []
        for (const { note, path, name } of inputs) {
          samples.push({ note: rowNote(note, { kit: true }), ...await readWav(ctx, path, name) })
        }
        return call('loadPads', { track, kitId, pads: samples })
      }),
    tool('render_stems', 'Bounce each selected track alone to WAV files in stems/. FM-1 tracks are skipped.',
      object({ trackIds: array(trackRef), bars }),
      async ({ trackIds, bars }, ctx) => {
        const rendered = await call('renderStems', { trackIds, bars })
        const stems = []
        const skipped = []
        const used = new Set()
        for (const { trackId, name, wavBase64, reason } of rendered) {
          if (reason) {
            skipped.push({ trackId, name, reason })
            continue
          }
          const base = safeTrackName(name)
          let safe = base
          for (let suffix = 2; used.has(safe.toLowerCase()); suffix++) safe = `${base}-${suffix}`
          used.add(safe.toLowerCase())
          stems.push({ trackId, name, path: await writeWav(ctx, `stems/${safe}.wav`, wavBase64) })
        }
        return { stems, skipped }
      }),
    tool('render_mix', 'Bounce the arrangement to a workspace WAV.',
      object({ bars, out: string }),
      async ({ bars, out }, ctx) => {
        const { wavBase64 } = await call('renderMix', { bars })
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
        return { path: await writeWav(ctx, out ?? `mix/${timestamp}.wav`, wavBase64) }
      })
  ]
}

export const projectTools = createProjectTools()

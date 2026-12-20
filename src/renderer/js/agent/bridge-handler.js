import {
  AddClip, AddTrack, RemoveClip, SeedKit, SetActivePattern, SetBpm, SetKitSlot,
  SetMidiClipNotes, SetTrackInstrument, TrimClip
} from '../store/ProjectStore.js'
import { activePattern, arrangementCopy, listPatterns } from '../sequencer/patterns.js'
import { DEFAULT_KIT_ID, kitFor, sampleSlot } from '../pads/kit.js'
import { validateAudioFile } from '../utils/audio-file-validator.js'
import { barLength, resolveTrack, rowNote } from '../../../shared/agent/patterns.js'
import { buildDigest } from '../../../shared/daw-assistant/digest.js'

const beatsPerBar = state => state.timeSignature?.[0] ?? 4
const isPattern = clip => clip.type === 'midi' && clip.loop === true

function audioBytes(base64) {
  if (typeof base64 !== 'string' || !base64) throw new Error('WAV data is required')
  let binary
  try { binary = atob(base64) } catch { throw new Error('Invalid base64 WAV data') }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

function wavBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  const chunks = []
  // A multiple of three keeps padding at the end of the final chunk.
  const size = 24 * 1024
  for (let i = 0; i < bytes.length; i += size) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + size))))
  }
  return chunks.join('')
}

function trackOf(state, ref, type) {
  const track = resolveTrack(state.tracks, ref)
  if (type && track.type !== type) throw new Error(`Track "${track.name}" must be a ${type} track`)
  return track
}

function projectState(state, packs) {
  const digest = buildDigest(state, { packs })
  digest.tracks.forEach((item, index) => {
    const track = state.tracks[index]
    item.id = track.id
    item.name = track.name
    if (track.instrument?.type === 'kit') item.instrument.kitId = track.instrument.kitId ?? DEFAULT_KIT_ID
    if (track.instrument?.type === 'pack') item.instrument.packVersion = track.instrument.packVersion
    item.clips.forEach((clip, i) => {
      const { id, name, type, loop } = track.clips[i]
      Object.assign(clip, { id, name, type, loop: loop === true })
    })
    item.patterns = listPatterns(track).map(({ id, name, duration, notes }) => ({ id, name, duration, noteCount: notes?.length ?? 0 }))
    item.activePatternId = activePattern(track)?.id ?? null
  })
  digest.kits = { [DEFAULT_KIT_ID]: kitFor(DEFAULT_KIT_ID, state.kits), ...state.kits }
  return digest
}

function instrumentFor(instrument, state, palettes, packFor, packs) {
  const { type, paletteKey, kitId = DEFAULT_KIT_ID, rackId, packId, patchId } = instrument
  if (type === 'palette' && Object.hasOwn(palettes, paletteKey)) return { type, paletteKey }
  if (type === 'kit' && (kitId === DEFAULT_KIT_ID || Object.hasOwn(state.kits ?? {}, kitId))) return { type, kitId }
  if (type === 'rack' && Object.hasOwn(state.racks ?? {}, rackId)) return { type, rackId }
  if (type === 'pack') {
    const packVersion = instrument.packVersion ?? packs().find(pack => pack.id === packId)?.version
    const pack = packFor?.(packId, packVersion)
    if (pack?.byId?.has(patchId)) return { type, packId, packVersion, patchId, programFollow: 'pinned' }
  }
  throw new Error(`Unknown or unavailable ${type || 'track'} instrument`)
}

export function createBridgeHandler({
  store, applyPlan, bounce, saveRecording, loadBuffer, getProjectDir, userSamples,
  makeId, palettes = {}, packFor, sampleStoreFor, packs = () => [], decodeAudio, audioStore
}) {
  const batch = (commands, what) => store.dispatchBatch(commands, `Agent: ${what}`)
  const addTrack = (type, name) => {
    const trackId = makeId('track')
    return { trackId, command: AddTrack(type, name, { trackId, channelId: makeId('channel') }) }
  }
  const render = async (state, tracks, bars) => {
    let durationBeats
    if (bars !== undefined) durationBeats = barLength(bars, beatsPerBar(state))
    else {
      const last = state.tracks.reduce((end, track) => track.clips.reduce(
        (right, clip) => isPattern(clip) ? right : Math.max(right, clip.startBeat + clip.duration), end
      ), 0)
      durationBeats = last || beatsPerBar(state)
    }
    const { bpm, sampleRate, kits } = state
    const rackIds = new Set(tracks.filter(track => track.type === 'midi' && track.instrument?.type === 'rack')
      .map(track => track.instrument.rackId))
    const racks = Object.fromEntries(Object.entries(state.racks ?? {}).filter(([id]) => rackIds.has(id)))
    return wavBase64(await bounce({ bpm, tracks, durationBeats, sampleRate, racks, kits, palettes, packFor, sampleStoreFor, audioStore }))
  }

  const methods = {
    state: () => projectState(store.getState(), packs()),
    applyPlan({ plan }) {
      // Reuse the assistant's live validation and command binding with the agent's undo label.
      const result = applyPlan(plan, {
        getState: () => store.getState(),
        dispatchBatch: (commands, label) => batch(commands, label.replace(/^Assistant: /, ''))
      })
      if (!result.ok) throw new Error(result.errors.join('\n'))
      return result
    },
    setBpm({ bpm }) {
      if (!Number.isFinite(bpm) || bpm < 40 || bpm > 240) throw new Error('bpm must be between 40 and 240')
      batch([SetBpm(bpm)], 'set BPM')
      return { bpm }
    },
    addTrack({ type = 'midi', name = 'Track', instrument }) {
      if (type !== 'midi' && type !== 'audio') throw new Error('Track type must be midi or audio')
      if (typeof name !== 'string' || !name.trim()) throw new Error('Track name is required')
      if (type === 'audio' && instrument != null) throw new Error('An audio track cannot have an instrument')
      const { trackId, command } = addTrack(type, name)
      const commands = [command]
      if (instrument != null) commands.push(SetTrackInstrument(trackId, instrumentFor(instrument, store.getState(), palettes, packFor, packs)))
      batch(commands, 'add track')
      return { trackId, name, type }
    },
    writePattern({ track: ref, name, bars = 1, notes, replace = true }) {
      const state = store.getState()
      const track = trackOf(state, ref, 'midi')
      const duration = barLength(bars, beatsPerBar(state))
      if (!Array.isArray(notes)) throw new Error('notes must be an array')
      if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw new Error('Pattern name is required')
      const pattern = name === undefined ? activePattern(track) : listPatterns(track).find(clip => clip.name === name)
      name ??= pattern?.name ?? 'Pattern 1'
      const written = notes.flatMap(note => {
        const { pitch, startBeat, duration: length, velocity = 0.8 } = note ?? {}
        if (!Number.isInteger(pitch) || pitch < 0 || pitch > 127 ||
            !Number.isFinite(startBeat) ||
            !Number.isFinite(length) || length <= 0 || !Number.isFinite(velocity) || velocity < 0 || velocity > 1) {
          throw new Error('Invalid MIDI note. Check pitch, startBeat, duration, and velocity.')
        }
        if (startBeat < 0 || startBeat >= duration) return []
        return [{ id: makeId('note'), pitch, startBeat, duration: Math.min(length, duration - startBeat), velocity }]
      })
      const id = pattern?.id ?? makeId('clip')
      let kept = replace ? [] : (pattern?.notes ?? [])
      if (pattern && duration < pattern.duration) {
        kept = kept.filter(note => note.startBeat >= 0 && note.startBeat < duration).map(note => ({
          ...note, duration: Math.min(note.duration, duration - note.startBeat)
        }))
      }
      const commands = pattern ? [
        SetMidiClipNotes(track.id, id, [...kept, ...written])
      ] : [AddClip(track.id, { id, type: 'midi', loop: true, name, startBeat: 0, duration, notes: written })]
      if (pattern && pattern.duration !== duration) commands.push(TrimClip(track.id, id, pattern.offset ?? 0, duration))
      commands.push(SetActivePattern(track.id, id))
      batch(commands, 'write pattern')
      return { trackId: track.id, clipId: id, name, bars, noteCount: written.length }
    },
    arrange({ placements, clear = false }) {
      if (!Array.isArray(placements)) throw new Error('placements must be an array')
      const state = store.getState()
      const commands = []
      const targetTracks = new Map()
      const clips = []
      for (const { trackId, patternName, startBeat, bars } of placements) {
        const track = trackOf(state, trackId, 'midi')
        const pattern = listPatterns(track).find(clip => clip.name === patternName)
        if (!pattern) throw new Error(`Unknown pattern "${patternName}" on track "${track.name}"`)
        if (!Number.isFinite(pattern.duration) || pattern.duration <= 0) throw new Error(`Pattern "${patternName}" has no duration`)
        if (!Number.isFinite(startBeat) || startBeat < 0) throw new Error('Invalid arrangement startBeat')
        const duration = barLength(bars, beatsPerBar(state))
        if (!targetTracks.has(track.id)) targetTracks.set(track.id, { track, ranges: [] })
        targetTracks.get(track.id).ranges.push({ start: startBeat, end: startBeat + duration })
        for (let offset = 0; offset < duration; offset += pattern.duration) {
          const clip = arrangementCopy(null, pattern, beatsPerBar(state), makeId('clip'))
          clip.startBeat = startBeat + offset
          clip.duration = Math.min(pattern.duration, duration - offset)
          clip.notes = clip.notes.filter(note => note.startBeat < clip.duration).map(note => ({
            ...note, duration: Math.min(note.duration, clip.duration - note.startBeat)
          }))
          clips.push({ trackId: track.id, clipId: clip.id })
          commands.push(AddClip(track.id, clip))
        }
      }
      const removals = [...targetTracks.values()].flatMap(({ track, ranges }) => track.clips
        .filter(clip => clip.type === 'midi' && !clip.loop && (clear || ranges.some(({ start, end }) =>
          clip.startBeat < end && start < clip.startBeat + clip.duration
        ))).map(clip => RemoveClip(track.id, clip.id)))
      batch([...removals, ...commands], 'arrange patterns')
      return { clips }
    },
    async importAudio({ track: ref, bar = 1, name = 'agent-sample', wavBase64: base64 }) {
      const dir = getProjectDir()
      if (!dir) throw new Error('Open or save a project first')
      const state = store.getState()
      const target = ref == null ? null : trackOf(state, ref, 'audio')
      const startBeat = barLength(bar, beatsPerBar(state)) - beatsPerBar(state)
      if (typeof name !== 'string') throw new Error('Sample name must be a string')
      name = name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'agent-sample'
      const filename = `${makeId('recording')}.wav`
      const file = `recordings/${filename}`
      const bytes = audioBytes(base64)
      const header = new Uint8Array(bytes, 0, Math.min(12, bytes.byteLength))
      const validation = validateAudioFile(filename, bytes.byteLength, header)
      if (!validation.ok) throw new Error(validation.error)
      const buffer = await decodeAudio(bytes.slice(0))
      if (!Number.isFinite(buffer?.duration) || buffer.duration <= 0) throw new Error('Could not decode the WAV')
      if (getProjectDir() !== dir) throw new Error('The project folder changed during import')
      await saveRecording(dir, bytes, filename)
      if (getProjectDir() !== dir) throw new Error('The project folder changed during import')
      await loadBuffer(file)
      if (getProjectDir() !== dir) throw new Error('The project folder changed during import')
      const current = store.getState()
      const created = target ? null : addTrack('audio', name)
      const trackId = target ? trackOf(current, target.id, 'audio').id : created.trackId
      const id = makeId('clip')
      const duration = buffer.duration * current.bpm / 60
      const clip = { id, type: 'audio', file, name, startBeat, duration, offset: 0, fadeIn: 0, fadeOut: 0 }
      batch([...(created ? [created.command] : []), AddClip(trackId, clip)], 'import audio')
      return { trackId, clipId: id, file, startBeat, duration }
    },
    async loadPads({ kitId, track: ref, pads }) {
      const state = store.getState()
      const track = ref == null ? null : trackOf(state, ref, 'midi')
      if (track && track.instrument?.type !== 'kit') throw new Error(`Track "${track.name}" must use a kit`)
      kitId = (track ? track.instrument.kitId : kitId) ?? DEFAULT_KIT_ID
      const dir = getProjectDir()
      if (kitId !== DEFAULT_KIT_ID && !Object.hasOwn(state.kits ?? {}, kitId)) throw new Error(`Unknown kit "${kitId}"`)
      if (!Array.isArray(pads) || !pads.length) throw new Error('pads must be a non-empty array')
      const samples = []
      for (const pad of pads) {
        const note = rowNote(pad.note, { kit: true })
        const name = pad.name ?? 'Sample'
        const bytes = audioBytes(pad.wavBase64)
        const buffer = await decodeAudio(bytes.slice(0))
        if (!Number.isFinite(buffer?.duration) || buffer.duration <= 0) throw new Error(`Could not decode WAV for pad ${note}`)
        samples.push({ note, name, bytes, duration: buffer.duration })
      }
      const slots = []
      for (const { note, name, bytes, duration } of samples) {
        const { id: sampleId } = await userSamples.put({ name, type: 'audio/wav', bytes })
        slots.push({ note, ...sampleSlot({ sampleId, name, start: 0, end: duration }) })
      }
      const current = store.getState()
      if (getProjectDir() !== dir || (track && !current.tracks.some(item =>
        item.id === track.id && item.instrument?.type === 'kit' && (item.instrument.kitId ?? DEFAULT_KIT_ID) === kitId
      ))) throw new Error('The project or track kit changed while loading pads')
      const commands = []
      if (!Object.hasOwn(current.kits ?? {}, kitId)) {
        if (kitId !== DEFAULT_KIT_ID) throw new Error(`Unknown kit "${kitId}"`)
        commands.push(SeedKit(kitId, kitFor(kitId)))
      }
      for (const { note, ...slot } of slots) commands.push(SetKitSlot(kitId, note, slot))
      batch(commands, 'load pads')
      return { kitId, pads: slots }
    },
    async renderStems({ trackIds, bars }) {
      const state = store.getState()
      if (trackIds !== undefined && !Array.isArray(trackIds)) throw new Error('trackIds must be an array')
      const tracks = trackIds === undefined ? state.tracks : [...new Set(trackIds.map(ref => trackOf(state, ref)))]
      if (bars !== undefined) barLength(bars, beatsPerBar(state))
      const stems = []
      for (const track of tracks) {
        const { id: trackId, name } = track
        stems.push(track.type === 'midi' && track.instrument?.type === 'fm1'
          ? { trackId, name, reason: 'FM-1 tracks cannot be bounced yet' }
          : { trackId, name, wavBase64: await render(state, [track], bars) })
      }
      return stems
    },
    async renderMix({ bars }) {
      const state = store.getState()
      return { wavBase64: await render(state, state.tracks, bars) }
    }
  }

  return async (method, params = {}) => {
    if (!Object.hasOwn(methods, method)) throw new Error(`Unknown project method "${method}"`)
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('Project parameters must be an object')
    return methods[method](params)
  }
}

// ProjectStore.js — Central state store for the DAW
// Implements a command pattern for undo/redo.

import { KITS } from '../pads/kit.js'
import Palettes, { paletteDefaults, paletteParamKeys, clampPaletteParam } from '../palettes.js'

// ---------------------------------------------------------------------------
// ID generation (no crypto dependency)
// ---------------------------------------------------------------------------
let _idCounter = 0
function genId(prefix = 'id') { return `${prefix}-${++_idCounter}-${Date.now()}` }

// ---------------------------------------------------------------------------
// Default state schema
// ---------------------------------------------------------------------------
export const CURRENT_VERSION = 9

export const DEFAULT_PADS = { loopBars: 2, groove: 0.5, snapGrid: 0.25, snapStrength: 1, metronome: true, countInBars: 1, full: false, ladder: null, repeatRate: '1/16', muted: [] }
const LADDER_PARAMS = ['velocity', 'tune', 'decay', 'filter']
const REPEAT_RATE_KEYS = ['1/4', '1/8', '1/8T', '1/16', '1/16T', '1/32', '1/32T']

export const DEFAULT_STATE = {
  version: CURRENT_VERSION,
  bpm: 120,
  timeSignature: [4, 4],
  sampleRate: 44100,
  tracks: [],       // Track[]
  mixer: {
    channels: [],   // MixerChannel[]
    master: { volume: 0.85 }
  },
  buses: [
    { id: 'reverb', name: 'Reverb', returnLevel: 0.8,  params: { decay: 1.5 } },
    { id: 'delay',  name: 'Delay',  returnLevel: 0.6,  params: { time: 0.375, feedback: 0.4 } },
  ],
  racks: {},        // rackId → Rack
  presets: [],      // { id, name, paletteKey, params }[] — project-level, not a user library
  kits: { 'default-909': JSON.parse(JSON.stringify(KITS['default-909'])) },  // kitId → Kit; editable per project
  pads: { ...DEFAULT_PADS },
}

// ---------------------------------------------------------------------------
// Migration — projects saved before a schema bump
// ---------------------------------------------------------------------------
export function migrate(projectJson) {
  const next = JSON.parse(JSON.stringify(projectJson))
  if ((next.version ?? 1) < 2) {
    if (!next.racks) next.racks = {}
    next.version = 2
  }
  if ((next.version ?? 1) < 3) {
    if (!next.patterns) next.patterns = {}
    next.version = 3
  }
  if ((next.version ?? 1) < 4) {
    // VC lost its MIX jack when its channels started cascading: D carries the
    // mix now. A saved patch still holds cables from `vc.mix`, and the engine
    // drops a cable to a port that no longer exists without a word — the patch
    // would just quietly stop passing signal. Move them to D.
    for (const rack of Object.values(next.racks || {})) {
      const vcIds = new Set((rack.modules || []).filter(m => m.type === 'vc').map(m => m.id))
      for (const cable of rack.cables || []) {
        if (vcIds.has(cable.from?.moduleId) && cable.from.port === 'mix') cable.from.port = 'outd'
      }
    }
    next.version = 4
  }
  if ((next.version ?? 1) < 5) {
    for (const track of next.tracks || []) {
      if (track.instrument?.type === 'pack' && !track.instrument.programFollow) {
        track.instrument.programFollow = 'midi'
      }
    }
    next.version = 5
  }
  for (const track of next.tracks || []) {
    if (track.type === 'midi' && !track.instrument) {
      track.instrument = { type: 'palette', paletteKey: track.paletteKey || 'classic' }
    }
  }
  // Optional array, safe default — no schema bump needed for this alone.
  if (!next.presets) next.presets = []
  if ((next.version ?? 1) < 6) {
    for (const track of next.tracks || []) {
      const instrument = track.instrument
      if (instrument?.type !== 'palette') continue
      if (!Palettes[instrument.paletteKey] && instrument.paletteKey !== 'tr909') instrument.paletteKey = 'classic'
      if (instrument.paletteKey === 'tr909') continue
      const declared = paletteParamKeys(instrument.paletteKey)
      const defaults = paletteDefaults(instrument.paletteKey)
      const existing = instrument.params || {}
      const filtered = {}
      for (const k of declared) {
        filtered[k] = existing[k] !== undefined ? existing[k] : defaults[k]
      }
      instrument.params = filtered
    }
    next.version = 6
  }
  if ((next.version ?? 1) < 7) {
    next.kits = { 'default-909': JSON.parse(JSON.stringify(KITS['default-909'])), ...(next.kits || {}) }
    next.pads = { ...DEFAULT_PADS, ...(next.pads || {}) }
    next.version = 7
  }
  if ((next.version ?? 1) < 8) {
    // The 909 Rhythm Composer view is gone: its patterns become MIDI clips on a
    // kit track. Lossy by design — flam and shuffle are dropped, accent folds
    // into velocity. Empty patterns (any project that only opened the view) are
    // skipped so no spurious track appears.
    for (const preset of next.presets) if (preset.paletteKey === 'tr909') preset.paletteKey = 'drum'
    for (const track of next.tracks || []) {
      if (track.paletteKey === 'tr909' || (track.instrument?.type === 'palette' && track.instrument.paletteKey === 'tr909')) {
        track.instrument = { type: 'kit', kitId: 'default-909' }
        if (track.paletteKey === 'tr909') track.paletteKey = 'drum'
      }
    }
    for (const [key, pattern] of Object.entries(next.patterns || {})) {
      const notes = patternNotes(pattern)
      if (!notes.length) continue
      const track = migratedKitTrack(next)
      const loop = !track.clips.some(c => c.type === 'midi' && c.loop)
      const startBeat = loop ? 0 : Math.max(0, ...track.clips.map(c => (c.startBeat ?? 0) + (c.duration ?? 0)))
      const beatsPerBar = next.beatsPerBar || next.timeSignature?.[0] || 4
      const id = `clip-909-${key}`
      const clip = {
        id, type: 'midi', name: pattern.name || '909', startBeat, ...(loop ? { loop: true } : {}),
        duration: Math.ceil(patternBeats(pattern) / beatsPerBar) * beatsPerBar,
        notes: notes.map((note, i) => ({ ...note, id: `${id}-n${i}` }))
      }
      if (loop) track.clips.unshift(clip)
      else track.clips.push(clip)
    }
    delete next.patterns
    next.version = 8
  }
  if ((next.version ?? 1) < 9) {
    // DAW plugins: ensure every track carries an effects array and normalize
    // any plugin instrument/effect shapes.
    for (const track of next.tracks || []) {
      if (!Array.isArray(track.effects)) track.effects = []
      if (track.instrument?.type === 'plugin' && !track.instrument.params) {
        track.instrument.params = {}
      }
    }
    next.version = 9
  }
  return next
}

// default-909 kit notes for the old 909 lane ids (pads/kit.js MAIN).
const VOICE_NOTE = { bd: 36, rs: 37, sd: 38, cp: 39, lt: 41, ch: 42, mt: 45, oh: 46, ht: 48, cr: 49, rd: 51 }
const barStepBeats = bar => (bar?.scale === '1/32' ? 0.125 : 0.25)
const barBeats = bar => (bar?.lastStep ?? 16) * barStepBeats(bar)
const patternChain = pattern => (pattern.chain?.length ? pattern.chain : [0]).map(i => pattern.bars?.[i]).filter(Boolean)
const patternBeats = pattern => patternChain(pattern).reduce((sum, bar) => sum + barBeats(bar), 0)

/** Notes (no ids) for a v7 909 pattern, its chain expanded in order. Pure. */
function patternNotes(pattern) {
  const notes = []
  let offset = 0
  for (const bar of patternChain(pattern)) {
    const stepBeats = barStepBeats(bar)
    const lastStep = bar.lastStep ?? 16
    for (const [voice, steps] of Object.entries(bar.lanes || {})) {
      const pitch = VOICE_NOTE[voice]
      if (pitch === undefined) continue
      ;(steps || []).forEach((step, i) => {
        if (!step?.on || i >= lastStep) return
        notes.push({ pitch, startBeat: offset + i * stepBeats, duration: stepBeats, velocity: step.accent ? 1 : 0.7 })
      })
    }
    offset += barBeats(bar)
  }
  return notes.sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch)
}

/** First default-909 kit track, else a new one (deterministic ids: migrate is pure). */
function migratedKitTrack(next) {
  if (!next.tracks) next.tracks = []
  const found = next.tracks.find(t => t.instrument?.type === 'kit' && t.instrument.kitId === 'default-909')
  if (found) { found.clips ??= []; return found }
  const track = {
    id: 'track-909-migrated', name: '909', type: 'midi', mixerChannelId: 'channel-909-migrated',
    clips: [], effects: [], instrument: { type: 'kit', kitId: 'default-909' }
  }
  next.tracks.push(track)
  if (!next.mixer) next.mixer = { channels: [], master: { volume: 0.85 } }
  if (!next.mixer.channels) next.mixer.channels = []
  next.mixer.channels.push({ id: track.mixerChannelId, trackId: track.id, volume: 1, pan: 0, mute: false, solo: false, sends: {} })
  return track
}

// ---------------------------------------------------------------------------
// Command factories
// Commands are pure: receive state, return new state (no mutation).
// ---------------------------------------------------------------------------

// `ids` lets a caller (the assistant) pre-mint both ids so a plan can name the
// track before it exists; omitted, they are minted here exactly as before.
export function AddTrack(type = 'audio', name = 'Track', ids = {}) {
  return {
    label: `Add track "${name}"`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const trackId = ids.trackId || genId('track')
      const channelId = ids.channelId || genId('channel')
      next.tracks.push({
        id: trackId,
        name,
        type,
        mixerChannelId: channelId,
        clips: [],
        effects: []
      })
      if (type === 'midi') next.tracks.at(-1).instrument = { type: 'palette', paletteKey: 'classic', params: paletteDefaults('classic') }
      next.mixer.channels.push({
        id: channelId,
        trackId,
        volume: 1.0,
        pan: 0.0,
        mute: false,
        solo: false,
        sends: {},  // busId → level (0..1)
      })
      return next
    },
    undo(state) {
      // undo is handled by ProjectStore restoring prev state
      return state
    }
  }
}

export function SetActivePattern(trackId, clipId) {
  return {
    label: 'Select pattern',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (track?.clips?.some(c => c.id === clipId && c.type === 'midi' && c.loop === true)) track.activePatternId = clipId
      return next
    },
    undo(state) { return state }
  }
}

export function SetTrackMidiChannel(trackId, channel) {
  return {
    label: `Set track MIDI channel`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      if (typeof channel === 'number' && channel >= 0 && channel <= 15) track.midiChannel = channel
      else delete track.midiChannel
      return next
    },
    undo(state) {
      return state
    }
  }
}

/** Bind a MIDI track to one input device (device-group deviceKey); null/'' = any. No schema bump: optional field. */
export function SetTrackMidiDevice(trackId, deviceKey) {
  return {
    label: `Set track MIDI device`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      if (typeof deviceKey === 'string' && deviceKey) track.midiDevice = deviceKey
      else delete track.midiDevice
      return next
    },
    undo(state) {
      return state
    }
  }
}

export function SetTrackInstrument(trackId, instrument) {
  return {
    label: `Set track instrument`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track || !instrument) return next
      if (instrument.type === 'rack' && !(next.racks || {})[instrument.rackId]) return state
      track.instrument = { ...instrument }
      if (track.instrument.type === 'palette') {
        track.instrument.params = { ...(instrument.params || paletteDefaults(instrument.paletteKey)) }
      }
      return next
    },
    undo(state) {
      return state
    }
  }
}

const fm1Matches = (track, firmwareHash) => track?.instrument?.type === 'fm1' && track.instrument.firmwareHash === firmwareHash

const flashIdIn = (state, trackId) => state.tracks.find(t => t.id === trackId)?.instrument?.flashAssetId

/**
 * Point FM-1 tracks at the flash assets a save just wrote: [{ trackId, assetId, firmwareHash, from? }]
 * (assetId undefined clears; `from`, when present, applies only where the track's id is still
 * `from` — a save's rollback uses it). Not an edit, a fact about files on disk: `noUndo` makes
 * dispatch carry it into the history too (walker), so an undo never points a track back at an
 * older save. No undo entry, no label.
 */
export function SetTrackFlashAssets(assignments) {
  const hits = (state, list) => list.filter(a =>
    fm1Matches(state.tracks.find(t => t.id === a.trackId), a.firmwareHash) && (!('from' in a) || flashIdIn(state, a.trackId) === a.from))
  const apply = (state, list) => {
    if (!list.length) return state
    const next = JSON.parse(JSON.stringify(state))
    for (const a of list) {
      const instrument = next.tracks.find(t => t.id === a.trackId).instrument
      if (a.assetId == null) delete instrument.flashAssetId
      else instrument.flashAssetId = a.assetId
    }
    return next
  }
  return {
    noUndo: true,
    execute: state => apply(state, hits(state, assignments)),
    // History snapshots, fed in order walking away from the present (one walk back, one forward).
    // A track is carried along only while its id equals the present one: the first entry where
    // it differs changed it on purpose (Start from firmware defaults, its undo) and keeps its own.
    walker(present) {
      let live = hits(present, assignments).map(a => ({ ...a, from: flashIdIn(present, a.trackId) }))
      return state => { live = hits(state, live); return apply(state, live) }
    }
  }
}

/** "Start from firmware defaults": the track forgets its saved device state (undoable; the file stays on disk). */
export function ClearTrackFlashAsset(trackId) {
  return {
    label: 'Start FM-1 from firmware defaults',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (track?.instrument?.type === 'fm1') delete track.instrument.flashAssetId
      return next
    },
    undo(state) {
      return state
    }
  }
}

export function SetInstrumentParam(trackId, key, value) {
  return {
    label: `Set ${key}`,
    execute(state) {
      const track = state.tracks.find(t => t.id === trackId)
      const instrument = track?.instrument
      if (!instrument) return state
      if (instrument.type === 'palette') {
        const validated = clampPaletteParam(instrument.paletteKey, key, value)
        if (validated === undefined) return state
        const next = JSON.parse(JSON.stringify(state))
        const nextTrack = next.tracks.find(t => t.id === trackId)
        if (!nextTrack.instrument.params) nextTrack.instrument.params = paletteDefaults(nextTrack.instrument.paletteKey)
        nextTrack.instrument.params[key] = validated
        return next
      }
      if (instrument.type === 'plugin') {
        const num = Number(value)
        if (!Number.isFinite(num)) return state
        const next = JSON.parse(JSON.stringify(state))
        const nextTrack = next.tracks.find(t => t.id === trackId)
        if (!nextTrack.instrument.params) nextTrack.instrument.params = {}
        nextTrack.instrument.params[key] = num
        return next
      }
      return state
    },
    undo(state) {
      return state
    }
  }
}

export function SetPluginState(trackId, stateBase64, params = null) {
  return {
    label: 'Update plugin state',
    execute(state) {
      const track = state.tracks.find(t => t.id === trackId)
      if (!track?.instrument || track.instrument.type !== 'plugin') return state
      const next = JSON.parse(JSON.stringify(state))
      const nextTrack = next.tracks.find(t => t.id === trackId)
      nextTrack.instrument.state = stateBase64 ?? null
      if (params && typeof params === 'object') {
        nextTrack.instrument.params = { ...(nextTrack.instrument.params || {}), ...params }
      }
      return next
    },
    undo(state) {
      return state
    }
  }
}

/** Copy the armed track's current patch into project data. `id` is
 *  caller-supplied like AddTrack's ids (so an assistant plan can pre-mint it);
 *  omitted, one is minted here. Rejects (returns the original state) when the
 *  track is missing or its instrument is not a palette. */
export function SavePreset(trackId, name, id = null) {
  return {
    label: `Save preset "${name}"`,
    execute(state) {
      const track = state.tracks.find(t => t.id === trackId)
      const instrument = track?.instrument
      if (!instrument || instrument.type !== 'palette') return state
      const next = JSON.parse(JSON.stringify(state))
      if (!next.presets) next.presets = []
      next.presets.push({
        id: id || genId('preset'),
        name,
        paletteKey: instrument.paletteKey,
        params: JSON.parse(JSON.stringify(instrument.params || paletteDefaults(instrument.paletteKey)))
      })
      return next
    },
    undo(state) {
      return state
    }
  }
}

/** Write a saved patch onto a track's instrument. Params are re-run through
 *  the palette's own schema (clampPaletteParam) so a preset saved before the
 *  palette changed cannot write a key it no longer declares. */
export function ApplyPreset(trackId, presetId) {
  return {
    label: `Apply preset`,
    execute(state) {
      const preset = (state.presets || []).find(p => p.id === presetId)
      const track = state.tracks.find(t => t.id === trackId)
      if (!preset || !track) return state
      const next = JSON.parse(JSON.stringify(state))
      const nextTrack = next.tracks.find(t => t.id === trackId)
      const declared = paletteParamKeys(preset.paletteKey)
      const params = {}
      for (const key of declared) {
        const validated = clampPaletteParam(preset.paletteKey, key, preset.params?.[key])
        params[key] = validated !== undefined ? validated : paletteDefaults(preset.paletteKey)[key]
      }
      // Bend range and mod destination are the player's setup for this track,
      // not part of the patch — a preset recall must not silently reset them,
      // the same way instrument-settings.js keeps them across an instrument swap.
      const { bendRange, modDest } = track.instrument || {}
      nextTrack.instrument = {
        type: 'palette', paletteKey: preset.paletteKey, params,
        ...(bendRange === undefined ? {} : { bendRange }),
        ...(modDest === undefined ? {} : { modDest })
      }
      return next
    },
    undo(state) {
      return state
    }
  }
}

export function RemovePreset(presetId) {
  return {
    label: `Remove preset`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      next.presets = (next.presets || []).filter(p => p.id !== presetId)
      return next
    },
    undo(state) {
      return state
    }
  }
}

/** Apply a resolved MIDI Program Change to one routed MIDI track. */
export function SetTrackInstrumentProgram(trackId, selection) {
  return {
    label: 'MIDI program change',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track || track.type !== 'midi' || !selection?.packId || !selection?.packVersion) return next
      if (track.instrument?.programFollow === 'pinned') return next
      const patchId = selection.patchId || track.instrument?.patchId
      if (!patchId) return next
      // Per-track expression settings belong to the track, not the patch — a
      // program change must not silently reset the player's bend range.
      const { bendRange, modDest } = track.instrument || {}
      track.instrument = {
        type: 'pack',
        packId: selection.packId,
        packVersion: selection.packVersion,
        patchId,
        programFollow: 'midi',
        ...(bendRange === undefined ? {} : { bendRange }),
        ...(modDest === undefined ? {} : { modDest }),
        received: {
          bankMsb: selection.bankMsb,
          bankLsb: selection.bankLsb,
          program: selection.program
        },
        ...(selection.unresolved ? { unresolved: true } : {})
      }
      return next
    },
    undo(state) { return state }
  }
}

export function RemoveTrack(trackId) {
  return {
    label: `Remove track`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      next.tracks = next.tracks.filter(t => t.id !== trackId)
      next.mixer.channels = next.mixer.channels.filter(
        ch => ch.id !== track.mixerChannelId
      )
      return next
    },
    undo(state) {
      return state
    }
  }
}

export function SetBpm(bpm) {
  const clamped = Math.max(40, Math.min(240, bpm))
  return {
    label: `Set BPM to ${clamped}`,
    execute(state) { return { ...state, bpm: clamped } },
    undo(state)    { return state }
  }
}

export function AddClip(trackId, clip) {
  return {
    label: `Add clip to track`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      track.clips.push(clip)
      return next
    },
    undo(state) {
      return state
    }
  }
}

export function MoveClip(trackId, clipId, newStartBeat) {
  return {
    label: `Move clip`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      const clip = track.clips.find(c => c.id === clipId)
      if (!clip) return next
      clip.startBeat = newStartBeat
      return next
    },
    undo(state) {
      return state
    }
  }
}

export function TrimClip(trackId, clipId, offset, duration) {
  return {
    label: `Trim clip`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      const clip = track.clips.find(c => c.id === clipId)
      if (!clip) return next
      clip.offset = offset
      clip.duration = duration
      return next
    },
    undo(state) {
      return state
    }
  }
}

export function DuplicateClip(trackId, clipId) {
  return {
    label: `Duplicate clip`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      const clip = track.clips.find(c => c.id === clipId)
      if (!clip) return next
      const copy = JSON.parse(JSON.stringify(clip))
      copy.id = `clip-${++_idCounter}-${Date.now()}`
      copy.startBeat = clip.startBeat + clip.duration
      track.clips.push(copy)
      return next
    },
    undo(state) { return state }
  }
}

export function RemoveClip(trackId, clipId) {
  return {
    label: 'Remove clip',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      track.clips = track.clips.filter(c => c.id !== clipId)
      if (track.activePatternId === clipId) delete track.activePatternId
      return next
    },
    undo(state) { return state }
  }
}

export function TileClip(trackId, clipId, endBeat = 64) {
  return {
    label: 'Tile clip across track',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      const clip = track.clips.find(c => c.id === clipId)
      if (!clip || clip.duration <= 0) return next
      let pos = clip.startBeat + clip.duration
      while (pos + clip.duration <= endBeat) {
        const copy = JSON.parse(JSON.stringify(clip))
        copy.id = `clip-${++_idCounter}-${Date.now()}`
        copy.startBeat = pos
        track.clips.push(copy)
        pos += clip.duration
      }
      return next
    },
    undo(state) { return state }
  }
}

export function SetMixerParam(channelId, param, value) {
  return {
    label: `Set mixer ${param}`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const channel = next.mixer.channels.find(ch => ch.id === channelId)
      if (!channel) return next
      channel[param] = value
      return next
    },
    undo(state) {
      return state
    }
  }
}

// ---------------------------------------------------------------------------
// FX bus command factories
// ---------------------------------------------------------------------------

export function SetSendLevel(channelId, busId, level) {
  return {
    label: `Set send level for bus "${busId}"`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const channel = next.mixer.channels.find(ch => ch.id === channelId)
      if (!channel) return next
      if (!channel.sends) channel.sends = {}
      channel.sends[busId] = Math.max(0, Math.min(1, level))
      return next
    },
    undo(state) {
      return state
    }
  }
}

export function SetBusReturn(busId, level) {
  return {
    label: `Set return level for bus "${busId}"`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const bus = next.buses ? next.buses.find(b => b.id === busId) : null
      if (!bus) return next
      bus.returnLevel = Math.max(0, Math.min(1, level))
      return next
    },
    undo(state) {
      return state
    }
  }
}

// ---------------------------------------------------------------------------
// Effect command factories
// ---------------------------------------------------------------------------

export function AddEffect(trackId, type, params = {}, effectId = null) {
  return {
    label: `Add ${type} effect`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      if (!track.effects) track.effects = []
      track.effects.push({ id: effectId || genId('effect'), type, params: { ...params } }) // rack params carry { rack }
      return next
    },
    undo(state) {
      return state
    }
  }
}

export function RemoveEffect(trackId, effectId) {
  return {
    label: `Remove effect`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track || !track.effects) return next
      track.effects = track.effects.filter(e => e.id !== effectId)
      return next
    },
    undo(state) {
      return state
    }
  }
}

// ---------------------------------------------------------------------------
// MIDI note command factories
// ---------------------------------------------------------------------------

export function AddMidiNote(trackId, clipId, note) {
  return {
    label: 'Add MIDI note',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      const clip = track.clips.find(c => c.id === clipId)
      if (!clip) return next
      if (!clip.notes) clip.notes = []
      clip.notes.push(note)
      return next
    },
    undo(state) { return state }
  }
}

export function RemoveMidiNote(trackId, clipId, noteId) {
  return {
    label: 'Remove MIDI note',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      const clip = track.clips.find(c => c.id === clipId)
      if (!clip || !clip.notes) return next
      clip.notes = clip.notes.filter(n => n.id !== noteId)
      return next
    },
    undo(state) { return state }
  }
}

export function MoveMidiNote(trackId, clipId, noteId, startBeat, pitch) {
  return {
    label: 'Move MIDI note',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      const clip = track.clips.find(c => c.id === clipId)
      if (!clip || !clip.notes) return next
      const note = clip.notes.find(n => n.id === noteId)
      if (!note) return next
      note.startBeat = startBeat
      note.pitch = pitch
      return next
    },
    undo(state) { return state }
  }
}

export function ResizeMidiNote(trackId, clipId, noteId, duration) {
  return {
    label: 'Resize MIDI note',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      const clip = track.clips.find(c => c.id === clipId)
      if (!clip || !clip.notes) return next
      const note = clip.notes.find(n => n.id === noteId)
      if (!note) return next
      note.duration = Math.max(0.0625, duration)
      return next
    },
    undo(state) { return state }
  }
}

export function SetMidiNoteVelocity(trackId, clipId, noteId, velocity) {
  return {
    label: 'Set MIDI note velocity',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      const clip = track.clips.find(c => c.id === clipId)
      if (!clip || !clip.notes) return next
      const note = clip.notes.find(n => n.id === noteId)
      if (!note) return next
      note.velocity = Math.max(0.01, Math.min(1, velocity))
      return next
    },
    undo(state) { return state }
  }
}

export function SetMidiClipNotes(trackId, clipId, notes) {
  return {
    label: 'Set MIDI clip notes',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track) return next
      const clip = track.clips.find(c => c.id === clipId)
      if (!clip) return next
      clip.notes = notes
      return next
    },
    undo(state) { return state }
  }
}

export function SetEffectParam(trackId, effectId, param, value) {
  return {
    label: `Set effect param ${param}`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      if (!track || !track.effects) return next
      const effect = track.effects.find(e => e.id === effectId)
      if (!effect) return next
      if (effect.type === 'plugin') {
        if (!effect.params) effect.params = { values: {} }
        if (param === 'bypass') {
          effect.params.bypass = Boolean(value)
        } else {
          if (!effect.params.values) effect.params.values = {}
          effect.params.values[param] = value
        }
      } else {
        effect.params[param] = value
      }
      return next
    },
    undo(state) {
      return state
    }
  }
}

export function SetEffectPluginState(trackId, effectId, stateBase64, values = null) {
  return {
    label: 'Update effect plugin state',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const track = next.tracks.find(t => t.id === trackId)
      const effect = track?.effects?.find(e => e.id === effectId)
      if (!effect || effect.type !== 'plugin') return state
      effect.params.state = stateBase64 ?? null
      if (values && typeof values === 'object') {
        effect.params.values = { ...(effect.params.values || {}), ...values }
      }
      return next
    },
    undo(state) {
      return state
    }
  }
}

// ---------------------------------------------------------------------------
// Modular rack command factories
//
// Rack state is plain JSON (see specs/modular-rack.md §5.1):
//   { id, name, rails, railHp, cableColorMode, polyLimit, modules[], cables[] }
// `hp` on a module is its left offset in HP within its rail; width comes from
// the module registry, never from state.
// ---------------------------------------------------------------------------

export const DEFAULT_RACK = {
  rails: 2,
  railHp: 104,
  cableColorMode: 'kind',
  polyLimit: 8,
}

// Every rack command is "clone state, mutate one rack, return it".
function rackCommand(label, rackId, mutate) {
  return {
    label,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      if (!next.racks) next.racks = {}
      const rack = next.racks[rackId]
      if (!rack) return next
      mutate(rack, next)
      return next
    },
    undo(state) { return state }
  }
}

// Every kit command is "clone state, mutate one kit, return it".
function kitCommand(label, kitId, mutate) {
  return {
    label,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const kit = next.kits?.[kitId]
      if (!kit) return next
      mutate(kit, next)
      return next
    },
    undo(state) { return state }
  }
}

/** Copy a code kit into the project when the project has none under that id (no-op otherwise), so slot edits have something to land on. */
export function SeedKit(kitId, kit) {
  return {
    label: 'Seed kit',
    execute(state) {
      if (state.kits?.[kitId]) return state
      const next = JSON.parse(JSON.stringify(state))
      next.kits = { ...(next.kits || {}), [kitId]: JSON.parse(JSON.stringify(kit)) }
      return next
    },
    undo(state) { return state }
  }
}

/** Manage project kits; deletion also repairs every track that used the kit. */
export function ManageKit(action, kitId, value) {
  return {
    label: `${action} kit`,
    execute(state) {
      if (kitId === 'default-909') return state
      const next = JSON.parse(JSON.stringify(state))
      next.kits ||= {}
      if (action === 'create' && value && !next.kits[kitId]) next.kits[kitId] = JSON.parse(JSON.stringify({ ...value, id: kitId }))
      else if (action === 'rename' && next.kits[kitId] && String(value || '').trim()) next.kits[kitId].name = String(value).trim()
      else if (action === 'delete' && next.kits[kitId]) {
        delete next.kits[kitId]
        for (const track of next.tracks) if (track.instrument?.type === 'kit' && track.instrument.kitId === kitId) track.instrument.kitId = 'default-909'
      }
      return next
    },
    undo(state) { return state }
  }
}

/** Replace one slot of a kit ({ voice, params, group?, open? }); null removes it. */
export function SetKitSlot(kitId, note, slot) {
  return kitCommand(`Edit kit slot ${note}`, kitId, kit => {
    if (!kit.slots) kit.slots = {}
    if (slot == null) delete kit.slots[note]
    else kit.slots[note] = slot
  })
}

const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+v) ? +v : lo))

/** Shallow-merge pads view settings, clamping the ones with a range. */
export function SetPadsSettings(patch) {
  return {
    label: 'Pads settings',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      const p = { ...patch }
      if ('loopBars' in p) p.loopBars = clampNum(Math.round(p.loopBars), 1, 8)
      if ('groove' in p) p.groove = clampNum(p.groove, 0.5, 0.75)
      if ('snapStrength' in p) p.snapStrength = clampNum(p.snapStrength, 0, 1)
      if ('countInBars' in p) p.countInBars = clampNum(Math.round(p.countInBars), 0, 2)
      if ('full' in p) p.full = !!p.full
      if ('ladder' in p && !LADDER_PARAMS.includes(p.ladder)) p.ladder = null
      if ('repeatRate' in p && !REPEAT_RATE_KEYS.includes(p.repeatRate)) p.repeatRate = DEFAULT_PADS.repeatRate
      if ('muted' in p) p.muted = [...new Set((Array.isArray(p.muted) ? p.muted : []).map(Number).filter(Number.isInteger))].sort((a, b) => a - b)
      next.pads = { ...DEFAULT_PADS, ...(next.pads || {}), ...p }
      return next
    },
    undo(state) { return state }
  }
}

export function SetRackRails(rackId, rails) {
  return rackCommand(`Set rails to ${rails}`, rackId, rack => { rack.rails = Math.max(1, Math.min(8, rails | 0)) })
}

export function AddRack(name = 'Rack', rackId = null) {
  return {
    label: `Add rack "${name}"`,
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      if (!next.racks) next.racks = {}
      const id = rackId || genId('rack')
      next.racks[id] = { id, name, ...DEFAULT_RACK, modules: [], cables: [] }
      return next
    },
    undo(state) { return state }
  }
}

export function RemoveRack(rackId) {
  return {
    label: 'Remove rack',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      if (next.racks) delete next.racks[rackId]
      // A track pointing at a deleted rack is a silent track with a blank
      // instrument select and no way back — put it on a palette instead.
      for (const track of next.tracks || []) {
        if (track.instrument?.type === 'rack' && track.instrument.rackId === rackId) {
          const paletteKey = track.paletteKey || 'classic'
          track.instrument = { type: 'palette', paletteKey, params: paletteDefaults(paletteKey) }
        }
      }
      return next
    },
    undo(state) { return state }
  }
}

export function RenameRack(rackId, name) {
  return rackCommand(`Rename rack to "${name}"`, rackId, rack => { rack.name = name })
}

export function AddModule(rackId, type, { rail = 0, hp = 0, params = {}, id = null } = {}) {
  return rackCommand(`Add ${type} module`, rackId, rack => {
    rack.modules.push({
      id: id || genId('mod'),
      type,
      rail,
      hp,
      params: { ...params },
      atten: {},
      bypassed: false,
      name: null
    })
  })
}

export function RemoveModule(rackId, moduleId) {
  return rackCommand('Remove module', rackId, rack => {
    rack.modules = rack.modules.filter(m => m.id !== moduleId)
    rack.cables = rack.cables.filter(
      c => c.from.moduleId !== moduleId && c.to.moduleId !== moduleId
    )
  })
}

export function MoveModule(rackId, moduleId, rail, hp) {
  return rackCommand('Move module', rackId, rack => {
    const mod = rack.modules.find(m => m.id === moduleId)
    if (!mod) return
    mod.rail = rail
    mod.hp = hp
  })
}

export function SetModuleParam(rackId, moduleId, key, value) {
  return rackCommand(`Set ${key}`, rackId, rack => {
    const mod = rack.modules.find(m => m.id === moduleId)
    if (!mod) return
    mod.params[key] = value
  })
}

export function SetAttenuverter(rackId, moduleId, portId, value) {
  return rackCommand(`Set ${portId} attenuverter`, rackId, rack => {
    const mod = rack.modules.find(m => m.id === moduleId)
    if (!mod) return
    if (!mod.atten) mod.atten = {}
    mod.atten[portId] = Math.max(-1, Math.min(1, value))
  })
}

export function SetModuleBypass(rackId, moduleId, bypassed) {
  return rackCommand(bypassed ? 'Bypass module' : 'Un-bypass module', rackId, rack => {
    const mod = rack.modules.find(m => m.id === moduleId)
    if (!mod) return
    mod.bypassed = !!bypassed
  })
}

// from/to are { moduleId, port }. Port direction is validated by the registry
// (rack/modules/index.js canConnect) before dispatch — the store only refuses
// endpoints it can see are wrong: missing modules, self-patch, duplicates.
export function Connect(rackId, from, to, color = null) {
  return rackCommand('Patch cable', rackId, rack => {
    const has = id => rack.modules.some(m => m.id === id)
    if (!has(from.moduleId) || !has(to.moduleId)) return
    if (from.moduleId === to.moduleId && from.port === to.port) return
    const dup = rack.cables.some(c =>
      c.from.moduleId === from.moduleId && c.from.port === from.port &&
      c.to.moduleId === to.moduleId && c.to.port === to.port
    )
    if (dup) return
    rack.cables.push({
      id: genId('cable'),
      from: { moduleId: from.moduleId, port: from.port },
      to: { moduleId: to.moduleId, port: to.port },
      color
    })
  })
}

export function Disconnect(rackId, cableId) {
  return rackCommand('Unpatch cable', rackId, rack => {
    rack.cables = rack.cables.filter(c => c.id !== cableId)
  })
}

export function SetCableColor(rackId, cableId, color) {
  return rackCommand('Set cable colour', rackId, rack => {
    const cable = rack.cables.find(c => c.id === cableId)
    if (cable) cable.color = color
  })
}

// Replace a rack wholesale — preset load, patch import, undo-able as one step.
export function LoadRackPatch(rackId, rackData) {
  return {
    label: 'Load rack patch',
    execute(state) {
      const next = JSON.parse(JSON.stringify(state))
      if (!next.racks) next.racks = {}
      next.racks[rackId] = {
        ...DEFAULT_RACK,
        ...JSON.parse(JSON.stringify(rackData)),
        id: rackId
      }
      const rack = next.racks[rackId]
      if (!Array.isArray(rack.modules)) rack.modules = []
      if (!Array.isArray(rack.cables)) rack.cables = []
      return next
    },
    undo(state) { return state }
  }
}

// ---------------------------------------------------------------------------
// ProjectStore
// ---------------------------------------------------------------------------
const MAX_HISTORY = 100

let _state = JSON.parse(JSON.stringify(DEFAULT_STATE))
let _undoStack = []
let _redoStack = []
const _listeners = new Set()

function notify() {
  _listeners.forEach(fn => fn(_state))
}

const ProjectStore = {
  getState() { return JSON.parse(JSON.stringify(_state)) },

  dispatch(command) {
    if (command.noUndo) {
      // history is carried along only by a command that says how (walker); stacks are newest-last
      const back = command.walker?.(_state), forward = command.walker?.(_state)
      _state = command.execute(_state)
      if (back) {
        _undoStack = _undoStack.reverse().map(entry => ({ ...entry, prev: back(entry.prev) })).reverse()
        _redoStack = _redoStack.reverse().map(entry => ({ ...entry, next: forward(entry.next) })).reverse()
      }
      notify()
      return
    }
    const next = command.execute(_state)
    _undoStack.push({ command, prev: _state })
    if (_undoStack.length > MAX_HISTORY) _undoStack.shift()
    _redoStack = []
    _state = next
    notify()
  },

  // One plan is one undo: run every command against a single snapshot and push
  // one history entry. A throw anywhere abandons the batch — a half-applied
  // batch is worse than none (specs/daw-assistant.md).
  dispatchBatch(commands, label = 'Batch') {
    if (!commands?.length) return
    let next = _state
    for (const command of commands) next = command.execute(next)
    _undoStack.push({ command: { label }, prev: _state })
    if (_undoStack.length > MAX_HISTORY) _undoStack.shift()
    _redoStack = []
    _state = next
    notify()
  },

  undo() {
    if (!_undoStack.length) return
    const { command, prev } = _undoStack.pop()
    _redoStack.push({ command, next: _state })
    _state = prev
    notify()
  },

  redo() {
    if (!_redoStack.length) return
    const { command, next } = _redoStack.pop()
    _undoStack.push({ command, prev: _state })
    _state = next
    notify()
  },

  canUndo() { return _undoStack.length > 0 },
  canRedo() { return _redoStack.length > 0 },
  getUndoStackSize() { return _undoStack.length },
  getUndoLabel() { return _undoStack.at(-1)?.command.label ?? null },
  getRedoLabel() { return _redoStack.at(-1)?.command.label ?? null },

  subscribe(listener) {
    _listeners.add(listener)
    return () => _listeners.delete(listener)
  },

  load(projectJson) {
    _state = migrate(projectJson)
    _undoStack = []
    _redoStack = []
    notify()
  },

  reset() {
    _state = JSON.parse(JSON.stringify(DEFAULT_STATE))
    _undoStack = []
    _redoStack = []
    notify()
  }
}

export default ProjectStore

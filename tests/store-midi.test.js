/**
 * Tests for MIDI note commands in ProjectStore.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import ProjectStore, { CURRENT_VERSION,
  AddTrack, AddClip,
  AddMidiNote, RemoveMidiNote, MoveMidiNote, ResizeMidiNote, SetMidiNoteVelocity,
  SetTrackMidiChannel, SetTrackMidiDevice, SetTrackInstrument, SetTrackInstrumentProgram, AddRack, RemoveRack
} from '../src/renderer/js/store/ProjectStore.js'
import { paletteDefaults } from '../src/renderer/js/palettes.js'

function makeNote(overrides = {}) {
  return { id: 'n1', pitch: 60, startBeat: 0, duration: 0.5, velocity: 0.8, ...overrides }
}

function addMidiTrackAndClip() {
  ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
  const s1 = ProjectStore.getState()
  const track = s1.tracks[s1.tracks.length - 1]
  ProjectStore.dispatch(AddClip(track.id, {
    id: 'c1', type: 'midi', startBeat: 0, duration: 4, notes: []
  }))
  return { trackId: track.id, clipId: 'c1' }
}

beforeEach(() => ProjectStore.reset())

describe('AddMidiNote', () => {
  it('adds a note to the clip', () => {
    const { trackId, clipId } = addMidiTrackAndClip()
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote()))
    const clip = ProjectStore.getState().tracks[0].clips[0]
    expect(clip.notes).toHaveLength(1)
    expect(clip.notes[0].pitch).toBe(60)
  })

  it('appends multiple notes', () => {
    const { trackId, clipId } = addMidiTrackAndClip()
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote({ id: 'n1', pitch: 60 })))
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote({ id: 'n2', pitch: 64 })))
    expect(ProjectStore.getState().tracks[0].clips[0].notes).toHaveLength(2)
  })

  it('no-ops for missing track', () => {
    ProjectStore.dispatch(AddMidiNote('no-track', 'c1', makeNote()))
    expect(ProjectStore.getState().tracks).toHaveLength(0)
  })
})

describe('RemoveMidiNote', () => {
  it('removes a note by id', () => {
    const { trackId, clipId } = addMidiTrackAndClip()
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote({ id: 'n1' })))
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote({ id: 'n2', pitch: 64 })))
    ProjectStore.dispatch(RemoveMidiNote(trackId, clipId, 'n1'))
    const notes = ProjectStore.getState().tracks[0].clips[0].notes
    expect(notes).toHaveLength(1)
    expect(notes[0].id).toBe('n2')
  })

  it('no-ops for missing note id', () => {
    const { trackId, clipId } = addMidiTrackAndClip()
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote()))
    ProjectStore.dispatch(RemoveMidiNote(trackId, clipId, 'ghost'))
    expect(ProjectStore.getState().tracks[0].clips[0].notes).toHaveLength(1)
  })
})

describe('MoveMidiNote', () => {
  it('updates startBeat and pitch', () => {
    const { trackId, clipId } = addMidiTrackAndClip()
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote({ id: 'n1', startBeat: 0, pitch: 60 })))
    ProjectStore.dispatch(MoveMidiNote(trackId, clipId, 'n1', 2, 64))
    const note = ProjectStore.getState().tracks[0].clips[0].notes[0]
    expect(note.startBeat).toBe(2)
    expect(note.pitch).toBe(64)
  })
})

describe('ResizeMidiNote', () => {
  it('updates duration', () => {
    const { trackId, clipId } = addMidiTrackAndClip()
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote({ id: 'n1', duration: 0.5 })))
    ProjectStore.dispatch(ResizeMidiNote(trackId, clipId, 'n1', 2))
    expect(ProjectStore.getState().tracks[0].clips[0].notes[0].duration).toBe(2)
  })

  it('clamps to minimum duration', () => {
    const { trackId, clipId } = addMidiTrackAndClip()
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote({ id: 'n1' })))
    ProjectStore.dispatch(ResizeMidiNote(trackId, clipId, 'n1', 0))
    expect(ProjectStore.getState().tracks[0].clips[0].notes[0].duration).toBe(0.0625)
  })
})

describe('SetMidiNoteVelocity', () => {
  it('updates velocity', () => {
    const { trackId, clipId } = addMidiTrackAndClip()
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote({ id: 'n1', velocity: 0.8 })))
    ProjectStore.dispatch(SetMidiNoteVelocity(trackId, clipId, 'n1', 0.5))
    expect(ProjectStore.getState().tracks[0].clips[0].notes[0].velocity).toBe(0.5)
  })

  it('clamps velocity to [0.01, 1]', () => {
    const { trackId, clipId } = addMidiTrackAndClip()
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote({ id: 'n1' })))
    ProjectStore.dispatch(SetMidiNoteVelocity(trackId, clipId, 'n1', 1.5))
    expect(ProjectStore.getState().tracks[0].clips[0].notes[0].velocity).toBe(1)
    ProjectStore.dispatch(SetMidiNoteVelocity(trackId, clipId, 'n1', -0.5))
    expect(ProjectStore.getState().tracks[0].clips[0].notes[0].velocity).toBe(0.01)
  })
})

describe('SetTrackMidiChannel', () => {
  it('sets the channel', () => {
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    const trackId = ProjectStore.getState().tracks[0].id
    ProjectStore.dispatch(SetTrackMidiChannel(trackId, 3))
    expect(ProjectStore.getState().tracks[0].midiChannel).toBe(3)
  })

  it('null removes the field', () => {
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    const trackId = ProjectStore.getState().tracks[0].id
    ProjectStore.dispatch(SetTrackMidiChannel(trackId, 3))
    ProjectStore.dispatch(SetTrackMidiChannel(trackId, null))
    expect(ProjectStore.getState().tracks[0].midiChannel).toBeUndefined()
    expect('midiChannel' in ProjectStore.getState().tracks[0]).toBe(false)
  })

  it('no-ops for an unknown track id', () => {
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    ProjectStore.dispatch(SetTrackMidiChannel('ghost', 3))
    expect(ProjectStore.getState().tracks[0].midiChannel).toBeUndefined()
  })
})

describe('SetTrackMidiDevice', () => {
  it('sets, clears, and no-ops for unknown tracks; no schema bump', () => {
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    const trackId = ProjectStore.getState().tracks[0].id
    ProjectStore.dispatch(SetTrackMidiDevice(trackId, 'smc-pad'))
    expect(ProjectStore.getState().tracks[0].midiDevice).toBe('smc-pad')
    ProjectStore.dispatch(SetTrackMidiDevice('ghost', 'x'))
    expect(ProjectStore.getState().tracks[0].midiDevice).toBe('smc-pad')
    ProjectStore.dispatch(SetTrackMidiDevice(trackId, null))
    expect('midiDevice' in ProjectStore.getState().tracks[0]).toBe(false)
    expect(ProjectStore.getState().version).toBe(CURRENT_VERSION)
  })
})

describe('SetTrackInstrument', () => {
  it('sets a palette instrument', () => {
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    const trackId = ProjectStore.getState().tracks[0].id
    ProjectStore.dispatch(SetTrackInstrument(trackId, { type: 'palette', paletteKey: 'fm' }))
    expect(ProjectStore.getState().tracks[0].instrument).toEqual({ type: 'palette', paletteKey: 'fm', params: paletteDefaults('fm') })
  })

  it('sets a rack instrument when the rack exists', () => {
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    const trackId = ProjectStore.getState().tracks[0].id
    ProjectStore.dispatch(AddRack('My Rack', 'rack1'))
    ProjectStore.dispatch(SetTrackInstrument(trackId, { type: 'rack', rackId: 'rack1' }))
    expect(ProjectStore.getState().tracks[0].instrument).toEqual({ type: 'rack', rackId: 'rack1' })
  })

  it('ignores a rackId that is not in state.racks', () => {
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    const trackId = ProjectStore.getState().tracks[0].id
    ProjectStore.dispatch(SetTrackInstrument(trackId, { type: 'rack', rackId: 'ghost' }))
    expect(ProjectStore.getState().tracks[0].instrument).toEqual({ type: 'palette', paletteKey: 'classic', params: paletteDefaults('classic') })
  })

  it('no-ops for an unknown track id', () => {
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    ProjectStore.dispatch(SetTrackInstrument('ghost', { type: 'palette', paletteKey: 'fm' }))
    expect(ProjectStore.getState().tracks[0].instrument).toEqual({ type: 'palette', paletteKey: 'classic', params: paletteDefaults('classic') })
  })
})

describe('SetTrackInstrumentProgram', () => {
  const selection = { packId: 'gm', packVersion: '1.0.0', patchId: 'piano', bankMsb: 0, bankLsb: 0, program: 0 }

  it('stores the resolved pack patch and received address', () => {
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    const trackId = ProjectStore.getState().tracks[0].id
    ProjectStore.dispatch(SetTrackInstrumentProgram(trackId, selection))
    expect(ProjectStore.getState().tracks[0].instrument).toEqual({
      type: 'pack', packId: 'gm', packVersion: '1.0.0', patchId: 'piano', programFollow: 'midi',
      received: { bankMsb: 0, bankLsb: 0, program: 0 }
    })
  })

  it('keeps a pinned instrument', () => {
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    const trackId = ProjectStore.getState().tracks[0].id
    ProjectStore.dispatch(SetTrackInstrument(trackId, { type: 'palette', paletteKey: 'fm', programFollow: 'pinned' }))
    ProjectStore.dispatch(SetTrackInstrumentProgram(trackId, selection))
    expect(ProjectStore.getState().tracks[0].instrument.paletteKey).toBe('fm')
  })
})

describe('undo/redo with MIDI commands', () => {
  it('can undo AddMidiNote', () => {
    const { trackId, clipId } = addMidiTrackAndClip()
    ProjectStore.dispatch(AddMidiNote(trackId, clipId, makeNote()))
    expect(ProjectStore.getState().tracks[0].clips[0].notes).toHaveLength(1)
    ProjectStore.undo()
    expect(ProjectStore.getState().tracks[0].clips[0].notes).toHaveLength(0)
  })
})

describe('RemoveRack with a track on it', () => {
  it('drops the track back to a palette so it is not left silent', () => {
    ProjectStore.dispatch(AddRack('Rack A', 'rack-a'))
    ProjectStore.dispatch(AddTrack('midi', 'MIDI'))
    const trackId = ProjectStore.getState().tracks.at(-1).id
    ProjectStore.dispatch(SetTrackInstrument(trackId, { type: 'rack', rackId: 'rack-a' }))
    expect(ProjectStore.getState().tracks.at(-1).instrument).toEqual({ type: 'rack', rackId: 'rack-a' })

    ProjectStore.dispatch(RemoveRack('rack-a'))
    expect(ProjectStore.getState().tracks.at(-1).instrument).toEqual({ type: 'palette', paletteKey: 'classic', params: paletteDefaults('classic') })
  })
})

describe('SetTrackInstrumentProgram keeps track-level expression', () => {
  it('preserves bendRange and modDest across a program change', () => {
    ProjectStore.reset()
    ProjectStore.dispatch(AddTrack('midi', 'Lead'))
    const trackId = ProjectStore.getState().tracks[0].id
    ProjectStore.dispatch(SetTrackInstrument(trackId, {
      type: 'pack', packId: 'gm', packVersion: '1.0', patchId: 'p1',
      programFollow: 'midi', bendRange: 12, modDest: 'off'
    }))
    ProjectStore.dispatch(SetTrackInstrumentProgram(trackId, {
      packId: 'gm', packVersion: '1.0', patchId: 'p2', bankMsb: 0, bankLsb: 0, program: 42
    }))
    const instrument = ProjectStore.getState().tracks[0].instrument
    expect(instrument.patchId).toBe('p2')
    expect(instrument.bendRange).toBe(12)
    expect(instrument.modDest).toBe('off')
  })
})

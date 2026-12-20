import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createBridgeHandler } from '../src/renderer/js/agent/bridge-handler.js'
import { applyPlan } from '../src/renderer/js/components/assistant-dialog.js'
import Palettes from '../src/renderer/js/palettes.js'
import { DEFAULT_KIT_ID } from '../src/renderer/js/pads/kit.js'
import store, { AddClip, AddTrack, ManageKit, SetMixerParam, SetTrackInstrument } from '../src/renderer/js/store/ProjectStore.js'
import { encodeWav } from '../src/shared/sample-lab/wav.js'

const wav = encodeWav({ sampleRate: 48000, channels: [Float32Array.of(0.5)] }).buffer
const base64 = Buffer.from(wav).toString('base64')
const note = { pitch: 60, startBeat: 0, duration: 1, velocity: 0.8 }
const findTrack = id => store.getState().tracks.find(track => track.id === id)

function setup(overrides = {}) {
  let id = 0
  const deps = {
    store, applyPlan, palettes: Palettes, makeId: kind => `${kind}-${++id}`,
    getProjectDir: () => '/project',
    saveRecording: vi.fn(), loadBuffer: vi.fn(async () => ({ duration: 1.5 })),
    decodeAudio: vi.fn(async () => ({ duration: 0.25 })),
    userSamples: { put: vi.fn(async () => ({ id: 'smp-agent' })) },
    bounce: vi.fn(async () => wav),
    ...overrides
  }
  return { ...deps, handle: createBridgeHandler(deps) }
}

beforeEach(() => store.reset())

describe('agent bridge handler', () => {
  it('creates tracks and patterns, then replaces the named loop with one undo step', async () => {
    const { handle } = setup()
    const track = await handle('addTrack', { name: 'Bass', instrument: { type: 'palette', paletteKey: 'fm' } })
    expect(findTrack(track.trackId).instrument.paletteKey).toBe('fm')
    expect(store.getUndoStackSize()).toBe(1)
    const first = await handle('writePattern', { track: 'Bass', name: 'Verse', bars: 1, notes: [note] })
    const second = await handle('writePattern', { track: track.trackId, name: 'Verse', bars: 2, notes: [{ ...note, pitch: 72 }] })
    expect(first.clipId).toBe(second.clipId)
    expect(findTrack(track.trackId)).toMatchObject({
      activePatternId: first.clipId,
      clips: [{ type: 'midi', loop: true, name: 'Verse', startBeat: 0, duration: 8, notes: [{ pitch: 72 }] }]
    })
    expect(store.getUndoStackSize()).toBe(3)
    store.undo()
    expect(findTrack(track.trackId).clips[0]).toMatchObject({ duration: 4, notes: [{ pitch: 60 }] })
    const state = await handle('state')
    expect(state.tracks[0].patterns).toEqual([{ id: first.clipId, name: 'Verse', duration: 4, noteCount: 1 }])
    expect(state.kits[DEFAULT_KIT_ID].slots[36].voice).toBe('bd')
  })

  it('drops out-of-range notes and clamps new and retained notes in a shortened pattern', async () => {
    const { handle } = setup()
    const { trackId } = await handle('addTrack', { name: 'Bass' })
    await handle('writePattern', { track: trackId, bars: 2, notes: [
      { ...note, startBeat: 3, duration: 3 }, { ...note, startBeat: 5 }
    ] })
    const { noteCount } = await handle('writePattern', { track: trackId, bars: 1, replace: false, notes: [
      { ...note, pitch: 72, startBeat: 3.5 }, { ...note, startBeat: -1 }, { ...note, startBeat: 4 }
    ] })
    expect(noteCount).toBe(1)
    expect(findTrack(trackId).clips[0]).toMatchObject({ duration: 4, notes: [
      { pitch: 60, startBeat: 3, duration: 1 }, { pitch: 72, startBeat: 3.5, duration: 0.5 }
    ] })
  })

  it('tiles a named pattern, cuts the last copy, and clears only the involved MIDI arrangement', async () => {
    const { handle } = setup()
    const { trackId } = await handle('addTrack', { name: 'Bass' })
    const pattern = await handle('writePattern', { track: trackId, name: 'Hook', bars: 2, notes: [
      { ...note, startBeat: 3, duration: 2 }, { ...note, startBeat: 7 }
    ] })
    store.dispatch(AddClip(trackId, { id: 'old', type: 'midi', startBeat: 0, duration: 1, notes: [] }))
    const before = store.getUndoStackSize()
    const result = await handle('arrange', { clear: true, placements: [{ trackId, patternName: 'Hook', startBeat: 4, bars: 3 }] })
    const clips = findTrack(trackId).clips
    expect(result.clips).toHaveLength(2)
    expect(clips[0]).toMatchObject({ id: pattern.clipId, loop: true })
    expect(clips[1]).toMatchObject({ loop: false, startBeat: 4, duration: 8, notes: [{ duration: 2 }, { startBeat: 7 }] })
    expect(clips[2]).toMatchObject({ loop: false, startBeat: 12, duration: 4, notes: [{ startBeat: 3, duration: 1 }] })
    expect(store.getUndoStackSize()).toBe(before + 1)
    store.undo()
    expect(findTrack(trackId).clips.map(clip => clip.id)).toEqual([pattern.clipId, 'old'])
    await expect(handle('arrange', { clear: true, placements: [{ trackId, patternName: 'Missing', startBeat: 0, bars: 1 }] }))
      .rejects.toThrow(/unknown pattern/i)
    expect(findTrack(trackId).clips.map(clip => clip.id)).toEqual([pattern.clipId, 'old'])
  })

  it('replaces overlapping arrangement clips and preserves touching clips on repeat', async () => {
    const { handle } = setup()
    const { trackId } = await handle('addTrack', { name: 'Bass' })
    const other = await handle('addTrack', { name: 'Lead' })
    const pattern = await handle('writePattern', { track: trackId, name: 'Hook', notes: [note] })
    for (const [id, startBeat, duration] of [['before', 0, 4], ['overlap', 3, 2], ['after', 8, 4]]) {
      store.dispatch(AddClip(trackId, { id, type: 'midi', startBeat, duration, notes: [] }))
    }
    store.dispatch(AddClip(other.trackId, { id: 'other', type: 'midi', startBeat: 4, duration: 4, notes: [] }))
    const placements = [{ trackId, patternName: 'Hook', startBeat: 4, bars: 1 }]
    const first = await handle('arrange', { placements, clear: false })
    const second = await handle('arrange', { placements })
    expect(findTrack(trackId).clips.map(clip => clip.id)).toEqual([pattern.clipId, 'before', 'after', second.clips[0].clipId])
    expect(findTrack(other.trackId).clips.map(clip => clip.id)).toEqual(['other'])
    store.undo()
    expect(findTrack(trackId).clips.map(clip => clip.id)).toEqual([pattern.clipId, 'before', 'after', first.clips[0].clipId])
  })

  it('applies a validated assistant plan as one agent undo entry', async () => {
    const { handle } = setup()
    const plan = { summary: 'Set up', actions: [
      { action: 'SetBpm', args: { bpm: 96 } },
      { action: 'AddTrack', args: { type: 'audio', name: 'Take' } }
    ] }
    await expect(handle('applyPlan', { plan })).resolves.toMatchObject({ ok: true, count: 2 })
    expect(store.getUndoLabel()).toBe('Agent: Set up')
    expect(store.getState()).toMatchObject({ bpm: 96, tracks: [{ name: 'Take' }] })
    store.undo()
    expect(store.getState()).toMatchObject({ bpm: 120, tracks: [] })
    await expect(handle('applyPlan', { plan: { summary: 'Broken', actions: [] } })).rejects.toThrow(/actions/)
    expect(store.canUndo()).toBe(false)
  })

  it('saves WAV bytes and places the audio clip from its decoded duration', async () => {
    const { handle, saveRecording, loadBuffer, decodeAudio } = setup()
    decodeAudio.mockResolvedValue({ duration: 1.5 })
    const result = await handle('importAudio', { bar: 2, name: 'Take', wavBase64: base64 })
    const filename = result.file.split('/').at(-1)
    expect(saveRecording).toHaveBeenCalledWith('/project', wav, filename)
    expect(decodeAudio.mock.invocationCallOrder[0]).toBeLessThan(saveRecording.mock.invocationCallOrder[0])
    expect(loadBuffer).toHaveBeenCalledWith(`recordings/${filename}`)
    expect(findTrack(result.trackId)).toMatchObject({
      name: 'Take', type: 'audio', clips: [{ type: 'audio', startBeat: 4, duration: 3, file: result.file, offset: 0 }]
    })
    expect(store.getUndoStackSize()).toBe(1)
    store.undo()
    expect(store.getState().tracks).toEqual([])
    const noFolder = setup({ getProjectDir: () => null })
    await expect(noFolder.handle('importAudio', { wavBase64: base64 })).rejects.toThrow(/open or save a project first/i)
    expect(noFolder.saveRecording).not.toHaveBeenCalled()
  })

  it('validates and sanitizes imported sample names and defaults to agent-sample', async () => {
    const { handle, saveRecording } = setup()
    await expect(handle('importAudio', { name: 123, wavBase64: base64 })).rejects.toThrow(/name must be a string/i)
    expect(saveRecording).not.toHaveBeenCalled()
    const named = await handle('importAudio', { name: 'Take / One_2.wav', wavBase64: base64 })
    expect(findTrack(named.trackId)).toMatchObject({ name: 'Take-One_2.wav', clips: [{ name: 'Take-One_2.wav' }] })
    const unnamed = await handle('importAudio', { wavBase64: base64 })
    expect(findTrack(unnamed.trackId)).toMatchObject({ name: 'agent-sample', clips: [{ name: 'agent-sample' }] })
  })

  it('leaves no recording or project edit when the WAV decoder rejects the bytes', async () => {
    const { handle, saveRecording, loadBuffer, decodeAudio } = setup()
    decodeAudio.mockRejectedValue(new Error('Invalid WAV data'))
    await expect(handle('importAudio', { wavBase64: base64 })).rejects.toThrow('Invalid WAV data')
    expect(decodeAudio).toHaveBeenCalledWith(wav)
    expect(saveRecording).not.toHaveBeenCalled()
    expect(loadBuffer).not.toHaveBeenCalled()
    expect(store.getState().tracks).toEqual([])
  })

  it('stores pad WAVs without a folder and edits the requested track kit in one undo step', async () => {
    const { handle, userSamples, decodeAudio } = setup({ getProjectDir: () => null })
    store.dispatch(ManageKit('create', 'custom', { name: 'Custom', slots: {} }))
    await handle('addTrack', { name: 'Drums', instrument: { type: 'kit', kitId: 'custom' } })
    const before = store.getUndoStackSize()
    const result = await handle('loadPads', { track: 'Drums', pads: [
      { note: 36, name: 'Kick', wavBase64: base64 },
      { note: 38, name: 'Snare', wavBase64: base64 }
    ] })
    expect(result.kitId).toBe('custom')
    expect(decodeAudio).toHaveBeenCalledWith(wav)
    expect(userSamples.put).toHaveBeenCalledWith({ name: 'Kick', type: 'audio/wav', bytes: wav })
    expect(store.getState().kits.custom.slots[36]).toEqual({ voice: 'sample', sampleId: 'smp-agent', name: 'Kick', start: 0, end: 0.25 })
    expect(store.getState().kits.custom.slots[38].name).toBe('Snare')
    expect(store.getUndoStackSize()).toBe(before + 1)
    store.undo()
    expect(store.getState().kits.custom.slots).toEqual({})
  })

  it('renders isolated stems at a common length, including muted tracks and omitting FM-1', async () => {
    const { handle, bounce } = setup({ getProjectDir: () => null })
    const a = await handle('addTrack', { type: 'audio', name: 'Take' })
    const b = await handle('addTrack', { name: 'Bass' })
    store.dispatch(AddTrack('midi', 'Device', { trackId: 'hardware' }))
    store.dispatch(SetTrackInstrument('hardware', { type: 'fm1' }))
    store.dispatch(SetMixerParam(findTrack(a.trackId).mixerChannelId, 'mute', true))
    store.dispatch(SetMixerParam(findTrack(b.trackId).mixerChannelId, 'solo', true))
    store.dispatch(AddClip(a.trackId, { type: 'audio', startBeat: 4, duration: 2 }))
    await handle('writePattern', { track: b.trackId, name: 'Hook', bars: 4, notes: [note] })
    const result = await handle('renderStems')
    expect(result).toEqual([
      { trackId: a.trackId, name: 'Take', wavBase64: base64 },
      { trackId: b.trackId, name: 'Bass', wavBase64: base64 },
      { trackId: 'hardware', name: 'Device', reason: expect.stringMatching(/FM-1/) }
    ])
    expect(bounce.mock.calls.map(([options]) => [options.tracks.map(track => track.id), options.durationBeats]))
      .toEqual([[[a.trackId], 6], [[b.trackId], 6]])
    await handle('renderMix', { bars: 3 })
    expect(bounce).toHaveBeenLastCalledWith(expect.objectContaining({ durationBeats: 12, tracks: expect.arrayContaining([findTrack(b.trackId)]) }))
  })
})

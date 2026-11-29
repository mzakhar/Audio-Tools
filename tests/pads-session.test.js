import { describe, it, expect, beforeEach } from 'vitest'
import ProjectStore, { AddTrack, AddClip, SetActivePattern } from '../src/renderer/js/store/ProjectStore.js'
import { createPadsSession, loopClipOf, canRecordHit, PADS_PASS_LABEL } from '../src/renderer/js/pads/pads-session.js'

let seq
let trackId
const track = () => ProjectStore.getState().tracks.find(t => t.id === trackId)
const make = () => createPadsSession({
  getTrack: id => ProjectStore.getState().tracks.find(t => t.id === id),
  dispatch: c => ProjectStore.dispatch(c),
  dispatchBatch: (c, l) => ProjectStore.dispatchBatch(c, l),
  undo: () => ProjectStore.undo(),
  getUndoLabel: () => ProjectStore.getUndoLabel(),
  newId: () => `n${++seq}`,
})
const opts = { loopBeats: 8, grid: 0.25, strength: 1, swing: 0.5 }
const dims = { loopBars: 2, beatsPerBar: 4 }
const hit = (s, pitch, beat) => s.hit(trackId, { pitch, velocity: 100, beat }, opts, dims)

beforeEach(() => {
  ProjectStore.reset()
  seq = 0
  ProjectStore.dispatch(AddTrack('midi', 'Pads'))
  trackId = ProjectStore.getState().tracks.at(-1).id
})

describe('pads session', () => {
  it('records into the selected pattern and leaves the other pattern intact', () => {
    ProjectStore.dispatch(AddClip(trackId, { id: 'one', type: 'midi', loop: true, duration: 8, notes: [] }))
    ProjectStore.dispatch(AddClip(trackId, { id: 'two', type: 'midi', loop: true, duration: 8, notes: [] }))
    ProjectStore.dispatch(SetActivePattern(trackId, 'two'))
    const s = make()
    hit(s, 38, 2); s.commit(2, 4)
    expect(track().clips[0].notes).toEqual([])
    expect(track().clips[1].notes.map(n => n.pitch)).toEqual([38])
  })
  it('commit creates the loop clip once and later passes reuse it', () => {
    const s = make()
    hit(s, 36, 1)
    expect(s.commit(2, 4)).toBe(true)
    expect(track().clips.filter(c => c.loop)).toHaveLength(1)
    expect(loopClipOf(track())).toMatchObject({ duration: 8, startBeat: 0 })
    hit(s, 38, 2)
    s.commit(2, 4)
    expect(track().clips.filter(c => c.loop)).toHaveLength(1)
    expect(loopClipOf(track()).notes.map(n => n.pitch)).toEqual([36, 38])
  })

  it('a pass is exactly one undo step, including clip creation', () => {
    const s = make()
    hit(s, 36, 1); hit(s, 36, 2); hit(s, 38, 3)
    s.commit(2, 4)
    expect(loopClipOf(track()).notes).toHaveLength(3)
    ProjectStore.undo()
    expect(track().clips).toHaveLength(0)
  })

  it('an empty pass commits nothing', () => {
    const s = make()
    expect(s.commit(2, 4)).toBe(false)
    expect(track().clips).toHaveLength(0)
  })

  it('undo discards a non-empty pass first, then falls back to the store', () => {
    const s = make()
    hit(s, 36, 1)
    expect(s.undo()).toBe('discarded')
    expect(s.hasPass()).toBe(false)
    expect(s.commit(2, 4)).toBe(false)
    expect(s.undo()).toBe('none')   // last store step (AddTrack) is not ours
    expect(ProjectStore.getState().tracks).toHaveLength(1)
    expect(s.canUndo()).toBe(false)
    hit(s, 36, 1); s.commit(2, 4)
    expect(ProjectStore.getUndoLabel()).toBe(PADS_PASS_LABEL)
    expect(s.canUndo()).toBe(true)
    expect(s.undo()).toBe('undone')
    expect(track().clips).toHaveLength(0)
  })

  it('committed notes are clean and the clip duration follows Bars', () => {
    const s = make()
    hit(s, 36, 1); s.commit(2, 4)
    expect(Object.keys(loopClipOf(track()).notes[0]).sort()).toEqual(['duration', 'id', 'pitch', 'startBeat', 'velocity'])
    s.hit(trackId, { pitch: 38, velocity: 100, beat: 2 }, { ...opts, loopBeats: 4 }, { loopBars: 1, beatsPerBar: 4 })
    s.commit(1, 4)
    expect(loopClipOf(track()).duration).toBe(4)
    expect(ProjectStore.getUndoLabel()).toBe(PADS_PASS_LABEL)
  })

  it('notes() keeps lap for playback; discard drops the pass', () => {
    const s = make()
    hit(s, 36, 7.95)
    expect(s.notes(trackId)[0]).toMatchObject({ startBeat: 0, lap: 1 })
    s.discard()
    expect(s.hasPass()).toBe(false)
  })

  it('canRecordHit needs pads mode, layer, playing, the pads track, note-on', () => {
    // The pads track records even though a synth track ('synth') is the armed one.
    const ok = { mode: 'pads', layerOn: true, playing: true, padsId: 't' }
    const on = { kind: 'note-on' }
    expect(canRecordHit(ok, on, 't')).toBe(true)
    expect(canRecordHit({ ...ok, mode: 'synth' }, on, 't')).toBe(false)
    expect(canRecordHit({ ...ok, layerOn: false }, on, 't')).toBe(false)
    expect(canRecordHit({ ...ok, playing: false }, on, 't')).toBe(false)
    expect(canRecordHit({ ...ok, padsId: null }, on, null)).toBe(false)
    expect(canRecordHit(ok, on, 'synth')).toBe(false)
    expect(canRecordHit(ok, { kind: 'note-off' }, 't')).toBe(false)
  })

  it('notes() merges the open pass with the clip', () => {
    const s = make()
    hit(s, 36, 1)
    s.commit(2, 4)
    hit(s, 38, 2)
    expect(s.notes(trackId).map(n => n.pitch)).toEqual([36, 38])
  })

  it('wipe removes committed hits of the held pad in the window, and commit persists it', () => {
    const s = make()
    hit(s, 36, 1); hit(s, 38, 1); hit(s, 36, 5)
    s.commit(2, 4)
    s.wipe(trackId, { pitches: new Set([36]), fromBeat: 0, toBeat: 2, loopBeats: 8 }, dims)
    expect(s.notes(trackId).map(n => [n.pitch, n.startBeat])).toEqual([[38, 1], [36, 5]])
    s.commit(2, 4)
    expect(loopClipOf(track()).notes.map(n => n.pitch)).toEqual([38, 36])
  })

  it('wipe with no pitches clears every pad in the window', () => {
    const s = make()
    hit(s, 36, 1); hit(s, 38, 1.5)
    s.commit(2, 4)
    s.wipe(trackId, { pitches: null, fromBeat: 0, toBeat: 2, loopBeats: 8 }, dims)
    expect(s.notes(trackId)).toEqual([])
  })
})


it('erase gesture and post-quantize each undo in one step', () => {
  const s = make()
  s.hit(trackId, { pitch: 36, velocity: 100, beat: 1.1 }, { ...opts, strength: 0 }, dims)
  hit(s, 36, 2); hit(s, 38, 2)
  s.commit(2, 4)
  s.quantize(trackId, opts)
  expect(loopClipOf(track()).notes[0].startBeat).toBe(1)
  ProjectStore.undo()
  expect(loopClipOf(track()).notes[0].startBeat).toBe(1.1)
  s.erase(trackId, [36], { fromBeat: 1, toBeat: 1.5, loopBeats: 8 }, dims)
  s.erase(trackId, [36], { fromBeat: 1.5, toBeat: 2.5, loopBeats: 8 }, dims)
  s.commit(2, 4)
  expect(loopClipOf(track()).notes.map(n => n.pitch)).toEqual([38])
  ProjectStore.undo()
  expect(loopClipOf(track()).notes).toHaveLength(3)
})

import { beforeEach, describe, expect, it } from 'vitest'
import ProjectStore, { AddClip, AddTrack, RemoveClip, SetActivePattern } from '../src/renderer/js/store/ProjectStore.js'
import { createPatternControls } from '../src/renderer/js/components/pattern-controls.js'

let container, controls
const track = () => ProjectStore.getState().tracks[0]
const select = id => ProjectStore.dispatch(SetActivePattern(track().id, id))

beforeEach(() => {
  ProjectStore.reset()
  ProjectStore.dispatch(AddTrack('midi', 'Drums', { trackId: 't', channelId: 'c' }))
  ProjectStore.dispatch(AddClip('t', { id: 'p1', type: 'midi', loop: true, name: 'Pattern', startBeat: 0, duration: 8, notes: [{ id: 'n', pitch: 36, startBeat: 1, duration: 1 }] }))
  container = document.createElement('div')
  document.body.replaceChildren(container)
  controls = createPatternControls(container, { getTrack: track, beatsPerBar: () => 4, defaultBeats: () => 4, select: (_, id) => select(id) })
})

describe('shared pattern controls', () => {
  it('clears a deleted active selection and restores it on undo', () => {
    ProjectStore.dispatch(AddClip('t', { id: 'p2', type: 'midi', loop: true, duration: 4, notes: [] }))
    select('p2')
    ProjectStore.dispatch(RemoveClip('t', 'p2'))
    expect(track().activePatternId).toBeUndefined()
    ProjectStore.undo()
    expect(track().activePatternId).toBe('p2')
  })
  it('creates and duplicates patterns, and selects with one undo step', () => {
    container.querySelector('[data-action="duplicate"]').click()
    let clips = track().clips
    expect(clips[1]).toMatchObject({ name: 'Pattern 2', duration: 8, loop: true, notes: [{ pitch: 36 }] })
    expect(clips[1].notes[0].id).not.toBe('n')
    expect(track().activePatternId).toBe(clips[1].id)
    container.querySelector('[data-action="new"]').click()
    clips = track().clips
    expect(clips[2]).toMatchObject({ name: 'Pattern 3', duration: 8, notes: [] })
    const picker = container.querySelector('select')
    picker.value = 'p1'; picker.dispatchEvent(new Event('change'))
    expect(track().activePatternId).toBe('p1')
    ProjectStore.undo()
    expect(track().activePatternId).toBe(clips[2].id)
  })

  it('appends copies to the song without including patterns in the end position', () => {
    ProjectStore.dispatch(AddClip('t', { id: 'song', type: 'midi', startBeat: 1, duration: 4, notes: [] }))
    controls.refresh()
    container.querySelector('[data-action="arrange"]').click()
    expect(track().clips.at(-1)).toMatchObject({ loop: false, startBeat: 8, duration: 8, notes: [{ pitch: 36 }] })
    container.querySelector('[data-action="arrange"]').click()
    expect(track().clips.at(-1).startBeat).toBe(16)
  })
})

import { describe, it, expect, beforeEach } from 'vitest'
import ProjectStore, { AddTrack, SetTrackInstrument } from '../src/renderer/js/store/ProjectStore.js'
import { SequencerView } from '../src/renderer/js/components/sequencer-view.js'
import { kitFor } from '../src/renderer/js/pads/kit.js'

let view, seq, auditions

function setup(instrument) {
  ProjectStore.reset()
  ProjectStore.dispatch(AddTrack('midi', 'Drums', { trackId: 't1', channelId: 'c1' }))
  if (instrument) ProjectStore.dispatch(SetTrackInstrument('t1', instrument))
  seq = 0
  auditions = []
  const container = document.createElement('div')
  document.body.replaceChildren(container)
  view = new SequencerView(container, {
    getTrack: () => ProjectStore.getState().tracks[0] ?? null,
    getTracks: () => ProjectStore.getState().tracks,
    selectTrack: () => {},
    getKit: track => kitFor(track.instrument.kitId, ProjectStore.getState().kits),
    getBeat: () => null,
    beatsPerBar: () => 4,
    defaultBars: () => 1,
    newId: () => `id-${++seq}`,
    audition: pitch => auditions.push(pitch),
    addTrack: () => {}
  })
  ProjectStore.subscribe(() => view.refresh())
  view.setActive(true)
}

const cell = (pitch, step) => view.container.querySelector(`.seq-cell[data-pitch="${pitch}"][data-step="${step}"]`)
const clip = () => ProjectStore.getState().tracks[0].clips[0]

describe('SequencerView', () => {
  beforeEach(() => setup({ type: 'kit', kitId: 'default-909' }))

  it('draws kit pads as rows and 16 steps for one bar', () => {
    expect(view.container.querySelectorAll('.seq-row')).toHaveLength(16)
    expect(view.container.querySelector('.seq-label').textContent).toBe('BD')
    expect(view.container.querySelectorAll('.seq-row:first-child .seq-cell')).toHaveLength(16)
  })

  it('creates a loop clip on the first click, then toggles; each click is one undo step', () => {
    cell(36, 4).click()
    expect(clip()).toMatchObject({ type: 'midi', loop: true, startBeat: 0, duration: 4 })
    expect(clip().notes).toEqual([{ id: 'id-2', pitch: 36, startBeat: 1, duration: 0.25, velocity: 0.8 }])
    expect(cell(36, 4).classList.contains('on')).toBe(true)
    expect(auditions).toEqual([36])

    cell(36, 4).click()
    expect(clip().notes).toEqual([])
    ProjectStore.undo()
    expect(clip().notes).toHaveLength(1)
    ProjectStore.undo()
    expect(ProjectStore.getState().tracks[0].clips).toEqual([])
  })

  it('sets the clip length in bars', () => {
    cell(36, 0).click()
    const bars = view.container.querySelector('.seq-bars')
    bars.value = '2'
    bars.dispatchEvent(new Event('change'))
    expect(clip().duration).toBe(8)
    expect(ProjectStore.getState().pads.loopBars).toBe(2)   // the Pads view shares the loop clip
    expect(view.container.querySelectorAll('.seq-row:first-child .seq-cell')).toHaveLength(32)
  })

  it('shows pitch rows for a melodic track', () => {
    setup(null)
    expect(view.container.querySelectorAll('.seq-row')).toHaveLength(12)
    expect(view.container.querySelector('.seq-label').textContent).toBe('B3')
    expect(view.container.querySelector('.seq-banks').hidden).toBe(true)
  })
})

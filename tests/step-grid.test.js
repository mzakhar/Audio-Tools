import { describe, it, expect } from 'vitest'
import {
  stepBeatsOf, stepCount, stepOf, gridClipOf, kitRows, pitchRows, activeCells, toggleStep, playableNotes, playheadStep, pitchName
} from '../src/renderer/js/sequencer/step-grid.js'
import { KITS } from '../src/renderer/js/pads/kit.js'

const note = (id, pitch, startBeat, velocity = 0.8) => ({ id, pitch, startBeat, duration: 0.25, velocity })

describe('step grid maths', () => {
  it('maps resolutions to beats and clip length to steps', () => {
    expect(stepBeatsOf('1/8')).toBe(0.5)
    expect(stepBeatsOf('1/16')).toBe(0.25)
    expect(stepBeatsOf('1/32')).toBe(0.125)
    expect(stepBeatsOf('bogus')).toBe(0.25)
    expect(stepCount(4, 0.25)).toBe(16)
    expect(stepCount(8, 0.125)).toBe(64)
  })

  it('puts an off-grid note in the cell it starts in', () => {
    expect(stepOf(0.5, 0.25)).toBe(2)
    expect(stepOf(0.74, 0.25)).toBe(2)
    expect(stepOf(0.75 - 1e-9, 0.25)).toBe(3)   // float noise from snapping does not drop a cell
  })

  it('picks the Pads loop clip, else the first MIDI clip, else none', () => {
    const audio = { id: 'a', type: 'audio' }
    const plain = { id: 'm', type: 'midi', notes: [] }
    const loop = { id: 'l', type: 'midi', loop: true, notes: [] }
    expect(gridClipOf({ clips: [audio, plain, loop] })).toBe(loop)
    expect(gridClipOf({ clips: [audio, plain] })).toBe(plain)
    expect(gridClipOf({ clips: [audio] })).toBe(null)
    expect(gridClipOf(null)).toBe(null)
  })

  it('lists a kit bank as 16 pad rows labelled like the Pads view', () => {
    const rows = kitRows(KITS['default-909'], 0)
    expect(rows).toHaveLength(16)
    expect(rows[0]).toEqual({ pitch: 36, label: 'BD' })
    expect(rows[2]).toEqual({ pitch: 38, label: 'SD' })
    expect(kitRows(KITS['default-909'], 1)[0].pitch).toBe(52)
    expect(kitRows(null, 3)[15]).toEqual({ pitch: 99, label: '—' })
  })

  it('lists one octave of pitches, highest first', () => {
    const rows = pitchRows(48)
    expect(rows.map(r => r.pitch)).toEqual([59, 58, 57, 56, 55, 54, 53, 52, 51, 50, 49, 48])
    expect(rows.at(-1)).toEqual({ pitch: 48, label: 'C3', black: false })
    expect(rows[1].black).toBe(true)
    expect(pitchName(60)).toBe('C4')
  })

  it('lights cells inside the clip only, keyed by pitch and step', () => {
    const cells = activeCells([note('a', 36, 0, 0.5), note('b', 38, 1), note('c', 36, 4)], 0.25, 4)
    expect([...cells]).toEqual([['36:0', 0.5], ['38:4', 0.8]])
  })

  it('toggles: an empty cell adds a one-step note, removes only a note at the cell start', () => {
    const notes = [note('a', 36, 0), note('b', 36, 0.1), note('c', 38, 0)]
    expect(toggleStep(notes, { pitch: 36, step: 0, stepBeats: 0.25, id: 'new' })).toEqual({ remove: ['a'], add: null })
    expect(toggleStep([notes[1]], { pitch: 36, step: 0, stepBeats: 0.25, id: 'new' }).add.startBeat).toBe(0)
    expect(activeCells([note('x', 36, 0, 0.9), note('y', 36, 0.1, 0.3)], 0.25, 4).get('36:0')).toBe(0.9)
    expect(toggleStep(notes, { pitch: 36, step: 3, stepBeats: 0.25, id: 'new' }))
      .toEqual({ remove: [], add: { id: 'new', pitch: 36, startBeat: 0.75, duration: 0.25, velocity: 0.8 } })
    expect(toggleStep(undefined, { pitch: 60, step: 1, stepBeats: 0.5, id: 'x', velocity: 1 }).add)
      .toEqual({ id: 'x', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 1 })
  })

  it('plays only notes inside the clip, and finds the playhead step', () => {
    expect(playableNotes([note('a', 36, 0), note('b', 36, 4), note('c', 36, -1)], 4).map(n => n.id)).toEqual(['a'])
    expect(playheadStep(5.3, 4, 0.25)).toBe(5)
    expect(playheadStep(null, 4, 0.25)).toBe(-1)
    expect(playheadStep(-0.5, 4, 0.25)).toBe(-1)
    expect(playheadStep(1, 0, 0.25)).toBe(-1)
  })
})

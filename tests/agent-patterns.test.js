import { describe, expect, it } from 'vitest'
import { layoutArrangement, parseSteps, resolveTrack, rowNote, stepsToNotes } from '../src/shared/agent/patterns.js'

describe('agent pattern input', () => {
  it('parses rests, accents and contiguous ties across separators', () => {
    expect(parseSteps(' x - | - . X | - . ')).toEqual([
      { step: 0, accent: false, length: 3 },
      { step: 4, accent: true, length: 2 }
    ])
    expect(parseSteps('-x.-')).toEqual([{ step: 1, accent: false, length: 1 }])
    expect(() => parseSteps('x?')).toThrow(/step 2/)
  })

  it('resolves integer pitches, octaves, accidentals, and all kit aliases', () => {
    expect(['0', 127, 'C3', 'F#2', 'Bb4', 'C4', 'B#3', 'Cb4'].map(key => rowNote(key))).toEqual([0, 127, 48, 42, 70, 60, 60, 59])
    const aliases = 'kick bd rim rs snare sd clap cp lowtom lt hat ch closedhat midtom mt openhat oh hitom ht crash cr ride rd'
    expect(aliases.split(' ').map(key => rowNote(key, { kit: true }))).toEqual([
      36, 36, 37, 37, 38, 38, 39, 39, 41, 41, 42, 42, 42, 45, 45, 46, 46, 48, 48, 49, 49, 51, 51
    ])
    expect(() => rowNote('snare')).toThrow(/unknown MIDI row/i)
    expect(() => rowNote('G#9')).toThrow(/unknown MIDI row/i)
  })

  it('repeats short rows and clips the final tie to the requested number of bars', () => {
    expect(stepsToNotes({ kick: 'x.X-', 42: '...' }, { kit: true, bars: 2, beatsPerBar: 1, resolution: '1/8' })).toEqual([
      { pitch: 36, startBeat: 0, duration: 0.5, velocity: 0.8 },
      { pitch: 36, startBeat: 1, duration: 1, velocity: 1 }
    ])
    expect(stepsToNotes({ C4: 'x--' }, { beatsPerBar: 1, resolution: '1/32' }).at(-1))
      .toEqual({ pitch: 60, startBeat: 0.75, duration: 0.25, velocity: 0.8 })
  })

  it('lays out sections consecutively, including empty sections', () => {
    expect(layoutArrangement([
      { bars: 1, patterns: { drums: 'A', bass: 'B' } },
      { bars: 2, patterns: {} },
      { bars: 2, patterns: { drums: 'C' } }
    ], { beatsPerBar: 3 })).toEqual([
      { trackId: 'drums', patternName: 'A', startBeat: 0, bars: 1 },
      { trackId: 'bass', patternName: 'B', startBeat: 0, bars: 1 },
      { trackId: 'drums', patternName: 'C', startBeat: 9, bars: 2 }
    ])
  })

  it('prefers the track ID and rejects ambiguous names', () => {
    const tracks = [{ id: 'one', name: 'Bass' }, { id: 'two', name: 'Bass' }, { id: 'Bass', name: 'Other' }]
    expect(resolveTrack(tracks, 'Bass').id).toBe('Bass')
    expect(() => resolveTrack(tracks.slice(0, 2), 'Bass')).toThrow(/multiple tracks/i)
  })
})

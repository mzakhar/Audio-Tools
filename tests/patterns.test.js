import { describe, it, expect } from 'vitest'
import { listPatterns, activePattern, nextPatternName, arrangementCopy } from '../src/renderer/js/sequencer/patterns.js'

describe('patterns', () => {
  const first = { id: 'a', type: 'midi', loop: true, name: 'Pattern' }
  const second = { id: 'b', type: 'midi', loop: true, name: 'Pattern 2' }
  const track = { clips: [first, { id: 'song', type: 'midi' }, second, { type: 'audio', loop: true }] }

  it('lists loop MIDI clips and resolves a selected or stale pattern', () => {
    expect(listPatterns(track)).toEqual([first, second])
    expect(activePattern({ ...track, activePatternId: 'b' })).toBe(second)
    expect(activePattern({ ...track, activePatternId: 'missing' })).toBe(first)
    expect(activePattern(null)).toBeNull()
  })

  it('chooses the first unused numbered name', () => {
    expect(nextPatternName(track)).toBe('Pattern 3')
    expect(nextPatternName(null)).toBe('Pattern 2')
  })

  it('appends an independent non-loop copy after the song on a bar boundary', () => {
    const pattern = { ...first, duration: 8, notes: [{ id: 'n', pitch: 36, startBeat: 0 }] }
    const copy = arrangementCopy({ clips: [pattern, { type: 'midi', startBeat: 2, duration: 5 }, { type: 'midi', loop: true, startBeat: 99, duration: 4 }] }, pattern, 3, 'new')
    expect(copy).toMatchObject({ id: 'new', loop: false, startBeat: 9, duration: 8, notes: [{ id: 'n', pitch: 36, startBeat: 0 }] })
    expect(copy.notes).not.toBe(pattern.notes)
    expect(copy.notes[0]).not.toBe(pattern.notes[0])
  })

  it('counts looping audio as song material and excludes notes outside the pattern', () => {
    const pattern = { ...first, duration: 4, notes: [{ startBeat: -1 }, { startBeat: 1 }, { startBeat: 4 }] }
    const copy = arrangementCopy({ clips: [pattern, { type: 'audio', loop: true, startBeat: 8, duration: 4 }] }, pattern, 4, 'copy')
    expect(copy.startBeat).toBe(12)
    expect(copy.notes).toEqual([{ startBeat: 1 }])
  })
})

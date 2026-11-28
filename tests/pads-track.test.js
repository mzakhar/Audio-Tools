import { describe, it, expect } from 'vitest'
import { resolvePadsTrackId } from '../src/renderer/js/pads/pads-track.js'

const kit = (id, kitId = 'default-909') => ({ id, type: 'midi', instrument: { type: 'kit', kitId } })
const synth = id => ({ id, type: 'midi', instrument: { type: 'palette', paletteKey: 'classic' } })

describe('resolvePadsTrackId', () => {
  it('keeps the saved kit track even when another kit track comes first', () => {
    expect(resolvePadsTrackId([kit('a'), synth('s'), kit('b')], 'b')).toBe('b')
  })
  it('falls back to the first kit track when the saved id is a synth or gone', () => {
    expect(resolvePadsTrackId([synth('s'), kit('a'), kit('b')], 's')).toBe('a')
    expect(resolvePadsTrackId([synth('s'), kit('a')], 'deleted')).toBe('a')
    expect(resolvePadsTrackId([synth('s'), kit('a')], undefined)).toBe('a')
  })
  it('ignores audio tracks and returns null when no kit track exists', () => {
    expect(resolvePadsTrackId([synth('s'), { id: 'au', type: 'audio', instrument: { type: 'kit' } }], 'au')).toBe(null)
    expect(resolvePadsTrackId([], null)).toBe(null)
  })
})

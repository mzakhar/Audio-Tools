import { describe, it, expect } from 'vitest'
import { routeChannel, padsDefaultTrack, routeMidiEvent } from '../src/renderer/js/midi/midi-routing.js'

function track(id, midiChannel) {
  return midiChannel === undefined ? { id } : { id, midiChannel }
}

describe('routeChannel', () => {
  it('returns all tracks declared on the channel', () => {
    const tracks = [track('a', 0), track('b', 0), track('c', 1)]
    expect(routeChannel(tracks, 0, null)).toEqual(['a', 'b'])
  })

  it('channel 0 counts as declared', () => {
    const tracks = [track('a', 0)]
    expect(routeChannel(tracks, 5, 'armed')).toEqual([])
  })

  it('falls back to armed track when nothing declares a channel', () => {
    const tracks = [track('a'), track('b')]
    expect(routeChannel(tracks, 3, 'a')).toEqual(['a'])
  })

  it('routes a single Omni track without requiring arming', () => {
    expect(routeChannel([track('a')], 3, null)).toEqual(['a'])
  })

  it('does not guess between multiple Omni tracks', () => {
    expect(routeChannel([track('a'), track('b')], 3, null)).toEqual([])
  })

  describe('device filter', () => {
    const dev = (id, midiDevice, midiChannel) => ({ id, midiDevice, midiChannel })
    it('undefined device bypasses the filter', () => {
      expect(routeChannel([dev('a', 'pad')], 3, null)).toEqual(['a'])
    })
    it('drops tracks bound to another device', () => {
      const tracks = [dev('a', 'pad'), dev('b', 'kb')]
      expect(routeChannel(tracks, 0, null, 'kb')).toEqual(['b'])
    })
    it('bound omni track claims all channels of its device', () => {
      const tracks = [dev('a', 'pad'), track('k')]
      expect(routeChannel(tracks, 9, 'k', 'pad')).toEqual(['a'])
      expect(routeChannel(tracks, 9, 'k', 'kb')).toEqual(['k'])
    })
    it('armed fallback rejected when armed fails the filter', () => {
      const tracks = [dev('a', 'pad'), track('b'), track('c')]
      expect(routeChannel(tracks, 0, 'a', 'kb')).toEqual([])
    })
    it('single-omni rule applies after the filter', () => {
      expect(routeChannel([dev('a', 'pad'), track('b')], 0, null, 'kb')).toEqual(['b'])
    })
  })

  describe('routeMidiEvent pad default', () => {
    const kit = { id: 'k', instrument: { type: 'kit' } }
    const syn = { id: 's' }
    const ev = { channel: 9, deviceKey: 'pad', armedTrackId: 's', isPadNote: true }
    it('goes to the kit when nothing claims it', () => {
      expect(routeMidiEvent([syn, kit], ev)).toEqual(['k'])
    })
    it('prefers the pads track over the first kit, ignoring a stale id', () => {
      const pads = { id: 'p', instrument: { type: 'kit' } }
      expect(routeMidiEvent([syn, kit, pads], { ...ev, padsTrackId: 'p' })).toEqual(['p'])
      expect(routeMidiEvent([syn, kit], { ...ev, padsTrackId: 'gone' })).toEqual(['k'])
    })
    it('explicit device binding wins via routeChannel', () => {
      expect(routeMidiEvent([{ ...syn, midiDevice: 'pad' }, kit], ev)).toEqual(['s'])
    })
    it('a track declaring channel 9 wins via routeChannel', () => {
      expect(routeMidiEvent([{ ...syn, midiChannel: 9 }, kit], ev)).toEqual(['s'])
    })
    it('non-pad events use routeChannel', () => {
      expect(routeMidiEvent([syn, kit], { ...ev, isPadNote: false })).toEqual(['s'])
    })
  })

  it('padsDefaultTrack picks first kit track', () => {
    expect(padsDefaultTrack([{ id: 'a', instrument: { type: 'palette' } }, { id: 'k', instrument: { type: 'kit' } }])).toBe('k')
    expect(padsDefaultTrack([{ id: 'a' }])).toBe(null)
  })

  it('returns empty when a routing map exists but channel is unmapped', () => {
    const tracks = [track('a', 0), track('b')]
    expect(routeChannel(tracks, 5, 'armed')).toEqual([])
  })
})

import { describe, it, expect } from 'vitest'
import { migrate, CURRENT_VERSION } from '../src/renderer/js/store/ProjectStore.js'
import { paletteDefaults } from '../src/renderer/js/palettes.js'

const step = (on, extra = {}) => ({ on, velocity: 0.5, accent: false, flam: false, ...extra })
const lane = (bits, extra) => [...bits].map(b => step(b === '1', extra))
const bar = (lanes, more = {}) => ({ id: 'bar', scale: '1/16', shuffle: 0.2, flam: 0.18, lastStep: 16, totalAccent: 0.4, lanes, ...more })

// A v7 project as the 909 view saved it.
const v7 = () => ({
  version: 7,
  bpm: 120,
  tracks: [{ id: 't1', name: 'Lead', type: 'midi', mixerChannelId: 'c1', clips: [], effects: [], instrument: { type: 'palette', paletteKey: 'tr909', params: {} } }],
  mixer: { channels: [{ id: 'c1', trackId: 't1', volume: 1, pan: 0, mute: false, solo: false, sends: {} }], master: { volume: 0.85 } },
  patterns: {
    '909-main': {
      id: '909-main', name: '909', currentBar: 0, chain: [0, 1, 0],
      bars: [
        bar({ bd: lane('1000000010000000'), sd: lane('0000100000000000', { accent: true }), xx: lane('1111111111111111') }),
        bar({ ch: lane('1111000000000000'), oh: lane('0000000000000001') }, { scale: '1/32', lastStep: 8 }),
      ],
    },
  },
  kits: {}, pads: {},
})

describe('schema v8 migration (909 patterns -> kit MIDI clip)', () => {
  it('bumps the version and drops patterns', () => {
    const next = migrate(v7())
    expect(CURRENT_VERSION).toBe(8)
    expect(next.version).toBe(8)
    expect(next.patterns).toBeUndefined()
  })

  it('makes one kit track with one clip holding the chain, expanded in order', () => {
    const next = migrate(v7())
    const track = next.tracks.find(t => t.instrument?.type === 'kit')
    expect(track).toMatchObject({ id: 'track-909-migrated', name: '909', type: 'midi', instrument: { type: 'kit', kitId: 'default-909' } })
    expect(next.mixer.channels.find(c => c.id === track.mixerChannelId)).toMatchObject({ trackId: track.id, volume: 1 })
    expect(track.clips).toHaveLength(1)
    const clip = track.clips[0]
    // 4 beats + 8 x 1/32 (1 beat) + 4 beats
    expect(clip).toMatchObject({ type: 'midi', name: '909', startBeat: 0, duration: 9 })
    const at = (pitch) => clip.notes.filter(n => n.pitch === pitch).map(n => n.startBeat)
    expect(at(36)).toEqual([0, 2, 5, 7])                   // bd, bar 0 at offsets 0 and 5
    expect(at(38)).toEqual([1, 6])
    expect(at(42)).toEqual([4, 4.125, 4.25, 4.375])        // 1/32 steps
    expect(at(46)).toEqual([])                             // step 16 is past lastStep 8
    expect(clip.notes.every(n => n.pitch !== undefined)).toBe(true)   // unknown lane `xx` dropped
    expect(new Set(clip.notes.map(n => n.id)).size).toBe(clip.notes.length)
  })

  it('folds accent into velocity and sizes notes to the step', () => {
    const clip = migrate(v7()).tracks.at(-1).clips[0]
    expect(clip.notes.find(n => n.pitch === 36)).toMatchObject({ velocity: 0.5, duration: 0.25 })
    expect(clip.notes.find(n => n.pitch === 38).velocity).toBeCloseTo(0.5 + 0.4 * 0.25)
    expect(clip.notes.find(n => n.pitch === 42).duration).toBe(0.125)
  })

  it('is deterministic (migrate is pure)', () => {
    expect(migrate(v7())).toEqual(migrate(v7()))
  })

  it('reuses an existing default-909 kit track, after its clips', () => {
    const project = v7()
    project.tracks.push({ id: 'k', name: 'Drums', type: 'midi', mixerChannelId: 'ck', effects: [], instrument: { type: 'kit', kitId: 'default-909' },
      clips: [{ id: 'old', type: 'midi', startBeat: 0, duration: 8, notes: [] }] })
    const next = migrate(project)
    expect(next.tracks).toHaveLength(2)
    expect(next.tracks[1].clips.map(c => [c.id, c.startBeat])).toEqual([['old', 0], ['clip-909-909-main', 8]])
  })

  it('skips an untouched pattern: no spurious track', () => {
    const project = v7()
    project.patterns['909-main'].bars = [bar({ bd: lane('0000000000000000') })]
    const next = migrate(project)
    expect(next.tracks).toHaveLength(1)
    expect(next.patterns).toBeUndefined()
  })

  it('moves a tr909 palette track to classic', () => {
    expect(migrate(v7()).tracks[0].instrument).toEqual({ type: 'palette', paletteKey: 'classic', params: paletteDefaults('classic') })
  })
})

import { describe, it, expect } from 'vitest'
import { kitFor, slotParams, velocityTimbre, DEFAULT_KIT_ID, instrumentSlot, slotLabel, padColours, voiceSlot, VOICES, copySlot, swapSlots, chokeTargets, chokeGroup, keyboardPad, noteName } from '../src/renderer/js/pads/kit.js'
import { padBank } from '../src/renderer/js/instruments/pad-map.js'

describe('kitFor', () => {
  it('resolves the default kit and returns null for an unknown one', () => {
    expect(kitFor(DEFAULT_KIT_ID).slots).toBeTruthy()
    expect(kitFor('nope')).toBeNull()
    expect(kitFor(undefined)).toBeNull()
  })

  it('gives notes 36-51 sixteen distinct sounds', () => {
    const kit = kitFor(DEFAULT_KIT_ID)
    const sounds = new Set()
    for (let note = 36; note <= 51; note++) {
      expect(kit.slots[note], `note ${note}`).toBeTruthy()
      sounds.add(kit.slots[note].voice + JSON.stringify(slotParams(kit.slots[note])))
    }
    expect(sounds.size).toBe(16)
  })

  it('answers every pad-bank note and GM 35-59', () => {
    const kit = kitFor(DEFAULT_KIT_ID)
    for (const pad of [...padBank('A'), ...padBank('B')]) expect(kit.slots[pad.note], `pad ${pad.note}`).toBeTruthy()
    for (let note = 35; note <= 59; note++) expect(kit.slots[note], `note ${note}`).toBeTruthy()
  })

  it('puts 42, 44 and 46 in one hat choke group; only 46 is open', () => {
    const { slots } = kitFor(DEFAULT_KIT_ID)
    expect([42, 44, 46].map(n => slots[n].group)).toEqual([1, 1, 1])
    expect(slots[46].open).toBe(true)
    expect(slots[42].open).toBeUndefined()
    expect(slots[36].group).toBeUndefined()
  })
})

describe('velocityTimbre', () => {
  const params = { level: 0.7, decay: 0.5, tone: 0.6 }

  it('lengthens decay and brightens tone monotonically with velocity', () => {
    let last = velocityTimbre(0, params).params
    for (let v = 0.1; v <= 1.0001; v += 0.1) {
      const next = velocityTimbre(v, params).params
      expect(next.decay).toBeGreaterThan(last.decay)
      expect(next.tone).toBeGreaterThan(last.tone)
      last = next
    }
  })

  it('accents only at the top, never mutates, and skips params a voice lacks', () => {
    expect(velocityTimbre(0.89, params).accent).toBe(false)
    expect(velocityTimbre(0.9, params).accent).toBe(true)
    expect(params).toEqual({ level: 0.7, decay: 0.5, tone: 0.6 })
    expect('decay' in velocityTimbre(0.5, { level: 0.5 }).params).toBe(false)
  })
})

describe('instrument slots and slot edits', () => {
  const desc = { type: 'palette', paletteKey: 'classic' }
  it('instrumentSlot carries the descriptor, a pitch and a label', () => {
    const s = instrumentSlot({ instrument: desc, name: 'Classic synth lead' })
    expect(s).toEqual({ voice: 'instrument', instrument: desc, note: 60, name: 'Classic synth lead' })
    expect(slotLabel(s)).toBe('Classic ')
    expect(padColours({ slots: { 36: s } })[0]).toEqual(expect.any(Array))
  })
  it('voiceSlot restores a 909 voice; VOICES lists them', () => {
    expect(voiceSlot('sd')).toEqual({ voice: 'sd', params: {} })
    expect(VOICES.map(v => v.id)).toContain('bd')
  })
  it('copySlot deep-clones (perf kept); an empty source clears the target', () => {
    const kit = { slots: { 36: { voice: 'bd', params: { tune: 0.4 }, perf: { tuneSt: 3 } } } }
    const out = copySlot(kit, 36, 40)
    expect(out).toEqual({ 40: kit.slots[36] })
    out[40].perf.tuneSt = 9
    expect(kit.slots[36].perf.tuneSt).toBe(3)
    expect(copySlot(kit, 37, 40)).toEqual({ 40: null })
  })
  it('swapSlots exchanges two pads, either may be empty', () => {
    const kit = { slots: { 36: { voice: 'bd', params: {} }, 38: { voice: 'sd', params: {} } } }
    expect(swapSlots(kit, 36, 38)).toEqual({ 36: kit.slots[38], 38: kit.slots[36] })
    expect(swapSlots(kit, 36, 39)).toEqual({ 36: null, 39: kit.slots[36] })
  })
})


describe('kit performance mapping', () => {
  it('chokes only other pads in the same nonzero group, including legacy hats', () => {
    const voices = [{ pitch: 42, group: 1 }, { pitch: 46, group: 1 }, { pitch: 50, group: 2 }]
    expect(chokeGroup({ group: 'hat' })).toBe(1)
    expect(chokeGroup({ group: 9 })).toBe(0)
    expect(chokeTargets(voices, 42, 1)).toEqual([voices[1]])
    expect(chokeTargets(voices, 42, 0)).toEqual([])
  })
  it('maps the bank to semitone offsets and note labels', () => {
    expect(keyboardPad(42, 0)).toEqual({ note: 42, tuneSt: 0 })
    expect(keyboardPad(42, 15)).toEqual({ note: 42, tuneSt: 15 })
    expect(noteName(60)).toBe('C4')
    expect(noteName(61)).toBe('C\u266f4')
  })
})

import { describe, it, expect } from 'vitest'
import { SMC_PAD } from '../src/renderer/js/pads/profiles/smc-pad.js'
import { resolve, knobDelta, learnKey, bankOf, padOf, padNoteForBank, createPadBankTracker } from '../src/renderer/js/pads/profile.js'

const cc = (controller, value, channel = 0) => ({ kind: 'cc', channel, controller, value })
const on = (pitch, velocity = 90, channel = 9) => ({ kind: 'note-on', channel, pitch, velocity })

describe('smc-pad profile', () => {
  it('matches device name', () => {
    expect(SMC_PAD.match('SMC-PAD')).toBe(true)
    expect(SMC_PAD.match('Other')).toBe(false)
  })
  it('knob order map', () => {
    expect(resolve(cc(36, 10), SMC_PAD)).toEqual({ kind: 'knob', index: 0, value: 10 })
    expect(resolve(cc(30, 5), SMC_PAD)).toEqual({ kind: 'knob', index: 6, value: 5 })
    expect(resolve(cc(31, 5), SMC_PAD).index).toBe(7)
  })
  it('buttons press/release', () => {
    expect(resolve(cc(25, 127), SMC_PAD)).toEqual({ kind: 'button', action: 'play', pressed: true })
    expect(resolve(cc(29, 0), SMC_PAD)).toEqual({ kind: 'button', action: 'full', pressed: false })
  })
  it('overrides win', () => {
    expect(resolve(cc(25, 127), SMC_PAD, { 'cc:0:25': 'layer' }).action).toBe('layer')
    expect(resolve(cc(36, 0), SMC_PAD, { 'cc:0:36': 'wipe' })).toEqual({ kind: 'button', action: 'wipe', pressed: false })
  })
  it('wrong channel -> null', () => {
    expect(resolve(cc(25, 127, 3), SMC_PAD)).toBeNull()
    expect(resolve(on(40, 90, 0), SMC_PAD)).toBeNull()
    expect(resolve(cc(99, 1), SMC_PAD)).toBeNull()
  })
  it('bank math', () => {
    expect(resolve(on(52), SMC_PAD)).toEqual({ kind: 'pad', note: 52, bank: 1, pad: 0, velocity: 90 })
    expect(resolve(on(99), SMC_PAD)).toMatchObject({ bank: 3, pad: 15 })
    expect(resolve(on(35), SMC_PAD)).toBeNull()
    expect(resolve(on(100), SMC_PAD)).toBeNull()
    expect(bankOf(36)).toBe(0)
    expect(padOf(51)).toBe(15)
    expect(bankOf(100)).toBeNull()
  })
  it('note-off', () => {
    expect(resolve({ kind: 'note-off', channel: 9, pitch: 37, velocity: 64 }, SMC_PAD)).toEqual({ kind: 'pad-off', note: 37, bank: 0, pad: 1 })
    expect(resolve(on(37, 0), SMC_PAD).kind).toBe('pad-off')
  })
  it('aftertouch', () => {
    expect(resolve({ kind: 'channel-aftertouch', channel: 9, pressure: 40 }, SMC_PAD)).toEqual({ kind: 'pressure', value: 40 })
    expect(resolve({ kind: 'channel-aftertouch', channel: 0, pressure: 40 }, SMC_PAD)).toBeNull()
  })
  it('knobDelta and learnKey', () => {
    expect(knobDelta(undefined, 50)).toBe(0)
    expect(knobDelta(50, 51)).toBe(1)
    expect(knobDelta(1, 0)).toBe(-1)
    expect(learnKey(cc(25, 1))).toBe('cc:0:25')
    expect(learnKey(on(36))).toBe('note:9:36')
    expect(learnKey({ kind: 'channel-aftertouch', channel: 9, pressure: 1 })).toBeNull()
  })
})

describe('learned knob override', () => {
  it('resolves a cc override of knob:N as a knob', async () => {
    const { resolve } = await import('../src/renderer/js/pads/profile.js')
    const { SMC_PAD } = await import('../src/renderer/js/pads/profiles/smc-pad.js')
    expect(resolve({ kind: 'cc', channel: 3, controller: 70, value: 64 }, SMC_PAD, { 'cc:3:70': 'knob:2' }))
      .toEqual({ kind: 'knob', index: 2, value: 64 })
  })
})

describe('unbinding defaults', () => {
  it('defaultKey names the profile control for an action', async () => {
    const { defaultKey } = await import('../src/renderer/js/pads/profile.js')
    expect(defaultKey(SMC_PAD, 'layer')).toBe('cc:0:26')
    expect(defaultKey(SMC_PAD, 'knob:1')).toBe('cc:0:37')
    expect(defaultKey(SMC_PAD, 'overlay')).toBeNull()
  })
  it('a key present with null is unbound, not default', () => {
    expect(resolve(cc(26, 127), SMC_PAD, { 'cc:0:26': null })).toBeNull()
    expect(resolve(cc(36, 10), SMC_PAD, { 'cc:0:36': null })).toBeNull()
    expect(resolve(cc(27, 127), SMC_PAD, { 'cc:0:26': null }).action).toBe('repeat')
  })
})

describe('padNoteForBank and createPadBankTracker', () => {
  it('maps any hardware bank onto pad 0..15 of the shown screen bank', () => {
    // Hardware bank 3 (68..83) and bank 4 (84..99) play Bank A (36..51) when screen is on Bank A.
    expect(padNoteForBank(68, 0)).toBe(36)
    expect(padNoteForBank(83, 0)).toBe(51)
    expect(padNoteForBank(84, 0)).toBe(36)
    expect(padNoteForBank(99, 0)).toBe(51)
    // Hardware bank 1 (36..51) or bank 3 (68..83) play Bank B (52..67) when screen is on Bank B.
    expect(padNoteForBank(36, 1)).toBe(52)
    expect(padNoteForBank(68, 1)).toBe(52)
    expect(padNoteForBank(69, 2)).toBe(69)
    expect(padNoteForBank(36, 3)).toBe(84)
    // User-preset raw notes (20..35) without SysEx also align to pad 0..15.
    expect(padNoteForBank(20, 0)).toBe(36)
    expect(padNoteForBank(35, 1)).toBe(67)
    // Clamps bank to 0..3 and rejects invalid MIDI notes.
    expect(padNoteForBank(68, -1)).toBe(36)
    expect(padNoteForBank(68, 9)).toBe(84)
    expect(padNoteForBank(-1, 0)).toBeNull()
    expect(padNoteForBank(128, 0)).toBeNull()
  })

  it('releases the exact mapped pitch across a mid-hold bank switch', () => {
    const tracker = createPadBankTracker()
    expect(tracker.on('smc-pad:9:68', 68, 0)).toBe(36)
    // Bank changes on screen to B before release: off() still returns 36.
    expect(tracker.off('smc-pad:9:68')).toBe(36)
    expect(tracker.off('smc-pad:9:68')).toBeNull()
    // Prefix drop clears only the disconnected device.
    tracker.on('smc-pad:9:68', 68, 1)
    tracker.on('other:9:36', 36, 0)
    tracker.dropPrefix('smc-pad:')
    expect(tracker.off('smc-pad:9:68')).toBeNull()
    expect(tracker.off('other:9:36')).toBe(36)
  })
})

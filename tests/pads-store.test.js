import { describe, it, expect, beforeEach } from 'vitest'
import ProjectStore, { migrate, CURRENT_VERSION, SetPadsSettings, SetKitSlot, SeedKit, ManageKit, AddTrack, SetTrackInstrument } from '../src/renderer/js/store/ProjectStore.js'
import { kitFor, KITS, DEFAULT_KIT_ID, instrumentSlot } from '../src/renderer/js/pads/kit.js'
import { slotCommands } from '../src/renderer/js/pads/sample-drop.js'

beforeEach(() => ProjectStore.reset())

describe('schema v7 migration', () => {
  it('seeds kits and pads on a v6 project', () => {
    const next = migrate({ version: 6, tracks: [] })
    expect(next.version).toBe(CURRENT_VERSION)
    expect(next.kits[DEFAULT_KIT_ID].slots[36].voice).toBe('bd')
    expect(next.pads).toEqual({ loopBars: 2, groove: 0.5, snapGrid: 0.25, snapStrength: 1, metronome: true, countInBars: 1, full: false, ladder: null, repeatRate: '1/16', muted: [] })
  })

  it('keeps an existing custom kit and pads values', () => {
    const custom = { id: 'mine', name: 'Mine', slots: { 36: { voice: 'sd', params: {} } } }
    const next = migrate({ version: 6, tracks: [], kits: { mine: custom }, pads: { loopBars: 4 } })
    expect(next.kits.mine).toEqual(custom)
    expect(next.kits[DEFAULT_KIT_ID]).toBeTruthy()
    expect(next.pads.loopBars).toBe(4)
    expect(next.pads.countInBars).toBe(1)
  })
})

describe('SetPadsSettings', () => {
  it('clamps ranged values and merges the rest', () => {
    ProjectStore.dispatch(SetPadsSettings({ loopBars: 99, groove: 0.9, snapStrength: -1, countInBars: 7, metronome: false }))
    expect(ProjectStore.getState().pads).toMatchObject({ loopBars: 8, groove: 0.75, snapStrength: 0, countInBars: 2, metronome: false, snapGrid: 0.25 })
    ProjectStore.dispatch(SetPadsSettings({ loopBars: 0, groove: 0.1 }))
    expect(ProjectStore.getState().pads).toMatchObject({ loopBars: 1, groove: 0.5 })
  })
})

describe('SetKitSlot', () => {
  it('edits one slot and is undoable', () => {
    const before = ProjectStore.getState().kits[DEFAULT_KIT_ID]
    ProjectStore.dispatch(SetKitSlot(DEFAULT_KIT_ID, 36, { voice: 'cp', params: {} }))
    const after = ProjectStore.getState().kits[DEFAULT_KIT_ID]
    expect(after.slots[36].voice).toBe('cp')
    expect(after.slots[38]).toEqual(before.slots[38])
    ProjectStore.undo()
    expect(ProjectStore.getState().kits[DEFAULT_KIT_ID].slots[36].voice).toBe('bd')
  })

  it('ignores an unknown kit', () => {
    ProjectStore.dispatch(SetKitSlot('nope', 36, { voice: 'cp', params: {} }))
    expect(ProjectStore.getState().kits.nope).toBeUndefined()
  })
})

describe('kitFor with a store map', () => {
  it('prefers the store map and falls back to code kits', () => {
    const edited = { id: DEFAULT_KIT_ID, name: 'Edited', slots: {} }
    expect(kitFor(DEFAULT_KIT_ID, { [DEFAULT_KIT_ID]: edited })).toBe(edited)
    expect(kitFor(DEFAULT_KIT_ID, {})).toBe(KITS[DEFAULT_KIT_ID])
    expect(kitFor('nope', {})).toBeNull()
  })
})

describe('SetPadsSettings phase 3 keys', () => {
  it('sanitises ladder, repeatRate, muted, full', () => {
    ProjectStore.dispatch(SetPadsSettings({ ladder: 'tune', repeatRate: '1/32', muted: [38, 36, 38, 'x'], full: 1 }))
    expect(ProjectStore.getState().pads).toMatchObject({ ladder: 'tune', repeatRate: '1/32', muted: [36, 38], full: true })
    ProjectStore.dispatch(SetPadsSettings({ ladder: 'bogus', repeatRate: '9/9', muted: 'no' }))
    expect(ProjectStore.getState().pads).toMatchObject({ ladder: null, repeatRate: '1/16', muted: [] })
  })
})

describe('SeedKit', () => {
  it('copies a code kit in once, so a slot edit can land; one batch is one undo', () => {
    const kit = { name: 'Mine', slots: { 36: { voice: 'bd', params: {} } } }
    ProjectStore.dispatchBatch([SeedKit('mine', kit), SetKitSlot('mine', 36, { voice: 'bd', params: {}, perf: { level: 1.1 } })], 'x')
    expect(ProjectStore.getState().kits.mine.slots[36].perf).toEqual({ level: 1.1 })
    expect(kit.slots[36].perf).toBeUndefined()
    ProjectStore.dispatch(SeedKit('mine', { slots: {} }))   // already there: untouched
    expect(ProjectStore.getState().kits.mine.slots[36]).toBeDefined()
    ProjectStore.undo(); ProjectStore.undo()
    expect(ProjectStore.getState().kits.mine).toBeUndefined()
  })
})

describe('pads track id and instrument slots (no schema bump)', () => {
  it('SetPadsSettings({ trackId }) persists and survives a v7 migrate', () => {
    ProjectStore.dispatch(SetPadsSettings({ trackId: 'trk-pads' }))
    const saved = ProjectStore.getState()
    expect(saved.pads.trackId).toBe('trk-pads')
    expect(saved.version).toBe(CURRENT_VERSION)
    expect(migrate(JSON.parse(JSON.stringify(saved))).pads.trackId).toBe('trk-pads')
  })

  it('SetKitSlot stores an instrument slot, null deletes it, undo restores', () => {
    ProjectStore.dispatch(SeedKit('mine', { id: 'mine', name: 'Mine', slots: { 36: { voice: 'bd', params: {} } } }))
    const slot = instrumentSlot({ instrument: { type: 'palette', paletteKey: 'classic' }, name: 'Lead' })
    ProjectStore.dispatch(SetKitSlot('mine', 37, slot))
    expect(ProjectStore.getState().kits.mine.slots[37]).toEqual(slot)
    ProjectStore.dispatch(SetKitSlot('mine', 37, null))
    expect(ProjectStore.getState().kits.mine.slots[37]).toBeUndefined()
    ProjectStore.undo()
    expect(ProjectStore.getState().kits.mine.slots[37]).toEqual(slot)
  })

  it('slotCommands with null clears a pad in one batch (seeding a code-only kit first)', () => {
    const kit = KITS[DEFAULT_KIT_ID]
    ProjectStore.dispatchBatch(slotCommands(DEFAULT_KIT_ID, kit, !!ProjectStore.getState().kits?.[DEFAULT_KIT_ID], { 36: null, 38: kit.slots[36] }), 'Swap pads')
    const slots = ProjectStore.getState().kits[DEFAULT_KIT_ID].slots
    expect(slots[36]).toBeUndefined()
    expect(slots[38].voice).toBe('bd')
  })
})


describe('kit management', () => {
  it('creates independent copies, renames, deletes with track fallback, and undoes', () => {
    const source = ProjectStore.getState().kits['default-909']
    ProjectStore.dispatch(ManageKit('create', 'mine', { ...source, name: 'Mine' }))
    ProjectStore.dispatch(SetKitSlot('mine', 36, { voice: 'cp' }))
    expect(ProjectStore.getState().kits['default-909'].slots[36].voice).toBe('bd')
    ProjectStore.dispatch(ManageKit('rename', 'mine', '  Kit  '))
    expect(ProjectStore.getState().kits.mine.name).toBe('Kit')
    const state = { ...ProjectStore.getState(), tracks: [{ id: 'a', instrument: { type: 'kit', kitId: 'mine' } }, { id: 'b', instrument: { type: 'kit', kitId: 'mine' } }] }
    const deleted = ManageKit('delete', 'mine').execute(state)
    expect(deleted.kits.mine).toBeUndefined()
    expect(deleted.tracks.map(t => t.instrument.kitId)).toEqual(['default-909', 'default-909'])
    expect(state.kits.mine).toBeTruthy()
    ProjectStore.dispatch(ManageKit('delete', 'mine'))
    ProjectStore.undo()
    expect(ProjectStore.getState().kits.mine.name).toBe('Kit')
    expect(ManageKit('delete', 'default-909').execute(state)).toBe(state)
  })
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import ProjectStore, { SetPadsSettings, AddTrack, AddClip, SetTrackInstrument, SetActivePattern, TrimClip } from '../src/renderer/js/store/ProjectStore.js'
import { PadsView, padVelocity } from '../src/renderer/js/components/pads-view.js'
import { KITS } from '../src/renderer/js/pads/kit.js'

// slotLabel ships with the engine slice (pads/kit.js); fall back to its contract until that merges.
vi.mock('../src/renderer/js/pads/kit.js', async orig => {
  const m = await orig()
  return { ...m, slotLabel: m.slotLabel ?? (s => (!s ? '—' : s.voice === 'sample' ? (s.name ?? '').slice(0, 8) : s.voice.toUpperCase())) }
})

let root, view, triggerPad
const mount = (extra = {}) => {
  root = document.createElement('div')
  document.body.append(root)
  triggerPad = vi.fn()
  view = new PadsView(root, { triggerPad, getKit: () => KITS['default-909'], getNotes: () => [], getBeat: () => null, ...extra })
}
const pad = n => root.querySelector(`.pads-pad[data-pad="${n}"]`)
const settings = () => ProjectStore.getState().pads

beforeEach(() => { ProjectStore.reset(); vi.useFakeTimers() })
afterEach(() => { view?.destroy(); root?.remove(); vi.useRealTimers() })

describe('pads view', () => {
  it('shows the active kit pattern length after selection, edits and undo', () => {
    ProjectStore.dispatch(AddTrack('midi', 'Pads', { trackId: 'pads', channelId: 'c' }))
    ProjectStore.dispatch(SetTrackInstrument('pads', { type: 'kit', kitId: 'default-909' }))
    ProjectStore.dispatch(AddClip('pads', { id: 'a', type: 'midi', loop: true, duration: 4, notes: [] }))
    ProjectStore.dispatch(AddClip('pads', { id: 'b', type: 'midi', loop: true, duration: 16, notes: [] }))
    mount()
    expect(root.querySelector('.pads-bars').value).toBe('1')
    ProjectStore.dispatch(SetActivePattern('pads', 'b'))
    expect(root.querySelector('.pads-bars').value).toBe('4')
    ProjectStore.dispatch(TrimClip('pads', 'b', 0, 8))
    expect(root.querySelector('.pads-bars').value).toBe('2')
    ProjectStore.undo()
    expect(root.querySelector('.pads-bars').value).toBe('4')
  })
  it('exposes shared pattern selection and actions in the loop strip', () => {
    ProjectStore.dispatch(AddTrack('midi', 'Pads', { trackId: 'pads', channelId: 'c' }))
    for (const id of ['a', 'b']) ProjectStore.dispatch(AddClip('pads', { id, type: 'midi', loop: true, name: id, startBeat: 0, duration: 8, notes: [] }))
    const selectPattern = vi.fn()
    mount({ getPatternTrack: () => ProjectStore.getState().tracks[0], selectPattern })
    const picker = root.querySelector('.pads-header .pattern-controls select')
    picker.value = 'b'; picker.dispatchEvent(new Event('change'))
    expect(selectPattern).toHaveBeenCalledWith('pads', 'b')
    expect(picker.title).toContain('Queued')
    expect(root.querySelector('.pads-header [data-action="arrange"]')).not.toBeNull()
  })
  it('renders 16 pad twins, pad 1 bottom-left and 13-16 on top, labelled from the kit', () => {
    mount()
    const order = [...root.querySelectorAll('.pads-pad')].map(el => Number(el.dataset.pad) + 1)
    expect(order).toEqual([13, 14, 15, 16, 9, 10, 11, 12, 5, 6, 7, 8, 1, 2, 3, 4])
    expect(pad(0).querySelector('.pads-pad-name').textContent).toBe('BD')
    expect(pad(0).getAttribute('aria-label')).toBe('Pad 1 BD')
  })

  it('pointerdown triggers the right note at a velocity', () => {
    mount()
    pad(2).dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
    expect(triggerPad).toHaveBeenCalledWith(38, expect.any(Number))
  })

  it('settings controls dispatch SetPadsSettings', () => {
    mount()
    const change = (el, v) => {
      el.value = String(v)
      if (el.type === 'range') el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }
    change(root.querySelector('.pads-bars'), 4)
    change(root.querySelector('.pads-countin'), 2)
    change(root.querySelector('.pads-snap'), '1/8')
    root.querySelector('.pads-metro').click()
    expect(settings()).toMatchObject({ loopBars: 4, countInBars: 2, snapGrid: 0.5, metronome: false })
    expect(root.querySelector('.pads-groove')).toBeNull()   // the knob twins replace the phase-2 sliders
    expect(root.querySelector('.pads-strength')).toBeNull()
    expect(root.querySelector('.pads-perf .pads-snap')).not.toBeNull()
  })

  it('Layer toggles aria-pressed and reports; Undo calls back', () => {
    const onLayerChange = vi.fn(), onUndo = vi.fn()
    mount({ onLayerChange, onUndo })
    const layer = root.querySelector('.pads-layer')
    layer.click()
    expect(layer.getAttribute('aria-pressed')).toBe('true')
    expect(view.layerOn()).toBe(true)
    expect(onLayerChange).toHaveBeenCalledWith(true)
    root.querySelector('.pads-undo').click()
    expect(onUndo).toHaveBeenCalled()
  })

  it('Wipe is hold-to-use (pointer and keyboard) and remembers touched pads', () => {
    mount()
    const wipe = root.querySelector('.pads-wipe')
    wipe.dispatchEvent(new Event('pointerdown'))
    expect(view.isWiping()).toBe(true)
    expect(view.wipePitches()).toBeNull()
    view.flashPad(38, 100)
    expect([...view.wipePitches()]).toEqual([38])
    wipe.dispatchEvent(new Event('pointerup'))
    expect(view.isWiping()).toBe(false)
    expect(view.wipePitches()).toBeNull()
    wipe.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }))
    expect(view.isWiping()).toBe(true)
    wipe.dispatchEvent(new KeyboardEvent('keyup', { key: ' ' }))
    expect(view.isWiping()).toBe(false)
  })

  it('flashPad sets velocity-scaled state that clears', () => {
    mount()
    view.flashPad(36, 127)
    expect(pad(0).style.getPropertyValue('--flash')).toBe('1')
    expect(pad(0).dataset.flash).toBe('on')
    vi.advanceTimersByTime(200)
    expect(pad(0).dataset.flash).toBeUndefined()
    expect(pad(0).style.getPropertyValue('--flash')).toBe('0')
  })

  it('destroy empties the container and unsubscribes from the store', () => {
    mount()
    view.destroy()
    expect(root.innerHTML).toBe('')
    // would throw on the emptied DOM if the subscription were still live
    expect(() => ProjectStore.dispatch({ label: 'x', execute: s => s, undo: s => s })).not.toThrow()
  })

  it('Enter/Space on a focused pad triggers it and does not reach the global handler', () => {
    mount()
    const seen = vi.fn()
    document.addEventListener('keydown', seen)
    for (const key of ['Enter', ' ']) {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      pad(1).dispatchEvent(e)
      expect(e.defaultPrevented).toBe(true)
    }
    document.removeEventListener('keydown', seen)
    expect(seen).not.toHaveBeenCalled()
    expect(triggerPad).toHaveBeenCalledTimes(2)
    expect(triggerPad).toHaveBeenCalledWith(37, 100)
  })

  it('Undo button disabled state follows canUndo', () => {
    let can = false
    mount({ canUndo: () => can })
    const undo = root.querySelector('.pads-undo')
    expect(undo.disabled).toBe(true)
    can = true
    ProjectStore.reset()
    expect(undo.disabled).toBe(false)
  })

  it('knob twins: drag, wheel and arrows call onKnob; turnKnob pulses', () => {
    const onKnob = vi.fn()
    mount({ onKnob })
    expect(root.querySelectorAll('.pads-knob')).toHaveLength(8)
    const k = root.querySelector('.pads-knob[data-knob="2"]')
    k.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }))
    k.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
    k.dispatchEvent(new WheelEvent('wheel', { deltaY: -10, cancelable: true }))
    expect(onKnob.mock.calls).toEqual([[2, 1], [2, -1], [2, 1]])
    const down = new Event('pointerdown'); down.clientY = 100
    const move = new Event('pointermove'); move.clientY = 84
    k.dispatchEvent(down); k.dispatchEvent(move)
    expect(onKnob).toHaveBeenLastCalledWith(2, 2)
    view.turnKnob(2)
    expect(k.dataset.pulse).toBe('on')
    vi.advanceTimersByTime(200)
    expect(k.dataset.pulse).toBeUndefined()
  })

  it('knob readouts follow settings and bpm', () => {
    mount({ getBpm: () => 133 })
    const out = i => root.querySelector(`.pads-knob[data-knob="${i}"] .pads-knob-out`).textContent
    expect([out(0), out(1), out(7), out(2)]).toEqual(['50%', '1/16', '133', '0 st'])
    ProjectStore.dispatch(SetPadsSettings({ groove: 0.62, repeatRate: '1/8' }))
    expect([out(0), out(1)]).toEqual(['62%', '1/8'])
  })

  it('bank tabs relabel pads and emit banked notes; flashPad in another bank switches', () => {
    mount({ getKit: () => ({ slots: { 52: { voice: 'sd', params: {} } } }) })
    expect(pad(0).querySelector('.pads-pad-name').textContent).toBe('empty')
    expect(pad(0).hasAttribute('data-empty')).toBe(true)
    expect(pad(0).hasAttribute('aria-disabled')).toBe(false)   // clickable: an empty pad opens Assign
    root.querySelectorAll('.pads-bank')[1].click()
    expect(pad(0).querySelector('.pads-pad-name').textContent).toBe('SD')
    pad(0).dispatchEvent(new Event('pointerdown', { cancelable: true }))
    expect(triggerPad).toHaveBeenCalledWith(52, expect.any(Number))
    view.flashPad(36 + 48, 100)
    expect(root.querySelectorAll('.pads-bank')[3].getAttribute('aria-pressed')).toBe('true')
    expect(view.selectedNote()).toBe(84)
  })

  it('Full, Ladder and rate controls dispatch settings', () => {
    mount()
    root.querySelector('.pads-full').click()
    const ladder = root.querySelector('.pads-ladder')
    ladder.value = 'decay'; ladder.dispatchEvent(new Event('change', { bubbles: true }))
    const rate = root.querySelector('.pads-rate')
    rate.value = '1/8T'; rate.dispatchEvent(new Event('change', { bubbles: true }))
    expect(settings()).toMatchObject({ full: true, ladder: 'decay', repeatRate: '1/8T' })
    ladder.value = ''; ladder.dispatchEvent(new Event('change', { bubbles: true }))
    expect(settings().ladder).toBeNull()
  })

  it('Repeat and Overlay are hold buttons reporting onAction; Learn reports', () => {
    const onAction = vi.fn()
    mount({ onAction })
    for (const [cls, action] of [['.pads-repeat', 'repeat'], ['.pads-overlay', 'overlay']]) {
      const b = root.querySelector(cls)
      b.dispatchEvent(new Event('pointerdown')); b.dispatchEvent(new Event('pointerup'))
      expect(onAction).toHaveBeenCalledWith(action, { pressed: true })
      expect(onAction).toHaveBeenCalledWith(action, { pressed: false })
    }
    root.querySelector('.pads-learn').click()
    expect(onAction).toHaveBeenCalledWith('learn', {})
  })

  it('overlay: pads become a menu and do not sound (MUTE, BANK, RATE, LADDER)', () => {
    mount()
    view.setActive(true)
    const over = held => root.querySelector('.pads-overlay').dispatchEvent(new Event(held ? 'pointerdown' : 'pointerup'))
    const menu = root.querySelector('.pads-overlay-menu')
    const pick = n => pad(n).dispatchEvent(new Event('pointerdown', { cancelable: true }))
    over(true)
    pick(2); pick(2) // mute then unmute note 38
    pick(3)
    expect(settings().muted).toEqual([39])
    expect(pad(3).hasAttribute('data-muted')).toBe(true)
    menu.value = 'BANK'; menu.dispatchEvent(new Event('change'))
    expect(pad(1).querySelector('.pads-pad-name').textContent).toBe('B')
    pick(2)
    expect(root.querySelectorAll('.pads-bank')[2].getAttribute('aria-pressed')).toBe('true')
    menu.value = 'RATE'; menu.dispatchEvent(new Event('change'))
    pick(2)
    expect(settings().repeatRate).toBe('1/8T')
    menu.value = 'LADDER'; menu.dispatchEvent(new Event('change'))
    pick(1)
    expect(settings().ladder).toBe('tune')
    pick(1)
    expect(settings().ladder).toBeNull()
    expect(triggerPad).not.toHaveBeenCalled()
    over(false)
    root.querySelectorAll('.pads-bank')[0].click()   // bank C is empty in the default kit; empty pads open Assign
    pick(2)
    expect(triggerPad).toHaveBeenCalledTimes(1)
  })

  it('keyboard fallbacks G/H/O/L; ignored in form controls and when inactive', () => {
    const onAction = vi.fn()
    mount({ onAction })
    const key = (k, type = 'keydown') => document.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true }))
    key('h')
    expect(settings().full).toBe(false) // inactive
    view.setActive(true)
    key('h')
    expect(settings().full).toBe(true)
    key('g'); key('g', 'keyup')
    expect(onAction.mock.calls).toEqual([['repeat', { pressed: true }], ['repeat', { pressed: false }]])
    key('o'); expect(view.overlayActive()).toBe(true); key('o', 'keyup'); expect(view.overlayActive()).toBe(false)
    key('l'); expect(settings().ladder).toBe('velocity')
    key('l'); key('l'); key('l'); expect(settings().ladder).toBe('filter')
    key('l'); expect(settings().ladder).toBeNull()
    root.querySelector('.pads-rate').focus()
    key('h')
    expect(settings().full).toBe(true)
  })

  it('Shift + hover shows help for the control role, incl. the repeat note', () => {
    mount()
    const tip = root.querySelector('.pads-help')
    const rep = root.querySelector('.pads-repeat')
    rep.dispatchEvent(new Event('pointerover', { bubbles: true }))
    expect(tip.hidden).toBe(true)
    const e = new Event('pointerover', { bubbles: true }); e.shiftKey = true
    rep.dispatchEvent(e)
    expect(tip.hidden).toBe(false)
    expect(tip.textContent).toContain('Note Repeat off')
    rep.dispatchEvent(new Event('pointerout', { bubbles: true }))
    expect(tip.hidden).toBe(true)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }))
    root.querySelector('.pads-ladder').dispatchEvent(new Event('pointerover', { bubbles: true }))
    expect(tip.textContent).toContain('Now: off')
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift' }))
    expect(tip.hidden).toBe(true)
  })

  it('pickPad picks the overlay item like a tap (hardware pads under Overlay)', () => {
    mount()
    view.pressControl('overlay', true)
    view.pickPad(2)
    expect(settings().muted).toEqual([38])
    expect(triggerPad).not.toHaveBeenCalled()
    view.pickPad(null)
    expect(settings().muted).toEqual([38])
  })

  it('on-screen pad release (pointerup/leave) and PC key release report the matching note, once', () => {
    const releasePad = vi.fn()
    mount({ releasePad })
    view.setActive(true)
    pad(1).dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
    pad(1).dispatchEvent(new Event('pointerup', { bubbles: true }))
    pad(1).dispatchEvent(new Event('pointerleave', { bubbles: true }))
    expect(releasePad.mock.calls).toEqual([[37]])
    view.trigger(4, 'keyq')
    view.setBank(1)   // bank change between press and release: release still names the pressed note
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Q', bubbles: true }))
    expect(releasePad.mock.calls).toEqual([[37], [40]])
    view.pressControl('overlay', true)
    view.trigger(0, 'keyz')
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'z', bubbles: true }))
    expect(releasePad).toHaveBeenCalledTimes(2)   // an overlay pick never sounded, so nothing to release
  })

  it('G/H/O/L keydown is ignored while a dialog is open; keyup still ends a hold', () => {
    const onAction = vi.fn()
    mount({ onAction })
    view.setActive(true)
    const key = (k, type = 'keydown') => document.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true }))
    key('g')
    const dlg = document.createElement('dialog')
    dlg.setAttribute('open', '')
    document.body.append(dlg)
    key('h'); key('o')
    expect(settings().full).toBe(false)
    expect(view.overlayActive()).toBe(false)
    key('g', 'keyup')
    dlg.remove()
    expect(onAction.mock.calls).toEqual([['repeat', { pressed: true }], ['repeat', { pressed: false }]])
  })

  it('a store change repaints pads and strip only when what they draw changed', () => {
    mount()
    const kit = vi.spyOn(view, 'refreshKit')
    ProjectStore.dispatch(SetPadsSettings({ metronome: true }))
    ProjectStore.dispatch(SetPadsSettings({ snapGrid: 0.5 }))
    expect(kit).not.toHaveBeenCalled()
    ProjectStore.dispatch(SetPadsSettings({ muted: [36] }))
    expect(kit).toHaveBeenCalledTimes(1)
    ProjectStore.dispatch(SetPadsSettings({ ladder: 'tune' }))
    expect(kit).toHaveBeenCalledTimes(2)
  })
  it('lesson setters: bias needle, next target, bank gating, clear', () => {
    mount()
    const bias = root.querySelector('.pads-bias')
    expect(bias.hidden).toBe(true)
    view.setBias(12)
    expect(bias.hidden).toBe(false)
    expect(bias.querySelector('.pads-bias-text').textContent).toBe('+12 ms late')
    expect(bias.getAttribute('aria-label')).toContain('+12 ms late')
    view.setBias(-8)
    expect(bias.querySelector('.pads-bias-text').textContent).toBe('-8 ms early')
    view.setBias(1)
    expect(bias.querySelector('.pads-bias-text').textContent).toBe('on time')
    view.setNextTarget(3)
    expect(pad(3).dataset.target).toBe('on')
    view.setNextTarget(5)
    expect(pad(3).dataset.target).toBeUndefined()
    expect(pad(5).dataset.target).toBe('on')
    view.setBank(1)
    expect(pad(5).dataset.target).toBeUndefined()
    view.setBank(0)
    expect(pad(5).dataset.target).toBe('on')
    view.setLesson({ targets: [], bars: 1 })
    view.setLesson(null)
    expect(bias.hidden).toBe(true)
    expect(pad(5).dataset.target).toBeUndefined()
  })

  it('LESSONS button calls onAction(lessons)', () => {
    const onAction = vi.fn()
    mount({ onAction })
    root.querySelector('.pads-lessons').click()
    expect(onAction).toHaveBeenCalledWith('lessons', {})
  })

  it('keys still work with a non-modal dialog open, blocked by a plain one', () => {
    mount()
    view.setActive(true)
    const key = k => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))
    const dlg = document.createElement('dialog')
    dlg.setAttribute('open', '')
    dlg.setAttribute('data-nonmodal', '')
    document.body.append(dlg)
    key('h')
    expect(settings().full).toBe(true)
    dlg.removeAttribute('data-nonmodal')
    key('h')
    expect(settings().full).toBe(true)
    dlg.remove()
  })


  describe('file drops', () => {
    const file = { name: 'loop.wav' }
    const drop = (el, files = [file]) => {
      const ev = new Event('drop', { bubbles: true, cancelable: true })
      ev.dataTransfer = { files, types: ['Files'] }
      el.dispatchEvent(ev)
    }
    const dragover = el => {
      const ev = new Event('dragover', { bubbles: true, cancelable: true })
      ev.dataTransfer = { types: ['Files'] }
      el.dispatchEvent(ev)
      return ev
    }

    it('a pad drop passes the pad and its banked note; dragover marks it as a target', () => {
      const onDropFile = vi.fn()
      mount({ onDropFile })
      const ev = dragover(pad(3))
      expect(ev.defaultPrevented).toBe(true)
      expect(pad(3).dataset.drop).toBe('on')
      drop(pad(3))
      expect(pad(3).dataset.drop).toBeUndefined()
      expect(onDropFile).toHaveBeenCalledWith(file, { pad: 3, note: 39, count: 1 })
      view.setBank(1)
      drop(pad(3))
      expect(onDropFile).toHaveBeenLastCalledWith(file, { pad: 3, note: 55, count: 1 })
    })

    it('strip and grid drops pass pad null; the pad does not also fire', () => {
      const onDropFile = vi.fn()
      mount({ onDropFile })
      drop(root.querySelector('.pads-strip'))
      drop(root.querySelector('.pads-grid'))
      expect(onDropFile.mock.calls).toEqual([[file, { pad: null, note: null, count: 1 }], [file, { pad: null, note: null, count: 1 }]])
    })

    it('multiple files: first is used and the count is reported', () => {
      const onDropFile = vi.fn()
      mount({ onDropFile })
      drop(pad(0), [file, { name: 'b.wav' }])
      expect(onDropFile).toHaveBeenCalledWith(file, { pad: 0, note: 36, count: 2 })
    })

    it('dragleave into a child keeps the outline; document-level file drag is cancelled until destroy', () => {
      mount({})
      const grid = root.querySelector('.pads-grid')
      dragover(grid)
      const leave = new Event('dragleave', { bubbles: true })
      leave.relatedTarget = pad(0)
      grid.dispatchEvent(leave)
      expect(grid.dataset.drop).toBe('on')
      const ev = dragover(document.body)
      expect(ev.defaultPrevented).toBe(true)
      const plain = new Event('dragover', { bubbles: true, cancelable: true })
      plain.dataTransfer = { types: ['text/plain'] }
      document.body.dispatchEvent(plain)
      expect(plain.defaultPrevented).toBe(false)
      view.destroy()
      expect(dragover(document.body).defaultPrevented).toBe(false)
    })

    it('a drop with no file does nothing', () => {
      const onDropFile = vi.fn()
      mount({ onDropFile })
      drop(pad(0), [])
      expect(onDropFile).not.toHaveBeenCalled()
    })

    it('SLICE... opens the picker and forwards the chosen file with pad null', () => {
      const onDropFile = vi.fn()
      mount({ onDropFile })
      const input = root.querySelector('.pads-file')
      const click = vi.spyOn(input, 'click')
      root.querySelector('.pads-slice').click()
      expect(click).toHaveBeenCalled()
      Object.defineProperty(input, 'files', { value: [file], configurable: true })
      input.dispatchEvent(new Event('change'))
      expect(onDropFile).toHaveBeenCalledWith(file, { pad: null, note: null })
    })

    it('sample pads are labelled from the slot and repaint when the sample changes', () => {
      let slot = { voice: 'sample', sampleId: 'smp-1', name: 'amen break', start: 0, end: 1 }
      const kit = { slots: { ...KITS['default-909'].slots, 36: slot } }
      mount({ getKit: () => kit })
      expect(pad(0).querySelector('.pads-pad-name').textContent).toBe('amen bre')
      expect(pad(0).dataset.sample).toBe('1')
      slot = { ...slot, sampleId: 'smp-2', name: 'other' }
      kit.slots[36] = slot
      view.sync()
      expect(pad(0).querySelector('.pads-pad-name').textContent).toBe('other')
    })
  })

  describe('pad focus and the selected-pad panel', () => {
    const down = n => pad(n).dispatchEvent(new Event('pointerdown', { cancelable: true }))

    it('a click selects the pad (data-selected) and the knobs follow it', () => {
      mount()
      down(3)
      expect(view.selectedNote()).toBe(39)
      expect(pad(3).hasAttribute('data-selected')).toBe(true)
      expect(pad(0).hasAttribute('data-selected')).toBe(false)
      expect(root.querySelector('.pads-slot-name').textContent).toBe('A4 CP')
      expect(triggerPad).toHaveBeenCalledWith(39, expect.any(Number))
    })

    it('the marker shows only in the selected pad\'s bank', () => {
      mount()
      view.selectPad(40)
      root.querySelectorAll('.pads-bank')[1].click()
      expect([...root.querySelectorAll('.pads-pad[data-selected]')]).toHaveLength(0)
      root.querySelectorAll('.pads-bank')[0].click()
      expect(pad(4).hasAttribute('data-selected')).toBe(true)
    })

    it('an empty pad shows "empty" and a click opens Assign instead of playing', () => {
      const onAssign = vi.fn()
      mount({ onAssign, getKit: () => ({ slots: { 36: { voice: 'bd', params: {} } } }) })
      expect(pad(1).querySelector('.pads-pad-name').textContent).toBe('empty')
      down(1)
      expect(onAssign).toHaveBeenCalledWith(37)
      expect(triggerPad).not.toHaveBeenCalled()
      expect(view.selectedNote()).toBe(37)
    })

    it('ASSIGN / 909 / CLEAR report the selected note; COPY and SWAP take a second pad', () => {
      const onAssign = vi.fn(), onClear = vi.fn(), onCopy = vi.fn(), onSwap = vi.fn(), onSetVoice = vi.fn()
      mount({ onAssign, onClear, onCopy, onSwap, onSetVoice })
      down(2)
      root.querySelector('.pads-assign').click()
      expect(onAssign).toHaveBeenCalledWith(38)
      root.querySelector('.pads-clear').click()
      expect(onClear).toHaveBeenCalledWith(38)
      const voice = root.querySelector('.pads-slot-voice')
      voice.value = 'cp'; voice.dispatchEvent(new Event('change'))
      expect(onSetVoice).toHaveBeenCalledWith(38, 'cp')
      triggerPad.mockClear()
      root.querySelector('.pads-copy').click()
      expect(root.querySelector('.pads-copy').getAttribute('aria-pressed')).toBe('true')
      down(5)
      expect(onCopy).toHaveBeenCalledWith(38, 41)
      expect(triggerPad).not.toHaveBeenCalled()   // the target pick does not sound
      expect(view.selectedNote()).toBe(41)
      root.querySelector('.pads-swap').click()
      down(0)
      expect(onSwap).toHaveBeenCalledWith(41, 36)
      expect(root.querySelector('.pads-swap').getAttribute('aria-pressed')).toBe('false')
    })

    it('Delete clears the selected pad; Escape cancels a pending copy', () => {
      const onClear = vi.fn(), onCopy = vi.fn()
      mount({ onClear, onCopy })
      view.setActive(true)
      down(2)
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
      expect(onClear).toHaveBeenCalledWith(38)
      root.querySelector('.pads-copy').click()
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      down(4)
      expect(onCopy).not.toHaveBeenCalled()
    })

    it('SAMPLE… loads a file onto the selected pad', () => {
      const onDropFile = vi.fn()
      mount({ onDropFile })
      view.selectPad(53)
      const input = root.querySelector('.pads-file')
      vi.spyOn(input, 'click').mockImplementation(() => {})
      root.querySelector('.pads-slot-sample').click()
      const file = new File(['x'], 'hit.wav', { type: 'audio/wav' })
      Object.defineProperty(input, 'files', { value: [file], configurable: true })
      input.dispatchEvent(new Event('change'))
      expect(onDropFile).toHaveBeenCalledWith(file, { pad: 1, note: 53 })
    })

    it('an instrument slot repaints when its descriptor or pitch changes', () => {
      const kit = { slots: { 36: { voice: 'instrument', instrument: { type: 'palette', paletteKey: 'classic' }, note: 60, name: 'Lead' } } }
      mount({ getKit: () => kit })
      expect(pad(0).querySelector('.pads-pad-name').textContent).toBe('Lead')
      expect(pad(0).dataset.voice).toBe('instrument')
      const sig = view._viewSig()
      kit.slots[36] = { ...kit.slots[36], note: 64 }
      expect(view._viewSig()).not.toBe(sig)
    })
  })
})


it('maps pad position to velocity, clamped at its edges', () => {
  expect(padVelocity(10, 10, 100)).toBe(127)
  expect(padVelocity(110, 10, 100)).toBe(30)
  expect(padVelocity(60, 10, 100)).toBe(79)
  expect(padVelocity(-10, 10, 100)).toBe(127)
})


describe('kit controls', () => {
  it('opens kits and reports pan, gate and choke edits', () => {
    const onKit = vi.fn(), onPadSettings = vi.fn()
    mount({ onKit, onPadSettings })
    root.querySelector('.pads-kit').click()
    expect(onKit).toHaveBeenCalledOnce()
    for (const [selector, value] of [['.pads-pan', '-0.5'], ['.pads-gate', 'gate'], ['.pads-group', '3']]) {
      const el = root.querySelector(selector); el.value = value; el.dispatchEvent(new Event('change'))
    }
    expect(onPadSettings.mock.calls).toEqual([[36, { pan: -0.5 }], [36, { gate: true }], [36, { group: 3 }]])
  })
  it('keys mode keeps the selected sound and labels all pads as pitches', () => {
    mount()
    view.selectPad(38)
    root.querySelector('.pads-keys').click()
    expect(pad(0).querySelector('.pads-pad-name').textContent).toBe('C4')
    expect(pad(1).querySelector('.pads-pad-name').textContent).toBe('C\u266f4')
    expect(pad(1).getAttribute('aria-label')).toBe('Pad 2 C\u266f4')
    pad(5).dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
    expect(view.selectedNote()).toBe(38)
    expect(triggerPad).toHaveBeenCalledWith(41, expect.any(Number))
    view.flashPad(41, 100)
    expect(view.selectedNote()).toBe(38)
  })
  it('includes a sample’s tuning in chromatic labels', () => {
    mount({ getKit: () => ({ slots: { 36: { voice: 'sample', perf: { tuneSt: 3 } } } }) })
    root.querySelector('.pads-keys').click()
    expect(pad(0).querySelector('.pads-pad-name').textContent).toBe('D\u266f4')
  })
})

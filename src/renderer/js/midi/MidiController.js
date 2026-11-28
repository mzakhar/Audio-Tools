/**
 * MidiController.js
 * Wraps the Web MIDI API: device enumeration, input selection,
 * and live note routing (fires CustomEvents on document).
 * Every enabled input is open at once; curve, note map and held-note state
 * are per device.
 */
import { parseMidiMessage } from './midi-message.js'
import { keyOf } from './device-group.js'
import { applyVelocityCurve, curveForDevice } from '../pads/velocity-curve.js'

const MidiController = {
  _access: null,
  _inputs: new Map(), // input id -> { port, key, name, curve, noteMap, mappedHeld }
  _sysex: false,      // granted SysEx; the SMC-PAD LED link needs it
  onSysex: null,      // (bytes, deviceKey) => void, SysEx replies from any open input

  // ── Access ──────────────────────────────────────────────────────────────────

  /**
   * Request MIDI access on an explicit user gesture.
   * Returns { granted: boolean, inputs: [{id, name}], error: string|null }.
   */
  async requestAccess() {
    if (!navigator.requestMIDIAccess) {
      return { granted: false, inputs: [], error: 'Web MIDI API is not supported in this browser.' }
    }
    try {
      // SysEx (approved 2026-11-26) drives the SMC-PAD pad colours. A refusal
      // must not cost the notes, so fall back to plain access.
      try {
        this._access = await navigator.requestMIDIAccess({ sysex: true })
        this._sysex = true
      } catch (err) {
        this._access = await navigator.requestMIDIAccess({ sysex: false })
        this._sysex = false
      }
      this._access.onstatechange = () => {
        document.dispatchEvent(new CustomEvent('midi-device-change', {
          detail: { inputs: this.getInputs() }
        }))
      }
      return { granted: true, inputs: this.getInputs(), error: null }
    } catch (err) {
      return { granted: false, inputs: [], error: err.message || 'MIDI access denied.' }
    }
  },

  /** Returns array of available MIDI inputs: [{ id, name }] */
  getInputs() {
    if (!this._access) return []
    const inputs = []
    this._access.inputs.forEach(input => inputs.push({ id: input.id, name: input.name }))
    return inputs
  },

  /**
   * Open exactly these input ids (all at once); close the rest. Entries that stay
   * open keep their note map. Two ids of one device group open once (first wins).
   */
  setEnabledInputs(ids) {
    const next = new Map()
    const seen = new Set()
    for (const id of this._access ? ids : []) {
      if (next.has(id)) continue
      const port = this._access.inputs.get(id)
      if (!port) continue
      const key = keyOf(port.name)
      if (seen.has(key)) continue
      seen.add(key)
      const prev = this._inputs.get(id)
      // A replug gives a new MIDIInput object under the same id: rebuild, keep nothing stale.
      next.set(id, prev?.port === port ? prev : {
        port, key, name: port.name, curve: curveForDevice(port.name), noteMap: null, mappedHeld: new Map()
      })
    }
    for (const [id, entry] of this._inputs) if (next.get(id) !== entry) entry.port.onmidimessage = null
    this._inputs = next
    for (const entry of next.values()) entry.port.onmidimessage = e => this._onMidiMessage(entry, e)
  },

  /** Single-input shorthand ('' to deselect). */
  selectInput(id) { this.setEnabledInputs(id ? [id] : []) },

  /** Open inputs: [{ id, key, name }] */
  enabledInputs() {
    return [...this._inputs].map(([id, e]) => ({ id, key: e.key, name: e.name }))
  },

  isGranted() { return this._access !== null },

  _entry(deviceKey) {
    for (const e of this._inputs.values()) if (e.key === deviceKey) return e
    return null
  },

  /** The out port named like that device's input, or null without SysEx. */
  outputFor(deviceKey) {
    const entry = this._entry(deviceKey)
    if (!this._sysex || !entry || !this._access.outputs) return null
    for (const output of this._access.outputs.values()) if (output.name === entry.name) return output
    return null
  },

  /** Translate that device's notes before anything sees them; null for none. */
  setNoteMap(deviceKey, map) {
    const entry = this._entry(deviceKey)
    if (entry) entry.noteMap = map
  },

  // ── Internal ─────────────────────────────────────────────────────────────────

  _onMidiMessage(entry, e) {
    if (e.data[0] === 0xf0) { this.onSysex?.(e.data, entry.key); return }
    let parsed = parseMidiMessage(e.data)
    if (!parsed) return
    if (parsed.kind === 'note-on') {
      const pitch = entry.noteMap?.get(parsed.pitch) ?? parsed.pitch
      entry.mappedHeld.set(parsed.pitch, pitch)
      parsed = { ...parsed, pitch }
    } else if (parsed.kind === 'note-off') {
      const pitch = entry.mappedHeld.get(parsed.pitch) ?? parsed.pitch
      entry.mappedHeld.delete(parsed.pitch)
      parsed = { ...parsed, pitch }
    }
    // A device property, so recordings keep what was heard. 0 = hit dropped.
    if (parsed.kind === 'note-on') {
      const velocity = applyVelocityCurve(parsed.velocity, entry.curve)
      if (!velocity) return
      parsed = { ...parsed, velocity }
    }

    document.dispatchEvent(new CustomEvent('midi-event', { detail: { ...parsed, time: e.timeStamp, device: entry.name, deviceKey: entry.key } }))

    if (parsed.kind === 'note-on') {
      const { pitch, velocity } = parsed
      document.dispatchEvent(new CustomEvent('midi-note-on', { detail: { pitch, velocity } }))
      return
    }

    if (parsed.kind === 'note-off') {
      const { pitch } = parsed
      document.dispatchEvent(new CustomEvent('midi-note-off', { detail: { pitch } }))
    }
  }
}

export default MidiController

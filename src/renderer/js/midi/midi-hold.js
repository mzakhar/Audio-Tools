/**
 * midi-hold.js
 * Sustain pedal (CC64), per device + MIDI channel, as a pure reducer.
 * While a channel is held, note-offs on it are deferred and flushed in
 * order when the pedal lifts. A note-on for an already-deferred pitch
 * emits its note-off first, then the note-on (retrigger, not orphan).
 * Everything else passes through unchanged.
 * State is keyed deviceKey + channel so two controllers on one channel stay
 * independent; flushed note-offs keep deviceKey/device so they route like the
 * note-on did. An absent deviceKey is the empty string.
 */

const EMPTY_STATE = { held: new Map(), deferred: new Map() }

const keyOf = e => `${e.deviceKey ?? ''}|${e.channel}`

/** Forget one device's pedal + deferred note-offs (it unplugged); others untouched. */
export function dropDeviceHold(state, deviceKey) {
  const prefix = `${deviceKey}|`
  const keep = map => new Map([...map].filter(([k]) => !k.startsWith(prefix)))
  return { held: keep(state.held), deferred: keep(state.deferred) }
}

export function holdReducer(state = EMPTY_STATE, event) {
  const k = keyOf(event)
  const off = pitch => ({ kind: 'note-off', channel: event.channel, pitch, deviceKey: event.deviceKey, device: event.device })
  // ponytail: clone Maps only on branches that actually write; the common
  // pass-through path (e.g. dense aftertouch while a pad is held) returns the
  // same state object instead of allocating two Maps per message.
  if (event.kind === 'cc' && event.controller === 64) {
    const held = new Map(state.held)
    if (event.value >= 64) {
      held.set(k, true)
      return { state: { held, deferred: state.deferred }, emit: [] }
    }
    held.delete(k)
    const deferred = new Map(state.deferred)
    const pitches = deferred.get(k) || []
    deferred.delete(k)
    return { state: { held, deferred }, emit: pitches.map(off) }
  }

  if (event.kind === 'note-off' && state.held.get(k)) {
    const deferred = new Map(state.deferred)
    const pitches = deferred.get(k) || []
    deferred.set(k, [...pitches, event.pitch])
    return { state: { held: state.held, deferred }, emit: [] }
  }

  if (event.kind === 'note-on' && state.held.get(k)) {
    const pitches = state.deferred.get(k) || []
    if (pitches.includes(event.pitch)) {
      const deferred = new Map(state.deferred)
      deferred.set(k, pitches.filter(pitch => pitch !== event.pitch))
      return { state: { held: state.held, deferred }, emit: [off(event.pitch), event] }
    }
  }

  return { state, emit: [event] }
}

// midi-routing.js — pure channel → track routing.
// Layering (rule 1) and omni fallback (rule 2) both intentional; see
// specs/midi-bridge.md Phase 2.

/**
 * `device` (deviceKey) is optional. Undefined = synthetic event (on-screen keys,
 * pads view): no device filtering. Otherwise tracks bound to another device
 * (track.midiDevice) are dropped first, then the rules below run on the rest.
 * A track bound to this device with no channel (omni) claims EVERY channel of
 * that device, so a pad controller's track is not also fed by the keyboard.
 */
export function routeChannel(tracks, channel, armedTrackId, device) {
  if (device !== undefined) tracks = tracks.filter(t => !t.midiDevice || t.midiDevice === device)
  const claimsAll = t => device !== undefined && !!t.midiDevice && (t.midiChannel ?? null) === null
  const declared = tracks.filter(t => (t.midiChannel ?? null) === channel || claimsAll(t)).map(t => t.id)
  if (declared.length) return declared
  const anyDeclared = tracks.some(t => (t.midiChannel ?? null) !== null)
  if (anyDeclared) return []
  const armed = tracks.find(track => track.id === armedTrackId)
  if (armed) return [armed.id]
  // A new project commonly has exactly one Omni MIDI track. It must be
  // playable before a user discovers track arming or channel assignment.
  const omni = tracks.filter(track => (track.midiChannel ?? null) === null)
  if (omni.length === 1) return [omni[0].id]
  return []
}

/**
 * routeChannel plus the pad default: a pad controller's pad-channel note goes to
 * the first kit track unless a track explicitly claims it (bound to that device,
 * or declaring the pad channel itself).
 */
export function routeMidiEvent(tracks, { channel, deviceKey, armedTrackId, isPadNote, padChannel = 9, padsTrackId = null }) {
  if (isPadNote && !tracks.some(t => (deviceKey !== undefined && t.midiDevice === deviceKey) || t.midiChannel === padChannel)) {
    const kitId = (padsTrackId && tracks.some(t => t.id === padsTrackId) ? padsTrackId : null) ?? padsDefaultTrack(tracks)
    if (kitId) return [kitId]
  }
  return routeChannel(tracks, channel, armedTrackId, deviceKey)
}

/**
 * Pad controller default target: the first kit track, unless the caller found
 * an explicit midiDevice binding. Returns an id or null. Single seam so it can
 * be repointed at a dedicated pads track.
 */
export function padsDefaultTrack(tracks) {
  return tracks.find(t => t.instrument?.type === 'kit')?.id ?? null
}

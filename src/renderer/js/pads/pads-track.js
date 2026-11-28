// pads-track.js — PURE: which track the Pads view plays. Independent of the
// armed track, so the keyboard keeps its synth while the pads play the kit.

const isKitTrack = track => track?.type === 'midi' && track.instrument?.type === 'kit'

/** savedId if it still names a kit MIDI track, else the first kit track, else null. */
export function resolvePadsTrackId(tracks = [], savedId) {
  const saved = savedId && tracks.find(track => track.id === savedId)
  if (isKitTrack(saved)) return saved.id
  return tracks.find(isKitTrack)?.id ?? null
}

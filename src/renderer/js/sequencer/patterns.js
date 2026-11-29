// Patterns are looping MIDI clips; a missing or stale selection uses the first.
export const listPatterns = track => (track?.clips ?? []).filter(clip => clip.type === 'midi' && clip.loop === true)

export function activePattern(track) {
  const patterns = listPatterns(track)
  return patterns.find(clip => clip.id === track?.activePatternId) ?? patterns[0] ?? null
}

export function nextPatternName(track) {
  const names = new Set(listPatterns(track).map(clip => clip.name))
  let number = 2
  while (names.has(`Pattern ${number}`)) number++
  return `Pattern ${number}`
}

export function arrangementCopy(track, pattern, beatsPerBar, id) {
  const end = Math.max(0, ...(track?.clips ?? []).filter(c => !(c.type === 'midi' && c.loop)).map(c => (c.startBeat ?? 0) + (c.duration ?? 0)))
  return { ...pattern, id, loop: false, startBeat: Math.ceil(end / beatsPerBar) * beatsPerBar,
    notes: (pattern.notes ?? []).filter(note => note.startBeat >= 0 && note.startBeat < pattern.duration).map(note => ({ ...note })) }
}

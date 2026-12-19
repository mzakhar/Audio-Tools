const STEP_BEATS = { '1/8': 0.5, '1/16': 0.25, '1/32': 0.125 }
const PITCH_CLASS = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
const DRUMS = {
  kick: 36, bd: 36, rim: 37, rs: 37, snare: 38, sd: 38, clap: 39, cp: 39,
  lowtom: 41, lt: 41, hat: 42, ch: 42, closedhat: 42, midtom: 45, mt: 45,
  openhat: 46, oh: 46, hitom: 48, ht: 48, crash: 49, cr: 49, ride: 51, rd: 51
}

function readRow(row) {
  if (typeof row !== 'string') throw new Error('Each step row must be a string')
  const cells = row.replace(/[\s|]/g, '')
  const hits = []
  let previous
  for (let step = 0; step < cells.length; step++) {
    const cell = cells[step]
    if (cell === 'x' || cell === 'X') {
      previous = { step, accent: cell === 'X', length: 1 }
      hits.push(previous)
    } else if (cell === '-') {
      if (previous) previous.length++
    } else if (cell === '.') {
      previous = undefined
    } else {
      throw new Error(`Invalid step "${cell}" at step ${step + 1}`)
    }
  }
  return { hits, size: cells.length }
}

export const parseSteps = row => readRow(row).hits

export function rowNote(key, { kit = false } = {}) {
  const row = String(key).trim()
  const alias = row.toLowerCase()
  if (kit && Object.hasOwn(DRUMS, alias)) return DRUMS[alias]

  let pitch = /^\d+$/.test(row) ? Number(row) : NaN
  const match = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(row)
  if (match) {
    const [, name, accidental, octave] = match
    pitch = (Number(octave) + 1) * 12 + PITCH_CLASS[name.toUpperCase()]
    if (accidental === '#') pitch++
    if (accidental === 'b') pitch--
  }
  if (pitch >= 0 && pitch <= 127) return pitch
  throw new Error(`Unknown MIDI row "${row}"`)
}

export function barLength(bars, beatsPerBar) {
  if (!Number.isSafeInteger(bars) || bars < 1) throw new Error('bars must be a positive integer')
  if (!Number.isSafeInteger(beatsPerBar) || beatsPerBar < 1) throw new Error('beats per bar must be a positive integer')
  const length = bars * beatsPerBar
  if (!Number.isSafeInteger(length)) throw new Error('bar length is too large')
  return length
}

export function stepsToNotes(rows, { resolution = '1/16', bars = 1, beatsPerBar = 4, kit = false } = {}) {
  if (!Object.hasOwn(STEP_BEATS, resolution)) throw new Error(`Unknown step resolution "${resolution}"`)
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw new Error('steps must be an object of MIDI rows')
  const stepBeats = STEP_BEATS[resolution]
  const steps = barLength(bars, beatsPerBar) / stepBeats
  if (!Number.isSafeInteger(steps)) throw new Error('step count is too large')
  const notes = []
  for (const [key, row] of Object.entries(rows)) {
    const pitch = rowNote(key, { kit })
    const { hits, size } = readRow(row)
    if (!hits.length) continue
    for (let base = 0; base < steps; base += size) {
      for (const { step, accent, length } of hits) {
        const start = base + step
        if (start >= steps) break
        notes.push({ pitch, startBeat: start * stepBeats, duration: Math.min(length, steps - start) * stepBeats, velocity: accent ? 1 : 0.8 })
      }
    }
  }
  return notes.sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch)
}

export function layoutArrangement(sections, { beatsPerBar = 4 } = {}) {
  if (!Array.isArray(sections)) throw new Error('sections must be an array')
  let startBeat = 0
  const placements = []
  for (const { bars, patterns } of sections) {
    const duration = barLength(bars, beatsPerBar)
    if (!patterns || typeof patterns !== 'object' || Array.isArray(patterns)) throw new Error('section patterns must be an object')
    for (const [trackId, patternName] of Object.entries(patterns)) {
      if (typeof patternName !== 'string' || !patternName) throw new Error(`Pattern name is required for "${trackId}"`)
      placements.push({ trackId, patternName, startBeat, bars })
    }
    startBeat += duration
  }
  return placements
}

export function resolveTrack(tracks, ref) {
  const byId = tracks.find(track => track.id === ref)
  if (byId) return byId
  const byName = tracks.filter(track => track.name === ref)
  if (byName.length > 1) throw new Error(`Multiple tracks are named "${ref}". Use a track ID.`)
  if (byName.length) return byName[0]
  throw new Error(`Unknown track "${ref}"`)
}

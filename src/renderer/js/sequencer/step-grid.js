// step-grid.js — PURE step-sequencer maths over a MIDI clip's notes.
// No DOM, no store, no audio: sequencer-view.js is the shell around it.
import { slotLabel } from '../pads/kit.js'
import { loopClipOf } from '../pads/pads-session.js'

export const RESOLUTIONS = { '1/8': 0.5, '1/16': 0.25, '1/32': 0.125 }
export const LENGTH_BARS = [1, 2, 4, 8]
export const KIT_BANKS = ['A', 'B', 'C', 'D']
export const FIRST_PAD_NOTE = 36
export const DEFAULT_VELOCITY = 0.8

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
export const pitchName = midi => NOTE_NAMES[midi % 12] + (Math.floor(midi / 12) - 1)

/** Beats per step for a resolution key; unknown keys fall back to 1/16. */
export const stepBeatsOf = resolution => RESOLUTIONS[resolution] ?? 0.25

export const stepCount = (clipBeats, stepBeats) => Math.max(1, Math.round(clipBeats / stepBeats))

/** The step a clip-relative beat falls in (a loosely recorded note still lights its cell). */
export const stepOf = (beat, stepBeats) => Math.floor(beat / stepBeats + 1e-6)

/** The clip the grid edits: the Pads loop clip, else the first MIDI clip, else null (create on first edit). */
export const gridClipOf = track => loopClipOf(track) ?? track?.clips?.find(c => c.type === 'midi') ?? null

/** Kit rows for a bank: its 16 pads, notes 36 + 16*bank upward, labelled like the Pads view. */
export function kitRows(kit, bank = 0) {
  const base = FIRST_PAD_NOTE + 16 * bank
  return Array.from({ length: 16 }, (_, i) => ({ pitch: base + i, label: slotLabel(kit?.slots?.[base + i]) }))
}

/** One octave of pitch rows from `low` upward, highest on top like a piano roll. */
export function pitchRows(low) {
  return Array.from({ length: 12 }, (_, i) => low + 11 - i).map(pitch => ({ pitch, label: pitchName(pitch), black: NOTE_NAMES[pitch % 12].includes('#') }))
}

/** Map `${pitch}:${step}` -> velocity for every note inside the clip's length. */
export function activeCells(notes, stepBeats, clipBeats) {
  const out = new Map()
  for (const note of notes ?? []) {
    if (note.startBeat < 0 || note.startBeat >= clipBeats) continue
    const key = `${note.pitch}:${stepOf(note.startBeat, stepBeats)}`
    out.set(key, Math.max(out.get(key) ?? 0, note.velocity ?? DEFAULT_VELOCITY))
  }
  return out
}

/**
 * A click on (pitch, step): returns the edit as data. Only a note at the cell start is removed; otherwise a one-step note is added.
 */
export function toggleStep(notes, { pitch, step, stepBeats, id, velocity = DEFAULT_VELOCITY }) {
  const hit = (notes ?? []).find(n => n.pitch === pitch && n.startBeat === step * stepBeats)
  if (hit) return { remove: [hit.id], add: null }
  return { remove: [], add: { id, pitch, startBeat: step * stepBeats, duration: stepBeats, velocity } }
}

/** Notes the loop player should hear: those inside the clip (notesInWindow would fold the rest in). */
export const playableNotes = (notes, clipBeats) => (notes ?? []).filter(n => n.startBeat >= 0 && n.startBeat < clipBeats)

/** The step under a running playhead, or -1 when stopped. */
export function playheadStep(beat, clipBeats, stepBeats) {
  if (beat == null || beat < 0 || !(clipBeats > 0)) return -1
  return stepOf(beat % clipBeats, stepBeats)
}

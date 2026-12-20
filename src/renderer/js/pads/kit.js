// kit.js — PURE kit data: which 909 voice answers each GM percussion note.
// No DOM, no audio. kit-voices.js turns a kit into sound.

import { INSTRUMENTS } from '../drums/tr909-kit.js'

const DEFAULTS = Object.fromEntries(INSTRUMENTS.map(inst => [inst.id, inst.params]))

// `params` overrides 909 defaults; group 1 links the three hats.
const slot = (voice, params = {}, group, open) => ({ voice, params, ...(group ? { group } : {}), ...(open ? { open } : {}) })

const MAIN = {
  36: slot('bd'),
  37: slot('rs'),
  38: slot('sd'),
  39: slot('cp'),
  40: slot('sd', { tune: 0.62, snappy: 0.9 }),
  41: slot('lt'),
  42: slot('ch', {}, 1),
  43: slot('lt', { tune: 0.5 }),
  44: slot('ch', { decay: 0.06 }, 1),
  45: slot('mt'),
  46: slot('oh', {}, 1, true),
  47: slot('mt', { tune: 0.64 }),
  48: slot('ht'),
  49: slot('cr'),
  50: slot('ht', { tune: 0.8 }),
  51: slot('rd')
}

// GM notes without a voice of their own play the nearest slot.
const ALIASES = { 35: 36, 52: 49, 53: 51, 54: 37, 55: 49, 57: 49, 58: 39, 59: 51 }

export const KITS = {
  'default-909': {
    id: 'default-909',
    name: 'Drum Kit',
    slots: {
      ...MAIN,
      ...Object.fromEntries(Object.entries(ALIASES).map(([note, to]) => [note, { ...MAIN[to], aliasOf: to }])),
      56: slot('rs', { tone: 0.85 })
    }
  }
}

/** A pad that plays a region (seconds) of a stored user sample. */
export const sampleSlot = ({ sampleId, name, start, end }) => ({ voice: 'sample', sampleId, name, start, end })

/** 16 slots for pads 0..15 (notes 36..51) from slicer regions given in sample indexes. */
export function sliceSlots(regions, sampleRate, { sampleId, name }, startNote = 36) {
  const count = 16 - ((startNote - 36) % 16)
  return Object.fromEntries(regions.slice(0, count).map((r, i) => [startNote + i, sampleSlot({ sampleId, name: `${name} ${i + 1}`, start: r.start / sampleRate, end: r.end / sampleRate })]))
}

/**
 * A pad that plays another instrument (palette, pack or rack descriptor, never a kit)
 * at a fixed pitch. `name` is the browser row label at assign time.
 */
export const instrumentSlot = ({ instrument, note = 60, name }) => ({ voice: 'instrument', instrument, note, name: name || 'instrument' })

/** The 909 voices a pad can be set back to, as { id, label, name }. */
export const VOICES = INSTRUMENTS.map(({ id, label, name }) => ({ id, label, name }))

/** A plain 909 voice slot (the default kit's own params for that voice). */
export const voiceSlot = voice => slot(voice)

const cloneSlot = s => (s ? structuredClone(s) : null)
/** { [to]: deep copy of from's slot, or null (clears) when from is empty }. */
export const copySlot = (kit, from, to) => ({ [to]: cloneSlot(kit?.slots?.[from]) })
/** { [a]: b's slot, [b]: a's slot } — either may be null. */
export const swapSlots = (kit, a, b) => ({ [a]: cloneSlot(kit?.slots?.[b]), [b]: cloneSlot(kit?.slots?.[a]) })

/** Short pad label: 909 voice upper-case, sample/instrument name cut to 8, '—' when empty. */
export function slotLabel(slotDef) {
  if (!slotDef) return '—'
  if (slotDef.voice === 'sample') return String(slotDef.name || 'sample').slice(0, 8)
  if (slotDef.voice === 'instrument') return String(slotDef.name || 'instr').slice(0, 8)
  return String(slotDef.voice).toUpperCase()
}

export const DEFAULT_KIT_ID = 'default-909'

/** Legacy kits used the string hat; new kits use groups 1–8. */
export const chokeGroup = def => def?.group === 'hat' ? 1 : (Number.isInteger(def?.group) && def.group >= 1 && def.group <= 8 ? def.group : 0)
export const chokeTargets = (voices, pitch, group) => group ? voices.filter(v => v.pitch !== pitch && v.group === group) : []
export const keyboardPad = (selected, index) => ({ note: selected, tuneSt: Math.max(0, Math.min(15, index)) })
export const noteName = note => `${['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][((note % 12) + 12) % 12]}${Math.floor(note / 12) - 1}`

/** Kit for an id, or null — an unknown kit is silent, like a missing pack. */
export function kitFor(kitId, kits) {
  return kits?.[kitId] ?? KITS[kitId] ?? null
}

/** Full param set for a slot: the 909 defaults under the slot's overrides. */
export function slotParams(slotDef) {
  return { ...DEFAULTS[slotDef.voice], ...slotDef.params }
}

/**
 * Harder hits ring longer, brighter and (at the top) accented. Gain is the
 * voice's own velocity input. Returns fresh params; never mutates.
 */
export function velocityTimbre(vel01, params) {
  const v = Math.min(1, Math.max(0, vel01))
  const out = { ...params }
  if (out.decay != null) out.decay *= 0.6 + 0.6 * v
  if (out.tone != null) out.tone *= 0.7 + 0.5 * v
  return { params: out, accent: v >= 0.9 }
}

// Device RGB bytes for the pad LEDs, by voice family. White is left out: the
// SMC-PAD flashes white on a hit by itself.
const VOICE_RGB = {
  bd: [255, 0, 0],
  sd: [255, 80, 0],
  rs: [160, 0, 255],
  cp: [160, 0, 255],
  ch: [255, 200, 0],
  oh: [255, 200, 0],
  lt: [0, 255, 0],
  mt: [0, 255, 120],
  ht: [0, 200, 255],
  cr: [0, 60, 255],
  rd: [0, 60, 255],
  sample: [255, 0, 140],
  instrument: [255, 120, 200]
}

/** Colour of each of the 16 pads in `bank` (0..3, pad i plays note 36 + 16*bank + i); null where empty. */
export function padColours(kit, bank = 0) {
  const base = 36 + 16 * Math.min(3, Math.max(0, Math.round(bank) || 0))
  return Array.from({ length: 16 }, (_, i) => VOICE_RGB[kit.slots[base + i]?.voice] ?? null)
}

// project-samples.js — pad samples travel with the project folder (<project>/samples/<id>.bin).
// Samples live in IndexedDB at runtime; save copies the ones the kits reference into the folder
// (before project.json, the commit point), open copies absent ones back. Deps are injected.
import { sampleIdOf } from '../instruments/user-samples.js'

/** Every sample slot of every kit, as unique { id, name } (first slot name wins) — PURE. */
export function referencedSamples(state) {
  const byId = new Map()
  for (const kit of Object.values(state?.kits ?? {})) {
    for (const slot of Object.values(kit?.slots ?? {})) {
      if (slot?.voice === 'sample' && slot.sampleId && !byId.has(slot.sampleId)) byId.set(slot.sampleId, slot.name || slot.sampleId)
    }
  }
  return [...byId].map(([id, name]) => ({ id, name }))
}

/**
 * Write referenced samples the folder lacks. One at a time; a write failure throws (the caller
 * aborts the save). Ids missing from both places are returned, not thrown.
 * userSamples: { read(id) -> ArrayBuffer|null }; folder: { list() -> id[], write(id, bytes) }
 */
export async function saveSamples({ state, userSamples, folder }) {
  const present = new Set(await folder.list())
  const written = [], missing = []
  for (const { id, name } of referencedSamples(state)) {
    if (present.has(id)) continue
    const bytes = await userSamples.read(id).catch(() => null)
    if (!bytes) { missing.push({ id, name }); continue }
    await folder.write(id, new Uint8Array(bytes))
    written.push(id)
  }
  return { written, missing }
}

/**
 * Put folder samples into IndexedDB when absent. A file whose bytes do not hash to its id is
 * corrupt and counts as missing. userSamples: { has(id), put({name,type,bytes}) }; folder: { read(id) }
 */
export async function restoreSamples({ state, userSamples, folder }) {
  const restored = [], missing = []
  for (const { id, name } of referencedSamples(state)) {
    try {
      if (await userSamples.has(id)) continue
      const bytes = await folder.read(id)
      if (!bytes || sampleIdOf(bytes) !== id) { missing.push({ id, name }); continue }
      await userSamples.put({ name, type: 'audio/*', bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) })
      restored.push(id)
    } catch {
      missing.push({ id, name })
    }
  }
  return { restored, missing }
}

/** "3 pad samples not saved: a, b, c +1" or '' when nothing is missing — PURE. */
export function missingMessage(missing, what) {
  if (!missing.length) return ''
  const names = missing.slice(0, 3).map(m => m.name).join(', ')
  const more = missing.length > 3 ? ` +${missing.length - 3}` : ''
  return `${missing.length} pad sample${missing.length === 1 ? '' : 's'} ${what}: ${names}${more}`
}

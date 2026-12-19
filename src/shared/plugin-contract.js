/**
 * plugin-contract.js
 * Pure shared helpers and schema normalization for DAW plugins (Web + VST3).
 * No DOM, no Node built-ins — safe to import from both main and renderer.
 */

export const PLUGIN_FORMATS = ['web', 'vst3']

/**
 * Deterministic lightweight hash (FNV-1a 32-bit hex) for building stable
 * plugin ids from filesystem path + sub-plugin name without Node crypto.
 */
export function stablePluginHash(input) {
  let hash = 0x811c9dc5
  const text = String(input || '')
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** Build a stable catalog id for a native VST3 plugin entry. */
export function vst3PluginId(filePath, pluginName) {
  const norm = String(filePath || '').replace(/\\/g, '/').toLowerCase()
  const key = `${norm}::${String(pluginName || '').trim().toLowerCase()}`
  return `vst3:${stablePluginHash(key)}`
}

/** Normalize a single parameter descriptor. */
export function normalizeParamDef(raw = {}) {
  const min = Number.isFinite(raw.min) ? raw.min : 0
  const max = Number.isFinite(raw.max) ? raw.max : 1
  const safeMax = max > min ? max : min + 1
  const step = Number.isFinite(raw.step) && raw.step > 0 ? raw.step : (safeMax - min) / 100
  const def = Number.isFinite(raw.defaultValue) ? raw.defaultValue : min
  const clampedDef = Math.max(min, Math.min(safeMax, def))
  return {
    id: String(raw.id ?? raw.name ?? 'param'),
    name: String(raw.name ?? raw.id ?? 'Param'),
    min,
    max: safeMax,
    step,
    defaultValue: clampedDef,
    label: String(raw.label ?? raw.name ?? raw.id ?? 'Param'),
    unit: String(raw.unit ?? ''),
  }
}

/** Normalize a plugin catalog entry. */
export function normalizePluginDescriptor(raw = {}) {
  const format = raw.format === 'vst3' ? 'vst3' : 'web'
  const isInstrument = Boolean(raw.isInstrument ?? (raw.kind === 'instrument'))
  const isEffect = Boolean(raw.isEffect ?? (raw.kind === 'effect' || !isInstrument))
  const kind = isInstrument ? 'instrument' : 'effect'
  const parameters = Array.isArray(raw.parameters) ? raw.parameters.map(normalizeParamDef) : []
  const id = raw.id || (format === 'vst3' ? vst3PluginId(raw.path, raw.pluginName || raw.name) : `web:${stablePluginHash(raw.name)}`)
  return {
    id: String(id),
    format,
    kind,
    isInstrument,
    isEffect,
    name: String(raw.name || raw.pluginName || id),
    vendor: String(raw.vendor || (format === 'web' ? 'Synth' : 'VST3')),
    path: raw.path ? String(raw.path) : null,
    pluginName: raw.pluginName ? String(raw.pluginName) : null,
    parameters,
  }
}

/** Default parameter value map for a plugin catalog descriptor. */
export function defaultPluginParams(descriptor) {
  const out = {}
  for (const param of descriptor?.parameters || []) {
    out[param.id] = param.defaultValue
  }
  return out
}

/** Clamp a parameter value against a descriptor (or 0..1 fallback). */
export function clampPluginParam(descriptor, paramId, value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return 0
  const def = descriptor?.parameters?.find(p => p.id === paramId)
  if (!def) return num
  return Math.max(def.min, Math.min(def.max, num))
}

/** Build a track instrument descriptor (`track.instrument`) from a catalog entry. */
export function pluginInstrumentFor(descriptor, overrides = {}) {
  const d = normalizePluginDescriptor(descriptor)
  return {
    type: 'plugin',
    pluginId: d.id,
    format: d.format,
    name: d.name,
    ...(d.path ? { path: d.path } : {}),
    ...(d.pluginName ? { pluginName: d.pluginName } : {}),
    params: { ...defaultPluginParams(d), ...(overrides.params || {}) },
    state: overrides.state ?? null,
    ...(overrides.bendRange != null ? { bendRange: overrides.bendRange } : {}),
    ...(overrides.modDest != null ? { modDest: overrides.modDest } : {}),
  }
}

/** Build a mixer insert effect params payload (`track.effects[i].params`) from a catalog entry. */
export function pluginEffectParamsFor(descriptor, overrides = {}) {
  const d = normalizePluginDescriptor(descriptor)
  return {
    pluginId: d.id,
    format: d.format,
    name: d.name,
    ...(d.path ? { path: d.path } : {}),
    ...(d.pluginName ? { pluginName: d.pluginName } : {}),
    values: { ...defaultPluginParams(d), ...(overrides.values || {}) },
    state: overrides.state ?? null,
    bypass: Boolean(overrides.bypass),
  }
}

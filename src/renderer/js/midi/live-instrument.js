// live-instrument.js — builds one playable instrument from an instrument
// descriptor. The browser's audition, the armed-track live path and timeline
// playback all come through here, so a sound auditions exactly as it plays.
// Palette tracks make voices directly; rack tracks mount lazily and drive the
// track's midi-in module. Same note maths as timeline-player.js.

import RackEngine from '../rack/rack-engine.js'
import { sampleInstrumentFor } from '../instruments/sample-instrument.js'
import { PALETTE_DRUM_NOTES } from '../instruments/pad-map.js'
import { velocityGain } from '../utils/velocity.js'
import { paletteDefaults } from '../palettes.js'
import { kitFor } from '../pads/kit.js'
import { kitInstrument } from '../pads/kit-voices.js'
import { fm1Descriptor, bendBytes, modBytes } from '../fm1/descriptor.js'
import { userSampleStoreFor as defaultUserSampleStoreFor } from '../instruments/user-samples.js'
import { createPluginInstrument } from '../plugins/plugin-session.js'

const DEFAULT_BEND_RANGE = 2 // semitones, the GM default
let auditionSeq = 0          // FM-1 audition keys: 'audition:<n>', one per build

/** An internal drum palette answers to fixed voices, not to pitches. */
const isDrumPalette = palette => palette?.type === 'drum' && !!palette.createDrumVoice

/** Can this palette make a sound for this note at all? Drives the unlit pad. */
export function paletteAcceptsNote(palette, note) {
  if (!palette) return false
  return isDrumPalette(palette) ? PALETTE_DRUM_NOTES[note] !== undefined : true
}

/** Does the kit have a sound for this note? Drives the unlit pad. */
export function kitAcceptsNote(instrument, note, kits) {
  return !!kitFor(instrument?.kitId, kits)?.slots[note]
}

export function liveInstrumentFor(track, deps) {
  return instrumentFor(track.instrument || { type: 'palette', paletteKey: track.paletteKey || 'classic' }, deps)
}

export function instrumentFor(instrument, { palettes, ctx, output, racks, kits, getKits, mountRack, packFor, sampleStoreFor, userSampleStoreFor = defaultUserSampleStoreFor, onStatus, fm1Sessions, trackId, currentInstrument } = {}) {
  if (!instrument) return null
  const bendRange = instrument.bendRange ?? DEFAULT_BEND_RANGE
  const modOff = instrument.modDest === 'off'

  if (instrument.type === 'pack') {
    const pack = packFor?.(instrument.packId, instrument.packVersion)
    const patch = pack?.byId?.get(instrument.patchId)
    const sampleStore = patch && sampleStoreFor?.(pack, ctx)
    if (!sampleStore) return null
    // The curve belongs to playing, not to stored notes: zone selection still
    // sees the raw velocity, so a soft hit keeps its soft velocity layer.
    const inst = sampleInstrumentFor(patch, { ctx, output, sampleStore, onStatus, velocityToGain: velocityGain })
    return {
      ...inst,
      send(event) {
        if (event?.type === 'pitch-bend') inst.setBend?.(event.value * bendRange)
        else if (event?.type === 'mod' && !modOff) inst.setMod?.(event.value)
      }
    }
  }

  if (instrument.type === 'rack') {
    const rack = racks?.[instrument.rackId]
    if (!rack) return null

    let handle = null
    let moduleId = null
    let unusable = false          // rack has no midi-in — do not remount every note
    const held = new Set()        // pitches currently gated, so a repeat note-on
                                  // cannot orphan a voice in midi-in's allocator
    let standingBend = null     // last expression seen while unmounted
    let standingMod = null
    const ensureMounted = () => {
      if (handle || unusable) return
      // ponytail: live rack mount is independent of TimelinePlayer's, so a rack
      // played live during transport is mounted twice. Share handles if CPU bites.
      handle = mountRack(rack, output)
      moduleId = [...handle.mods].find(([, entry]) => entry.def?.type === 'midi-in')?.[0]
      if (!moduleId) { RackEngine.unmount(handle); handle = null; unusable = true; return }
      // A wheel deflected before the first note still has to be heard on it.
      for (const event of [standingBend, standingMod]) {
        if (event) RackEngine.sendEvent(handle, moduleId, 'note', event)
      }
    }

    return {
      prewarm: ensureMounted,
      noteOn(pitch, velocity, time = ctx.currentTime) {
        if (held.has(pitch)) return
        ensureMounted()
        if (!moduleId) return
        held.add(pitch)
        RackEngine.sendEvent(handle, moduleId, 'note', { type: 'note-on', note: pitch, velocity, time: Math.max(time, ctx.currentTime) })
      },
      noteOff(pitch, time = ctx.currentTime) {
        if (!moduleId || !held.delete(pitch)) return
        RackEngine.sendEvent(handle, moduleId, 'note', { type: 'note-off', note: pitch, time: Math.max(time, ctx.currentTime) })
      },
      send(event) {
        // Never mounts: a wheel nudge must not start every oscillator in a rack
        // that has not played a note. bendRange is midi-in's own scaling here —
        // applying it again would double the bend.
        if (event?.type === 'mod' && modOff) return
        if (!moduleId) {
          // Remember it instead of dropping it; ensureMounted replays it.
          if (event?.type === 'pitch-bend') standingBend = event
          else if (event?.type === 'mod') standingMod = event
          return
        }
        RackEngine.sendEvent(handle, moduleId, 'note', event)
      },
      dispose() {
        if (handle) RackEngine.unmount(handle)
        handle = null
        moduleId = null
        held.clear()
        standingBend = null
        standingMod = null
      }
    }
  }

  if (instrument.type === 'plugin') {
    return createPluginInstrument(instrument, { ctx, output, onStatus })
  }

  if (instrument.type === 'kit') {
    const kit = kitFor(instrument.kitId, kits)
    // Perf (knob layer) is read live, so a knob detent never rebuilds the instrument.
    const perfFor = getKits ? note => kitFor(instrument.kitId, getKits())?.slots?.[note]?.perf : undefined
    // Instrument slots build through this same factory. No fm1Sessions: an FM-1 is one device per track, never a pad.
    const buildInstrument = (descriptor, key, target = output) => instrumentFor(descriptor, { palettes, ctx, output: target, racks, kits, getKits, mountRack, packFor, sampleStoreFor, userSampleStoreFor, onStatus, trackId: key })
    return kit ? kitInstrument(kit, { ctx, output, perfFor, sampleStore: userSampleStoreFor?.(ctx), buildInstrument, key: trackId || 'kit' }) : null
  }

  if (instrument.type === 'fm1') {
    if (!fm1Sessions) return null
    // One device per track, owned by the session manager so the live path, the
    // timeline and the panel share it; only an audition owns (and ends) its own,
    // under a key unique to this play so a late dispose cannot end the next one.
    const key = trackId || `audition:${++auditionSeq}`
    const built = fm1Descriptor(instrument)
    // A project save moves flashAssetId without rebuilding this adapter (it is not identity), so a
    // (re)boot from here must use the track's current one, never the id baked at build time.
    const descriptor = () => {
      const now = currentInstrument?.()
      return now?.type === 'fm1' && now.flashAssetId !== built.flashAssetId ? fm1Descriptor(now) : built
    }
    // The manager may replace the session (failed, disposed), so every call
    // resolves the current one; prewarm/preload go through acquire, which also
    // retries a failed device.
    // A disposed audition adapter stays silent rather than booting a new device.
    let gone = false
    const session = () => gone ? null : fm1Sessions.use(key, descriptor(), output)
    // re-reads the session's `ready` getter per call: an import or reboot replaces it
    const acquired = () => fm1Sessions.acquire(key, descriptor(), output).ready
    fm1Sessions.acquire(key, built, output)
    const at = time => Math.max(time ?? 0, ctx.currentTime)
    const ch = built.deviceChannel
    return {
      get session() { return session() },
      prewarm: acquired,
      preload: acquired,
      noteOn: (pitch, velocity, time = ctx.currentTime) => session()?.noteOn(pitch, velocity, at(time)),
      noteOff: (pitch, time = ctx.currentTime) => session()?.noteOff(pitch, at(time)),
      send(event) {
        if (event?.type === 'pitch-bend') session()?.sendMidi(bendBytes(ch, event.value), ctx.currentTime)
        else if (event?.type === 'mod' && !modOff) session()?.sendMidi(modBytes(ch, event.value), ctx.currentTime)
      },
      panic: () => fm1Sessions.get(key)?.panic(),
      dispose() { if (key.startsWith('audition')) { gone = true; fm1Sessions.release(key) } }
    }
  }

  // Pack playback is added with the pack sample store. Never substitute a
  // palette here: an unavailable selected pack must stay silent and visible.
  if (instrument.type !== 'palette') return null

  const palette = palettes?.[instrument.paletteKey || 'classic']
  if (!palette) return null
  const params = instrument.params || paletteDefaults(instrument.paletteKey || 'classic')

  const drums = isDrumPalette(palette)
  const voices = new Map() // pitch → voice
  let bend = 0             // semitones, applied to voices struck later too
  let mod = 0
  return {
    noteOn(pitch, velocity, time = ctx.currentTime) {
      const t = Math.max(time, ctx.currentTime)
      // Drum voices are one-shot and stop() is a no-op (palettes.js), so a
      // repeat hit while the map entry is stale has nothing to release —
      // overwrite and let it sound. A held melodic key must still not stack.
      if (voices.has(pitch) && !drums) return
      let voice
      if (drums) {
        // GM percussion onto the palette's 0–3 voices. An unmapped note is
        // silent rather than detuned — the pad shows unlit for the same reason.
        const index = PALETTE_DRUM_NOTES[pitch]
        if (index === undefined) return
        voice = palette.createDrumVoice(ctx, output, index, velocityGain(velocity), t, params)
      } else {
        const freq = 440 * Math.pow(2, (pitch - 69) / 12)
        voice = palette.createVoice(ctx, output, freq, velocityGain(velocity), t, params)
      }
      voices.set(pitch, voice)
      // A note struck mid-bend has to land in tune, not snap on the next wheel move.
      if (bend) voice?.setBend?.(bend)
      if (mod) voice?.setMod?.(mod)
    },
    noteOff(pitch, time = ctx.currentTime) {
      const voice = voices.get(pitch)
      if (!voice) return
      voice.stop(Math.max(time, ctx.currentTime))
      voices.delete(pitch)
    },
    send(event) {
      // Drum voices have neither — the optional calls keep them silent, not broken.
      if (event?.type === 'pitch-bend') {
        bend = event.value * bendRange
        for (const voice of voices.values()) voice?.setBend?.(bend)
      } else if (event?.type === 'mod' && !modOff) {
        mod = event.value
        for (const voice of voices.values()) voice?.setMod?.(mod)
      }
    },
    dispose() {
      for (const voice of voices.values()) voice.stop(ctx.currentTime)
      voices.clear()
    }
  }
}

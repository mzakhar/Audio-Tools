/**
 * timeline-player.js
 * AudioClip playback scheduler + OfflineAudioContext bounce.
 */
import AudioEngine from '../audio-engine.js'
import RackEngine from '../rack/rack-engine.js'
import { RackClock } from '../rack/rack-clock.js'
import { beatsToSeconds } from '../utils/timeline-math.js'
import { audioBufferToWAV } from '../utils/wav-encoder.js'
import { sampleInstrumentFor } from '../instruments/sample-instrument.js'
import { paletteDefaults } from '../palettes.js'
import { kitFor } from '../pads/kit.js'
import { kitInstrument } from '../pads/kit-voices.js'
import { instrumentFor as descriptorInstrumentFor } from '../midi/live-instrument.js'
import { userSampleStoreFor as defaultUserSampleStoreFor } from '../instruments/user-samples.js'
import { fm1Descriptor, failureText } from '../fm1/descriptor.js'
import { createPluginInstrument } from '../plugins/plugin-session.js'

const FM1_SLACK = 0.03 // seconds of timer jitter on top of the session's own lead

/** Seconds from play() to beat 0: 50 ms, or an FM-1 device's lead plus slack when longer. Pure. */
export const fm1StartOffset = (fm1Lead = 0) => Math.max(0.05, fm1Lead > 0 ? fm1Lead + FM1_SLACK : 0)

// One note contract for both instrument kinds. Keep scheduling here; only
// delivery differs, so palette and rack timing cannot drift apart.
export function paletteInstrument(palette, ctx, output, params) {
  return (note, time, stopTime) => {
    const freq = 440 * Math.pow(2, (note.pitch - 69) / 12)
    const voice = palette.createVoice(ctx, output, freq, note.velocity ?? 0.8, time, params)
    voice.stop(stopTime)
  }
}

export function rackInstrument(handle, moduleId) {
  return (note, time, stopTime) => {
    RackEngine.sendEvent(handle, moduleId, 'note', { type: 'note-on', note: note.pitch, velocity: note.velocity ?? 0.8, time })
    RackEngine.sendEvent(handle, moduleId, 'note', { type: 'note-off', note: note.pitch, time: stopTime })
  }
}

/** Shared by the timeline and the step sequencer: one scheduled note contract. */
export function instrumentFor(track, { palettes, ctx, output, rackHandles, kits, packFor, sampleStoreFor, userSampleStoreFor = defaultUserSampleStoreFor, packInstruments, fm1Sessions, trackId }) {
  const instrument = track.instrument || { type: 'palette', paletteKey: track.paletteKey || 'classic' }
  if (instrument.type === 'pack') {
    const pack = packFor?.(instrument.packId, instrument.packVersion)
    const patch = pack?.byId?.get(instrument.patchId)
    const sampleStore = patch && sampleStoreFor?.(pack, ctx)
    if (!sampleStore) return null
    const instance = sampleInstrumentFor(patch, { ctx, output, sampleStore })
    packInstruments?.push(instance)
    return (note, time, stopTime) => {
      instance.noteOn(note.pitch, (note.velocity ?? 0.8) * 127, time)
      const delay = Math.max(0, (stopTime - ctx.currentTime) * 1000)
      if (typeof ctx.startRendering === 'function') instance.noteOff(note.pitch, stopTime)
      else setTimeout(() => instance.noteOff(note.pitch), delay)
    }
  }
  if (instrument.type === 'rack') {
    const handle = rackHandles.find(entry => entry.rack.id === instrument.rackId)
    const moduleId = handle && [...handle.mods].find(([, entry]) => entry.def?.type === 'midi-in')?.[0]
    return moduleId ? rackInstrument(handle, moduleId) : null
  }
  if (instrument.type === 'plugin') {
    const inst = createPluginInstrument(instrument, { ctx, output })
    if (!inst) return null
    packInstruments?.push(inst)
    return (note, time, stopTime) => {
      inst.noteOn(note.pitch, (note.velocity ?? 0.8) * 127, time)
      if (typeof ctx.startRendering === 'function' || instrument.format === 'web') {
        inst.noteOff(note.pitch, stopTime)
      } else {
        const delay = Math.max(0, (stopTime - ctx.currentTime) * 1000)
        setTimeout(() => inst.noteOff(note.pitch, stopTime), delay)
      }
    }
  }
  if (instrument.type === 'kit') {
    const kit = kitFor(instrument.kitId, kits)
    if (!kit) return null
    // Instrument slots: palette and pack play here (and in the bounce, on its own ctx).
    // ponytail: rack/FM-1 slots are silent in Arrange — no rackHandles/fm1 key per pad; wire when wanted.
    const buildInstrument = (descriptor, key, target = output) => (descriptor.type === 'palette' || descriptor.type === 'pack')
      ? descriptorInstrumentFor(descriptor, { palettes, ctx, output: target, kits, packFor, sampleStoreFor, userSampleStoreFor })
      : null
    const inst = kitInstrument(kit, { ctx, output, sampleStore: userSampleStoreFor?.(ctx), buildInstrument, key: trackId ?? track.id })
    packInstruments?.push(inst)
    return (note, time, stopTime) => inst.hit(note.kitNote ?? note.pitch, note.velocity ?? 0.8, time, note.kitNote === undefined ? undefined : { pitchSt: note.pitchSt })?.release(stopTime)
  }
  if (instrument.type === 'fm1') {
    const key = trackId ?? track.id
    if (!fm1Sessions || !key) return null
    // The device runs in its own clock: notes go to it ahead of time with exact
    // audio times, and the session owns the device, so nothing here disposes it.
    // The manager may replace the session mid-play, so each call resolves it.
    const descriptor = fm1Descriptor(instrument)
    fm1Sessions.acquire(key, descriptor, output)
    const session = () => fm1Sessions.use(key, descriptor, output)
    const play = (note, time, stopTime) => {
      const s = session()
      s.noteOn(note.pitch, Math.round((note.velocity ?? 0.8) * 127), time, 'timeline')
      s.noteOff(note.pitch, stopTime, 'timeline')
    }
    Object.defineProperty(play, 'session', { get: session })
    play.lead = () => session().leadSec + FM1_SLACK
    play.panic = () => fm1Sessions.get(key)?.panic()
    play.dropFrom = time => fm1Sessions.get(key)?.dropFrom?.(time)
    return play
  }
  if (instrument.type !== 'palette') return null
  const paletteKey = instrument.paletteKey || track.paletteKey || 'classic'
  const palette = palettes?.[paletteKey]
  const params = instrument.params || paletteDefaults(paletteKey)
  return palette ? paletteInstrument(palette, ctx, output, params) : null
}

/** Sample ids used by the kit tracks' sample slots (deduped). */
export function kitSampleIds(tracks, kits) {
  const ids = tracks.filter(track => track.type === 'midi' && track.instrument?.type === 'kit')
    .flatMap(track => Object.values(kitFor(track.instrument.kitId, kits)?.slots ?? {}))
    .filter(def => def.voice === 'sample').map(def => def.sampleId)
  return [...new Set(ids)]
}

/** Pack descriptors the kit tracks' instrument slots play (so a bounce preloads them like pack tracks). */
export function kitSlotPacks(tracks, kits) {
  return tracks.filter(track => track.type === 'midi' && track.instrument?.type === 'kit')
    .flatMap(track => Object.values(kitFor(track.instrument.kitId, kits)?.slots ?? {}))
    .filter(def => def?.voice === 'instrument' && def.instrument?.type === 'pack').map(def => def.instrument)
}

/** Decode every kit sample into `store`; a missing one stays silent. */
export const preloadKitSamples = (store, tracks, kits) =>
  store ? Promise.allSettled(kitSampleIds(tracks, kits).map(id => store.get(id))).then(() => {}) : Promise.resolve()

const TimelinePlayer = {
  _sources: [],           // active AudioBufferSourceNode[]
  _midiTimeouts: [],      // setTimeout handles for MIDI note scheduling
  _startAudioTime: 0,     // audible AudioContext time of _startBeat (FM-1 start offset included)
  _startBeat: 0,          // beat at which playback started
  _isPlaying: false,
  _rackClock: null,
  _rackClockTimer: null,
  _instrumentRackHandles: [],
  _packInstruments: [],
  _fm1Players: [],        // FM-1 note players this playback drives; stop() silences, never disposes
  onStop: null,           // () => void, called when a running playback stops, for any reason

  /** endBeat (optional): no MIDI note starting at or after it is scheduled; notes that start
   *  before it keep their full length (an FM-1 recording's length).
   *  fm1Lookahead (seconds, optional): send FM-1 notes at least this far ahead. Timers in a
   *  hidden or occluded window fire up to ~1 s late; the device queues timed notes, so a
   *  recording sends them early enough that throttling cannot make them late.
   *  at (AudioContext seconds, optional): the audible time of `beat` (a count-in's downbeat).
   *  Used only when it is later than now plus the usual start offset; otherwise ignored. */
  play({ beat = 0, endBeat = Infinity, fm1Lookahead = 0, at, bpm, tracks, audioStore, mixerEngine, palettes, rackHandles = [], racks = {}, kits, packFor, sampleStoreFor, fm1Sessions, notify }) {
    this.stop()  // cancel any previous playback

    const ctx = AudioEngine.getContext()
    if (!ctx) return

    // 50 ms scheduling offset, or more when an FM-1 device needs its notes earlier
    // than that: the first notes would otherwise arrive late.
    const fm1Lead = Math.max(0, ...tracks.filter(track => track.type === 'midi' && track.instrument?.type === 'fm1')
      .map(track => fm1Sessions?.acquire(track.id, fm1Descriptor(track.instrument),
        mixerEngine ? mixerEngine.getOutput(track.mixerChannelId) : AudioEngine.getMasterInput())?.leadSec ?? 0))
    const earliest = ctx.currentTime + fm1StartOffset(fm1Lead)
    this._startAudioTime = at > earliest ? at : earliest
    this._startBeat = beat
    this._isPlaying = true
    this._sources = []
    this._midiTimeouts = []
    this._packInstruments = []
    this._fm1Players = []
    const fm1Problems = []
    this._instrumentRackHandles = tracks
      .filter(track => track.type === 'midi' && track.instrument?.type === 'rack')
      .map(track => ({ track, rack: racks[track.instrument.rackId] }))
      .filter(({ rack }) => rack)
      .map(({ track, rack }) => RackEngine.mount(ctx, rack, {
        output: mixerEngine ? mixerEngine.getOutput(track.mixerChannelId) : AudioEngine.getMasterInput(),
        getBuffer: fileKey => audioStore?.getBufferOrLoad?.(fileKey) ?? null,
        onParam: (target, value) => {
          const [channelId, param] = target.split('.')
          if (param === 'volume') mixerEngine?.setVolume(channelId, value)
          else if (param === 'pan') mixerEngine?.setPan(channelId, value)
        }
      }))
    rackHandles = [...rackHandles, ...this._instrumentRackHandles]

    const clocks = rackHandles.flatMap(handle => [...handle.mods].filter(([, entry]) =>
      entry.def?.type === 'clock' && entry.params?.source === 'transport'
    ).map(([moduleId]) => [handle, moduleId]))
    if (clocks.length) {
      const send = (portId, event) => clocks.forEach(([handle, moduleId]) => RackEngine.sendEvent(handle, moduleId, portId, event))
      send('run', { type: 'gate-on', time: this._startAudioTime })
      this._rackClock = new RackClock({ bpm, emit: event => send('ext', event) })
      this._rackClock.start(this._startAudioTime, bpm)
      const schedule = () => this._rackClock.scheduleThrough(ctx.currentTime + 0.1)
      schedule()
      this._rackClockTimer = setInterval(schedule, 25)
    }

    tracks.forEach(track => {
      // ── MIDI track scheduling ──────────────────────────────────────────────
      if (track.type === 'midi') {
        const channelId = track.mixerChannelId
        const output = mixerEngine ? mixerEngine.getOutput(channelId) : AudioEngine.getMasterInput()
        const playNote = instrumentFor(track, { palettes, ctx, output, rackHandles, kits, packFor, sampleStoreFor, packInstruments: this._packInstruments, fm1Sessions, trackId: track.id })
        if (track.instrument?.type === 'fm1') {
          const status = playNote?.session.status()
          if (!playNote) fm1Problems.push(`${track.name || 'MIDI'}: no device`)
          else if (status.state === 'failed') fm1Problems.push(`${track.name || 'MIDI'}: ${failureText(status.reason)}`)
          else if (status.state !== 'ready') fm1Problems.push(`${track.name || 'MIDI'}: still starting, early notes will be missed`)
          if (playNote) this._fm1Players.push(playNote)
        }
        if (!playNote) return
        const lead = playNote.lead ? Math.max(playNote.lead(), fm1Lookahead) : 0

        track.clips.forEach(clip => {
          if (clip.type !== 'midi' || clip.loop) return
          const notes = clip.notes || []
          notes.forEach(note => {
            const noteBeat = clip.startBeat + note.startBeat
            if (noteBeat + note.duration <= beat) return   // already past
            if (noteBeat >= endBeat) return

            const noteAudioTime = this._startAudioTime + beatsToSeconds(noteBeat - beat, bpm)
            const stopAudioTime = noteAudioTime + beatsToSeconds(note.duration, bpm)
            const msUntilNote   = Math.max(0, (noteAudioTime - ctx.currentTime - lead) * 1000)
            const send = () => {
              if (!this._isPlaying) return
              try {
                playNote(note, noteAudioTime, stopAudioTime)
              } catch (err) { /* voice creation errors are non-fatal */ }
            }
            // A note already inside its lead goes now: even a 0 ms timer can be held ~1 s in a
            // background window.
            if (msUntilNote === 0 && lead > 0) { send(); return }
            this._midiTimeouts.push(setTimeout(send, msUntilNote))
          })
        })
        return
      }

      if (track.type !== 'audio') return
      const mixerChannelId = track.mixerChannelId
      const output = mixerEngine ? mixerEngine.getOutput(mixerChannelId) : AudioEngine.getMasterInput()

      track.clips.forEach(clip => {
        if (clip.type !== 'audio') return
        const buf = audioStore.getBuffer(clip.file)
        if (!buf) {
          console.warn('[TimelinePlayer] Buffer not loaded for', clip.file, '— clip skipped')
          return
        }

        // When does this clip end in beats?
        const clipEndBeat = clip.startBeat + clip.duration
        if (clipEndBeat <= beat) return  // clip already past

        // When does this clip start relative to our playhead?
        const beatOffset = clip.startBeat - beat
        const scheduleAt = this._startAudioTime + beatsToSeconds(beatOffset, bpm)

        // If clip started before playhead, start partway in
        let startOffset = beatsToSeconds(clip.offset || 0, bpm)
        let when = scheduleAt
        if (scheduleAt < ctx.currentTime) {
          // How far into the clip are we?
          const skipBeats = beat - clip.startBeat
          startOffset += beatsToSeconds(skipBeats, bpm)
          when = ctx.currentTime
        }

        const clipDuration = beatsToSeconds(clip.duration, bpm)
        // Remaining duration after accounting for skip
        const played = beatsToSeconds(Math.max(0, beat - clip.startBeat), bpm)
        const remainingDuration = clipDuration - played
        if (remainingDuration <= 0) return

        const src = ctx.createBufferSource()
        src.buffer = buf
        src.connect(output)
        src.start(when, startOffset, remainingDuration)
        this._sources.push(src)
      })
    })
    if (fm1Problems.length) notify?.(`FM-1 ${fm1Problems.join('; ')}`)
    return this._startAudioTime
  },

  /** Audible context time of the beat the last play() started from. */
  get startAudioTime() { return this._startAudioTime },

  /** panic:false lets notes the FM-1 devices are sounding play out (a recording's tail); notes
   *  already queued to start later are dropped (their offs stay). */
  stop({ panic = true } = {}) {
    const wasPlaying = this._isPlaying
    this._isPlaying = false
    if (this._rackClockTimer !== null) clearInterval(this._rackClockTimer)
    this._rackClockTimer = null
    this._rackClock?.stop()
    this._rackClock = null
    this._instrumentRackHandles.forEach(handle => RackEngine.unmount(handle))
    this._instrumentRackHandles = []
    this._packInstruments.forEach(instrument => instrument.dispose())
    this._packInstruments = []
    const now = AudioEngine.getContext()?.currentTime
    this._fm1Players.forEach(player => { try { panic ? player.panic() : player.dropFrom?.(now) } catch (e) {} })
    this._fm1Players = []
    this._sources.forEach(src => { try { src.stop() } catch (e) {} })
    this._sources = []
    this._midiTimeouts.forEach(id => clearTimeout(id))
    this._midiTimeouts = []
    if (wasPlaying) this.onStop?.()
  },

  /** Public running state — the UI derives the transport button from this. */
  isPlaying() { return this._isPlaying },

  getCurrentBeat(bpm) {
    if (!this._isPlaying) return this._startBeat
    const ctx = AudioEngine.getContext()
    if (!ctx) return this._startBeat
    const elapsed = ctx.currentTime - this._startAudioTime
    return this._startBeat + (elapsed / (60 / bpm))
  },

  async bounce({ bpm, tracks, audioStore, durationBeats, sampleRate = 44100, racks = {}, kits, packFor, sampleStoreFor, userSampleStoreFor = defaultUserSampleStoreFor, palettes = null }) {
    const fm1Tracks = tracks.filter(track => track.type === 'midi' && track.instrument?.type === 'fm1')
    if (fm1Tracks.length) throw new Error(`FM-1 tracks cannot be bounced yet: ${fm1Tracks.map(track => track.name || track.id).join(', ')}`)
    const totalSeconds = beatsToSeconds(durationBeats, bpm)
    const offline = new OfflineAudioContext(2, Math.ceil(totalSeconds * sampleRate), sampleRate)
    const startTime = 0.05

    // Bounce reads only what is already decoded: kicking off a load mid-render
    // would finish after the render did, and silently change take to take.
    const rackHandles = Object.values(racks).map(rack => RackEngine.mount(offline, rack, {
      output: offline.destination,
      getBuffer: fileKey => audioStore?.getBuffer?.(fileKey) ?? null
    }))
    const packInstruments = []
    const missing = []
    const packDescriptors = [...tracks.filter(track => track.type === 'midi' && track.instrument?.type === 'pack').map(track => track.instrument), ...kitSlotPacks(tracks, kits)]
    for (const instrument of packDescriptors) {
      const pack = packFor?.(instrument.packId, instrument.packVersion)
      const patch = pack?.byId?.get(instrument.patchId)
      const store = patch && sampleStoreFor?.(pack, offline)
      if (!store) { missing.push(`${instrument.packId}@${instrument.packVersion}:${instrument.patchId}`); continue }
      try { await store.preload((patch.zones || []).map(zone => zone.sampleId)) } catch (error) { missing.push(error.message) }
    }
    // Kit sample slots: decode into the offline store before render. A missing sample bounces silent, like a missing sample live.
    const kitStore = userSampleStoreFor?.(offline)
    await preloadKitSamples(kitStore, tracks, kits)
    if (missing.length) throw new Error(`Missing pack samples: ${missing.join(', ')}`)
    tracks.forEach(track => {
      if (track.type === 'midi') {
        const playNote = instrumentFor(track, { palettes, ctx: offline, output: offline.destination, rackHandles, kits, packFor, sampleStoreFor, userSampleStoreFor, packInstruments })
        for (const clip of track.clips) for (const note of clip.notes || []) {
          if (clip.type !== 'midi' || clip.loop) continue
          const at = startTime + beatsToSeconds(clip.startBeat + note.startBeat, bpm)
          playNote?.(note, at, at + beatsToSeconds(note.duration, bpm))
        }
        return
      }
      if (track.type !== 'audio') return
      track.clips.forEach(clip => {
        if (clip.type !== 'audio') return
        const buf = audioStore.getBuffer(clip.file)
        if (!buf) return

        const when = startTime + beatsToSeconds(clip.startBeat, bpm)
        const offset = beatsToSeconds(clip.offset || 0, bpm)
        const duration = beatsToSeconds(clip.duration, bpm)

        const src = offline.createBufferSource()
        src.buffer = buf
        src.connect(offline.destination)
        src.start(when, offset, duration)
      })
    })

    const rendered = await offline.startRendering()
    rackHandles.forEach(handle => RackEngine.unmount(handle))
    packInstruments.forEach(instrument => instrument.dispose())
    return audioBufferToWAV(rendered)
  }
}

export default TimelinePlayer

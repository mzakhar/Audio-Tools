// Loop player shell: plays a looping note list plus metronome clicks against
// the audio clock. Not a transport owner — the global Play/Stop start and stop
// it. Every effect is injected so tests run it with a fake clock and timer.
import { notesInWindow, clicksInWindow } from './loop-record.js'
import { beatsToSeconds, secondsToBeats } from '../utils/timeline-math.js'

const INTERVAL_MS = 25
const LOOKAHEAD_SEC = 0.1
const START_DELAY_SEC = 0.05

export function createLoopPlayer({
  getContext, bpm, beatsPerBar, loopBeats, notes, playHit, playClick, metronome,
  onWrap = () => {}, onTick = () => {},
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id)
}) {
  let playing = false
  let timer = null
  let startTime = 0     // audio time of startBeat
  let startBeat = 0
  let anchorBpm = 120
  let scheduledTo = 0   // beats already handed to the audio clock
  let lastPlayhead = 0
  let pendingSwitch = null

  const beatAt = time => startBeat + secondsToBeats(time - startTime, anchorBpm)
  const timeOf = beat => startTime + beatsToSeconds(beat - startBeat, anchorBpm)
  const now = () => getContext().currentTime

  /** BPM moved: keep the current position, change only the slope. */
  function syncBpm() {
    if (!playing || bpm() === anchorBpm) return
    const t = now()
    startBeat = beatAt(t)
    startTime = t
    anchorBpm = bpm()
  }

  function scheduleSegment(from, to, pattern = null, origin = 0) {
    const L = pattern?.loopBeats ?? loopBeats()
    if (L > 0) {
      for (const { note, beat, k } of notesInWindow(pattern?.notes ?? notes(), L, from - origin, to - origin)) {
        // A pass-added hit already sounded live in its own lap; its snapped copy plays from the next lap.
        if (note.lap === k) continue
        playHit(note.pitch, note.velocity ?? 0.8, timeOf(beat + origin), note.duration == null ? undefined : beatsToSeconds(note.duration, anchorBpm), note)
      }
    }
    // Count-in clicks always sound; the metronome setting gates the rest.
    for (const { beat, accent } of clicksInWindow(from, to, beatsPerBar())) {
      if (beat < 0 || metronome()) playClick(accent, timeOf(beat))
    }
  }

  function tick() {
    if (!playing) return
    syncBpm()
    const t = now()
    let playhead = beatAt(t)
    const L = loopBeats()
    if (playhead > lastPlayhead) {
      onTick(lastPlayhead, playhead)
      // Wrap = the AUDIBLE position crossing a positive boundary, not the scheduler.
      if (L > 0) {
        for (let k = Math.floor(lastPlayhead / L) + 1; k * L <= playhead; k++) if (k * L > 0) {
          onWrap(k)
          if (pendingSwitch && k * L >= pendingSwitch.boundary && (!pendingSwitch.getPattern || pendingSwitch.getPattern())) {
            const boundaryTime = timeOf(k * L)
            const { apply } = pendingSwitch
            pendingSwitch = null
            apply()
            startTime = boundaryTime
            startBeat = 0
            scheduledTo = Math.max(0, scheduledTo - k * L)
            lastPlayhead = 0
            playhead = beatAt(t)
            break
          }
          if (pendingSwitch && k * L >= pendingSwitch.boundary) pendingSwitch = null
        }
      }
    }
    lastPlayhead = Math.max(lastPlayhead, playhead)

    const to = beatAt(t + LOOKAHEAD_SEC)
    while (scheduledTo < to) {
      // Split the window at each loop boundary.
      const future = pendingSwitch && scheduledTo >= pendingSwitch.boundary
      const pattern = future ? pendingSwitch.getPattern?.() : null
      if (future && !pattern) break
      const origin = future ? pendingSwitch.boundary : 0
      const length = pattern?.loopBeats ?? loopBeats()
      let boundary = length > 0 ? origin + (Math.floor((scheduledTo - origin) / length) + 1) * length : Infinity
      if (pendingSwitch && !future) boundary = Math.min(boundary, pendingSwitch.boundary)
      const end = Math.min(to, boundary)
      if (end <= scheduledTo) break
      scheduleSegment(scheduledTo, end, pattern, origin)
      scheduledTo = end
    }
    timer = setTimer(tick, INTERVAL_MS)
  }

  return {
    start({ countInBars = 0 } = {}) {
      if (playing) return
      anchorBpm = bpm()
      startBeat = countInBars > 0 ? -countInBars * beatsPerBar() : 0
      startTime = now() + START_DELAY_SEC
      scheduledTo = startBeat
      lastPlayhead = Math.max(0, startBeat)
      playing = true
      tick()
    },
    stop({ discardSwitch = false } = {}) {
      playing = false
      if (timer !== null) clearTimer(timer)
      timer = null
      const apply = pendingSwitch?.apply
      pendingSwitch = null
      if (!discardSwitch) apply?.()
    },
    queueSwitch(apply, getPattern) {
      if (!playing || loopBeats() <= 0) { apply(); return }
      const L = loopBeats()
      // shortcut: audio already scheduled within lookahead cannot be recalled; use cancellable voices to eliminate that window.
      pendingSwitch = { apply, getPattern, boundary: (Math.floor(Math.max(0, beatAt(now())) / L) + 1) * L }
    },
    isPlaying: () => playing,
    syncBpm,
    beatAt,
    currentBeat: () => (playing ? beatAt(now()) : 0),
  }
}

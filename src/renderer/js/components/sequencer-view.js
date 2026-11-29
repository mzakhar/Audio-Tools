// sequencer-view.js — the F4 Sequencer: a step grid over the armed MIDI
// track's pattern clip. A shell: grid maths live in sequencer/step-grid.js,
// edits go through store commands (one undo step each), playback is the app's
// loop player — this file only draws and turns clicks into commands.
import ProjectStore, { AddClip, AddMidiNote, RemoveMidiNote, SetMidiClipNotes, TrimClip, SetPadsSettings } from '../store/ProjectStore.js'
import { createPatternControls } from './pattern-controls.js'
import {
  RESOLUTIONS, LENGTH_BARS, KIT_BANKS, stepBeatsOf, stepCount, gridClipOf, kitRows, pitchRows,
  activeCells, toggleStep, playheadStep, pitchName
} from '../sequencer/step-grid.js'

export const STEP_EDIT_LABEL = 'Step edit'

/**
 * deps: getTrack() -> armed MIDI track snapshot | null, getTracks() -> MIDI tracks,
 * selectTrack(id), getKit(track), getBeat() -> loop beat | null, beatsPerBar(),
 * defaultBars(), newId(), audition(pitch, velocity), addTrack('kit' | 'midi').
 * The owner calls refresh() after each store change, once its own snapshot is current.
 */
export class SequencerView {
  constructor(container, deps) {
    this.container = container
    this.deps = deps
    this.active = false
    this.playing = false
    this.raf = null
    this.bank = 0
    this.low = 48               // melodic window: C3..B3
    this.resolution = '1/16'
    this._sig = null
    this._playhead = -1
    this.render()
  }

  destroy() {
    this.setActive(false)
    this.container.innerHTML = ''
  }

  setActive(active) {
    this.active = active
    if (active) this.refresh()
    this._loop()
  }

  setPlaying(playing) {
    this.playing = playing
    this._loop()
    if (!playing) this._markPlayhead(-1)
  }

  // ─── Model ──────────────────────────────────────────────────────────────
  _model() {
    const track = this.deps.getTrack()
    const clip = gridClipOf(track)
    const isKit = track?.instrument?.type === 'kit'
    const stepBeats = stepBeatsOf(this.resolution)
    const clipBeats = clip?.duration ?? this.deps.defaultBars() * this.deps.beatsPerBar()
    const rows = isKit ? kitRows(this.deps.getKit(track), this.bank) : pitchRows(this.low)
    return { track, clip, isKit, stepBeats, clipBeats, steps: stepCount(clipBeats, stepBeats), rows }
  }

  // ─── Edits ──────────────────────────────────────────────────────────────
  _toggle(pitch, step) {
    const { track, clip, stepBeats, clipBeats } = this._model()
    if (!track) return
    const cmds = []
    let clipId = clip?.id
    if (!clip) {
      clipId = this.deps.newId()
      cmds.push(AddClip(track.id, { id: clipId, type: 'midi', name: 'Pattern', loop: true, startBeat: 0, duration: clipBeats, notes: [] }))
    }
    const edit = toggleStep(clip?.notes, { pitch, step, stepBeats, id: this.deps.newId() })
    for (const id of edit.remove) cmds.push(RemoveMidiNote(track.id, clipId, id))
    if (edit.add) cmds.push(AddMidiNote(track.id, clipId, edit.add))
    ProjectStore.dispatchBatch(cmds, STEP_EDIT_LABEL)
    if (edit.add && !this.playing) this.deps.audition(pitch, edit.add.velocity)
  }

  _setBars(bars) {
    const { track, clip } = this._model()
    if (!track) return
    const duration = bars * this.deps.beatsPerBar()
    if (!clip) {
      ProjectStore.dispatchBatch([AddClip(track.id, { id: this.deps.newId(), type: 'midi', name: 'Pattern', loop: true, startBeat: 0, duration, notes: [] }), SetPadsSettings({ loopBars: bars })], 'Pattern length')
      return
    }
    const cmds = [TrimClip(track.id, clip.id, clip.offset ?? 0, duration)]
    // The loop clip is shared with the Pads view, whose Bars setting would trim it back on its next pass.
    if (clip.loop) cmds.push(SetPadsSettings({ loopBars: bars }))
    ProjectStore.dispatchBatch(cmds, 'Pattern length')
  }

  _clear() {
    const { track, clip } = this._model()
    if (track && clip?.notes?.length) ProjectStore.dispatch(SetMidiClipNotes(track.id, clip.id, []))
  }

  // ─── Rendering ──────────────────────────────────────────────────────────
  render() {
    const opt = (v, t = v) => `<option value="${v}">${t}</option>`
    this.container.innerHTML = `
      <div class="seq-shell panel">
        <div class="seq-header">
          <label class="seq-field"><span class="micro-label">TRACK</span>
            <select class="seq-track" aria-label="Track"></select></label>
          <span class="pattern-controls"></span>
          <div class="seq-banks" role="group" aria-label="Pad bank">${KIT_BANKS.map((b, i) =>
            `<button type="button" class="btn seq-bank" data-bank="${i}" aria-pressed="false" aria-label="Bank ${b}">${b}</button>`).join('')}</div>
          <div class="seq-octave" role="group" aria-label="Octave">
            <button type="button" class="btn seq-oct" data-oct="-12" aria-label="Octave down">◀</button>
            <output class="lcd seq-oct-label" aria-live="polite"></output>
            <button type="button" class="btn seq-oct" data-oct="12" aria-label="Octave up">▶</button>
          </div>
          <label class="seq-field"><span class="micro-label">STEP</span>
            <select class="seq-res" aria-label="Step resolution">${Object.keys(RESOLUTIONS).map(r => opt(r)).join('')}</select></label>
          <label class="seq-field"><span class="micro-label">BARS</span>
            <select class="seq-bars" aria-label="Pattern length in bars">${LENGTH_BARS.map(n => opt(n)).join('')}</select></label>
          <button type="button" class="btn seq-clear" aria-label="Clear pattern">CLEAR</button>
        </div>
        <div class="seq-empty" hidden>
          <span>No MIDI track to sequence.</span>
          <button type="button" class="btn seq-add" data-kind="kit">+ DRUM KIT TRACK</button>
          <button type="button" class="btn seq-add" data-kind="midi">+ MIDI TRACK</button>
        </div>
        <div class="seq-grid-wrap"><div class="seq-grid" role="grid" aria-label="Steps"></div></div>
      </div>`
    const q = s => this.container.querySelector(s)
    this.el = {
      track: q('.seq-track'), banks: [...this.container.querySelectorAll('.seq-bank')], bankGroup: q('.seq-banks'),
      octave: q('.seq-octave'), octLabel: q('.seq-oct-label'), res: q('.seq-res'), bars: q('.seq-bars'),
      clear: q('.seq-clear'), empty: q('.seq-empty'), grid: q('.seq-grid'), wrap: q('.seq-grid-wrap')
    }
    this.el.res.value = this.resolution
    this.patternControls = createPatternControls(q('.pattern-controls'), {
      getTrack: () => this.deps.getTrack(), beatsPerBar: () => this.deps.beatsPerBar(),
      defaultBeats: () => this.deps.defaultBars() * this.deps.beatsPerBar(),
      select: (trackId, clipId) => this.deps.selectPattern?.(trackId, clipId)
    })
    this.el.track.addEventListener('change', () => { this.deps.selectTrack(this.el.track.value); this.refresh() })
    this.el.banks.forEach(btn => btn.addEventListener('click', () => { this.bank = Number(btn.dataset.bank); this.refresh() }))
    this.container.querySelectorAll('.seq-oct').forEach(btn => btn.addEventListener('click', () => {
      this.low = Math.min(108, Math.max(0, this.low + Number(btn.dataset.oct)))
      this.refresh()
    }))
    this.el.res.addEventListener('change', () => { this.resolution = this.el.res.value; this.refresh() })
    this.el.bars.addEventListener('change', () => this._setBars(Number(this.el.bars.value)))
    this.el.clear.addEventListener('click', () => this._clear())
    this.container.querySelectorAll('.seq-add').forEach(btn => btn.addEventListener('click', () => { this.deps.addTrack(btn.dataset.kind); this.refresh() }))
    this.el.grid.addEventListener('click', e => {
      const cell = e.target.closest('.seq-cell')
      if (cell) this._toggle(Number(cell.dataset.pitch), Number(cell.dataset.step))
    })
  }

  /** Redraw from the store; skipped while hidden and when nothing visible moved. */
  refresh() {
    if (!this.active || !this.el) return
    const m = this._model()
    this.patternControls?.refresh()
    const tracks = this.deps.getTracks()
    const sig = JSON.stringify([m.track?.id, m.clip?.notes, m.clipBeats, m.clip?.loop, this.deps.beatsPerBar(), m.stepBeats, m.rows, tracks.map(t => [t.id, t.name])])
    if (sig === this._sig) return
    this._sig = sig

    this.el.track.innerHTML = tracks.map(t => `<option value="${t.id}">${escapeHtml(t.name)}</option>`).join('')
    if (m.track) this.el.track.value = m.track.id
    this.el.empty.hidden = !!m.track
    this.el.wrap.hidden = !m.track
    for (const el of [this.el.track, this.el.res, this.el.bars, this.el.clear]) el.disabled = !m.track
    this.el.bankGroup.hidden = !m.isKit
    this.el.octave.hidden = m.isKit || !m.track
    this.el.banks.forEach((btn, i) => btn.setAttribute('aria-pressed', String(i === this.bank)))
    this.el.octLabel.value = `${pitchName(this.low)}–${pitchName(this.low + 11)}`
    const bars = Math.max(1, Math.ceil(m.clipBeats / this.deps.beatsPerBar()))
    const options = [...new Set([...LENGTH_BARS, bars])].sort((a, b) => a - b)
    this.el.bars.innerHTML = options.map(n => `<option value="${n}">${n}${n === bars && m.clipBeats !== bars * this.deps.beatsPerBar() ? ` (${m.clipBeats} beats)` : ''}</option>`).join('')
    this.el.bars.value = String(bars)
    if (!m.track) { this.el.grid.innerHTML = ''; return }

    const cells = activeCells(m.clip?.notes, m.stepBeats, m.clipBeats)
    const perBeat = Math.max(1, Math.round(1 / m.stepBeats))
    const perBar = perBeat * this.deps.beatsPerBar()
    this.el.grid.style.setProperty('--steps', m.steps)
    this.el.grid.innerHTML = m.rows.map(row => {
      const steps = Array.from({ length: m.steps }, (_, s) => {
        const vel = cells.get(`${row.pitch}:${s}`)
        const cls = `seq-cell${vel !== undefined ? ' on' : ''}${s % perBar === 0 ? ' bar' : s % perBeat === 0 ? ' beat' : ''}`
        const style = vel !== undefined ? ` style="--vel:${Math.round(vel * 100)}%"` : ''
        return `<button type="button" class="${cls}"${style} data-pitch="${row.pitch}" data-step="${s}" aria-pressed="${vel !== undefined}" aria-label="${escapeHtml(row.label)} step ${s + 1}"></button>`
      }).join('')
      return `<div class="seq-row${row.black ? ' black' : ''}" role="row"><span class="seq-label micro-label" title="${row.pitch}">${escapeHtml(row.label)}</span>${steps}</div>`
    }).join('')
    this._playhead = -1
  }

  // ─── Playhead ───────────────────────────────────────────────────────────
  _markPlayhead(step) {
    if (step === this._playhead || !this.el) return
    for (const el of this.el.grid.querySelectorAll('.seq-cell.playing')) el.classList.remove('playing')
    if (step >= 0) for (const el of this.el.grid.querySelectorAll(`.seq-cell[data-step="${step}"]`)) el.classList.add('playing')
    this._playhead = step
  }

  _loop() {
    const run = this.active && this.playing
    if (run && this.raf === null) {
      const frame = () => {
        const m = this._model()
        this._markPlayhead(m.clip ? playheadStep(this.deps.getBeat(), m.clipBeats, m.stepBeats) : -1)
        this.raf = this.active && this.playing ? requestAnimationFrame(frame) : null
      }
      this.raf = requestAnimationFrame(frame)
    } else if (!run && this.raf !== null) {
      cancelAnimationFrame(this.raf)
      this.raf = null
    }
  }
}

const escapeHtml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

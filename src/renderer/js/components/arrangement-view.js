/**
 * arrangement-view.js
 * Canvas-based arrangement timeline with LOD waveform rendering,
 * drag/trim interaction, and track header overlay.
 */

import {
  beatsToPx,
  rulerTicks,
  selectLodLevel,
  samplesPerPixel,
  visibleBeatRange
} from '../utils/timeline-math.js'

import ProjectStore, { MoveClip, TrimClip, RemoveTrack, DuplicateClip, RemoveClip, TileClip, SetTrackMidiChannel } from '../store/ProjectStore.js'
import AudioStore from '../audio-store.js'
import { trackInstrumentLabel } from '../instruments/instrument-label.js'
import { readThemeColors, themeStyle, onThemeChange } from '../ui/theme-colors.js'
import { ARRANGE_TOKENS, withAlpha, shade, trackToken, canvasFont } from './canvas-colors.js'

function catalogPacks(catalog) {
  const packs = typeof catalog === 'function' ? catalog() : catalog
  return Array.isArray(packs) ? packs : []
}

function manifestOf(pack) {
  return pack?.manifest || pack
}

export function packOptionValue(packId, packVersion, patchId) {
  return `pack:${JSON.stringify([packId, packVersion, patchId])}`
}

function packSelectionFromValue(value) {
  if (!value.startsWith('pack:')) return null
  try {
    const [packId, packVersion, patchId] = JSON.parse(value.slice(5))
    return typeof packId === 'string' && typeof packVersion === 'string' && typeof patchId === 'string'
      ? { packId, packVersion, patchId }
      : null
  } catch {
    return null
  }
}

export function packPatchOptions(catalog) {
  return catalogPacks(catalog).flatMap(pack => {
    const manifest = manifestOf(pack)
    if (!manifest?.id || !manifest?.version || !Array.isArray(manifest.patches)) return []
    return manifest.patches
      .filter(patch => patch?.id && patch?.name)
      .map(patch => ({
        value: packOptionValue(manifest.id, manifest.version, patch.id),
        label: `${manifest.name || manifest.id} — ${patch.name}`,
        selection: { packId: manifest.id, packVersion: manifest.version, patchId: patch.id },
      }))
  })
}

export function packInstrumentLabel(instrument, catalog) {
  if (instrument?.type !== 'pack') return ''
  const match = packPatchOptions(catalog).find(option =>
    option.selection.packId === instrument.packId &&
    option.selection.packVersion === instrument.packVersion &&
    option.selection.patchId === instrument.patchId
  )
  return match?.label || `Missing pack: ${instrument.packId || 'unknown'}@${instrument.packVersion || '?'} — ${instrument.patchId || 'unknown'}`
}

// Layout constants
const TRACK_HEADER_W = 210  // px — left sidebar: name, mute/solo, channel, instrument
const RULER_H        = 32   // px — top ruler bar
const TRACK_H        = 72   // px — height per track row
const DEFAULT_PPB    = 40   // pixels per beat at default zoom

// ── Context menu (singleton) ─────────────────────────────────────────────────

let _ctxMenu = null

function _getCtxMenu() {
  if (_ctxMenu) return _ctxMenu
  _ctxMenu = document.createElement('div')
  _ctxMenu.className = 'arr-ctx-menu'
  _ctxMenu.style.display = 'none'
  document.body.appendChild(_ctxMenu)
  document.addEventListener('mousedown', (e) => {
    if (!_ctxMenu.contains(e.target)) _hideCtxMenu()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') _hideCtxMenu()
  })
  return _ctxMenu
}

function _showCtxMenu(x, y, items) {
  const menu = _getCtxMenu()
  menu.innerHTML = ''
  items.forEach(({ label, action, danger }) => {
    const btn = document.createElement('button')
    btn.className = 'arr-ctx-item' + (danger ? ' danger' : '')
    btn.textContent = label
    btn.addEventListener('mousedown', (e) => {
      e.stopPropagation()
      _hideCtxMenu()
      action()
    })
    menu.appendChild(btn)
  })
  menu.style.display = 'block'
  // Position — keep inside viewport
  menu.style.left = x + 'px'
  menu.style.top  = y + 'px'
  requestAnimationFrame(() => {
    const r = menu.getBoundingClientRect()
    if (r.right  > window.innerWidth)  menu.style.left = (x - r.width)  + 'px'
    if (r.bottom > window.innerHeight) menu.style.top  = (y - r.height) + 'px'
  })
}

function _hideCtxMenu() {
  if (_ctxMenu) _ctxMenu.style.display = 'none'
}

/**
 * Hit-test a clip against a mouse position.
 * @param {object} clip
 * @param {number} mouseX
 * @param {number} trackY  (unused currently, kept for signature parity)
 * @param {number} ppb
 * @param {number} scrollLeft
 * @param {number} trackHeaderW
 * @param {number} trackH  (unused currently, kept for signature parity)
 * @returns {'trim-left'|'trim-right'|'body'|null}
 */
export function hitTestClip(clip, mouseX, trackY, ppb, scrollLeft, trackHeaderW, trackH) {
  const clipX = beatsToPx(clip.startBeat, ppb) - scrollLeft + trackHeaderW
  const clipW = beatsToPx(clip.duration, ppb)
  const EDGE = 8 // px hit zone for trim handles

  if (mouseX < clipX || mouseX > clipX + clipW) return null
  if (mouseX < clipX + EDGE) return 'trim-left'
  if (mouseX > clipX + clipW - EDGE) return 'trim-right'
  return 'body'
}

export class ArrangementView {
  constructor(container, { store, audioStore, packCatalog, fm1Installed } = {}) {
    this._store = store || ProjectStore
    this._audioStore = audioStore || AudioStore
    this._packCatalog = packCatalog || (() => [])
    this._fm1Installed = fm1Installed || (() => [])
    this._container = container

    this._ppb = DEFAULT_PPB
    this._scrollLeft = 0
    this._scrollTop = 0
    this._playheadBeat = 0
    this._drag = null

    // Wrapper div
    this._wrapper = document.createElement('div')
    this._wrapper.className = 'arrangement-wrapper'
    container.appendChild(this._wrapper)

    // Main canvas
    this._canvas = document.createElement('canvas')
    this._canvas.setAttribute('role', 'application')
    this._canvas.setAttribute('aria-label', 'Arrangement timeline. Double-click MIDI clips to open piano roll.')
    this._canvas.setAttribute('tabindex', '0')
    this._wrapper.appendChild(this._canvas)
    this._ctx = this._canvas.getContext('2d')

    // Track header overlay
    this._headerList = document.createElement('div')
    this._headerList.className = 'track-header-list'
    this._wrapper.appendChild(this._headerList)

    this._selectedTrackId = null

    // Scrollbars
    const SB = 8 // scrollbar thickness px
    this._vScrollTrack = document.createElement('div')
    this._vScrollTrack.className = 'arr-scrollbar arr-scrollbar-v'
    this._vScrollThumb = document.createElement('div')
    this._vScrollThumb.className = 'arr-scroll-thumb'
    this._vScrollTrack.appendChild(this._vScrollThumb)
    this._wrapper.appendChild(this._vScrollTrack)

    this._hScrollTrack = document.createElement('div')
    this._hScrollTrack.className = 'arr-scrollbar arr-scrollbar-h'
    this._hScrollThumb = document.createElement('div')
    this._hScrollThumb.className = 'arr-scroll-thumb'
    this._hScrollTrack.appendChild(this._hScrollThumb)
    this._wrapper.appendChild(this._hScrollTrack)

    this._SB = SB
    this._setupScrollbarDrag(this._vScrollThumb, 'v')
    this._setupScrollbarDrag(this._hScrollThumb, 'h')

    // Attach mouse events
    this._onMouseDown   = this._onMouseDown.bind(this)
    this._onMouseMove   = this._onMouseMove.bind(this)
    this._onMouseUp     = this._onMouseUp.bind(this)
    this._onDblClick    = this._onDblClick.bind(this)
    this._onContextMenu = this._onContextMenu.bind(this)
    this._onWheel       = this._onWheel.bind(this)
    this._canvas.addEventListener('mousedown',   this._onMouseDown)
    this._canvas.addEventListener('mousemove',   this._onMouseMove)
    this._canvas.addEventListener('mouseup',     this._onMouseUp)
    this._canvas.addEventListener('dblclick',    this._onDblClick)
    this._canvas.addEventListener('contextmenu', this._onContextMenu)
    this._canvas.addEventListener('wheel',       this._onWheel, { passive: false })
    this._headerList.addEventListener('contextmenu', this._onHeaderContextMenu.bind(this))

    // ResizeObserver
    this._resizeObserver = new ResizeObserver(() => this._onResize())
    this._resizeObserver.observe(container)
    this._onResize()

    // Subscribe to store
    this._unsub = this._store.subscribe(() => this.render())

    // Re-render when waveform LOD becomes ready
    this._lodUnsub = this._audioStore.onLodReady(() => this.render())

    // Theme switch repaints without a reload
    this._themeUnsub = onThemeChange(() => { this._c = null; this.render() })
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  setPixelsPerBeat(ppb) {
    this._ppb = ppb
    this.render()
  }

  setScrollLeft(px) {
    this._scrollLeft = px
    this.render()
  }

  setScrollTop(px) {
    this._scrollTop = px
    this.render()
  }

  setPlayheadBeat(beat) {
    this._playheadBeat = beat
  }

  render() {
    const state = this._store.getState()
    const ctx = this._ctx
    const w = this._canvas.width
    const h = this._canvas.height

    // Cached: one style recalc per theme change, not per drag/playhead frame.
    this._c ??= readThemeColors(ARRANGE_TOKENS, themeStyle())
    ctx.clearRect(0, 0, w, h)
    this._drawRuler(ctx, state)
    this._drawTracks(ctx, state)
    this._drawPlayhead(ctx, state)
    this._updateTrackHeaders(state)
    this._updateScrollbars(state)
  }

  destroy() {
    this._unsub()
    this._lodUnsub()
    this._themeUnsub()
    this._canvas.removeEventListener('mousedown',   this._onMouseDown)
    this._canvas.removeEventListener('mousemove',   this._onMouseMove)
    this._canvas.removeEventListener('mouseup',     this._onMouseUp)
    this._canvas.removeEventListener('dblclick',    this._onDblClick)
    this._canvas.removeEventListener('contextmenu', this._onContextMenu)
    this._canvas.removeEventListener('wheel',       this._onWheel)
    this._resizeObserver.disconnect()
    this._wrapper.remove()
  }

  // ── Resize ──────────────────────────────────────────────────────────────────

  _onResize() {
    const rect = this._container.getBoundingClientRect()
    this._canvas.width  = rect.width  || this._container.offsetWidth
    this._canvas.height = rect.height || this._container.offsetHeight
    this.render()
  }

  // ── Draw methods ─────────────────────────────────────────────────────────────

  _drawRuler(ctx, state) {
    const c = this._c
    const w = this._canvas.width
    ctx.fillStyle = c['canvas-ruler-bg']
    ctx.fillRect(0, 0, w, RULER_H)

    const { startBeat, endBeat } = visibleBeatRange(this._scrollLeft, w - TRACK_HEADER_W, this._ppb)
    const ticks = rulerTicks(startBeat, endBeat, this._ppb, state.timeSignature, this._scrollLeft)

    for (const tick of ticks) {
      const x = tick.x + TRACK_HEADER_W
      if (x < TRACK_HEADER_W || x > w) continue

      if (tick.isBar) {
        ctx.strokeStyle = c['canvas-ruler-ink']
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(x + 0.5, 0)
        ctx.lineTo(x + 0.5, RULER_H)
        ctx.stroke()

        if (tick.label) {
          ctx.fillStyle = c['canvas-ruler-ink']
          ctx.font = canvasFont(11, c['font-mono'], '600')
          ctx.fillText(tick.label, x + 4, RULER_H - 10)
        }
      } else {
        ctx.strokeStyle = withAlpha(c['canvas-ruler-ink'], 0.45)
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(x + 0.5, RULER_H * 0.6)
        ctx.lineTo(x + 0.5, RULER_H)
        ctx.stroke()
      }
    }

    // Ruler bottom border
    ctx.strokeStyle = c['canvas-grid-bar']
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, RULER_H - 0.5)
    ctx.lineTo(w, RULER_H - 0.5)
    ctx.stroke()
  }

  _drawTracks(ctx, state) {
    const c = this._c
    const w = this._canvas.width
    const h = this._canvas.height
    const tracks = state.tracks || []

    // Rows first, then bar/beat grid over them, then clips on top.
    for (let i = 0; i < tracks.length; i++) {
      const trackY = RULER_H + i * TRACK_H - this._scrollTop
      if (trackY + TRACK_H < RULER_H || trackY > h) continue

      // Alternating row backgrounds
      ctx.fillStyle = c['canvas-bg']
      ctx.fillRect(TRACK_HEADER_W, trackY, w - TRACK_HEADER_W, TRACK_H)
      if (i % 2 === 1) {
        ctx.fillStyle = withAlpha(c['canvas-grid-sub'], 0.5)
        ctx.fillRect(TRACK_HEADER_W, trackY, w - TRACK_HEADER_W, TRACK_H)
      }
      if (tracks[i].id === this._selectedTrackId) {
        ctx.fillStyle = c['canvas-selection']
        ctx.fillRect(TRACK_HEADER_W, trackY, w - TRACK_HEADER_W, TRACK_H)
      }
    }

    // Bar/beat grid across the occupied rows
    const gridBottom = Math.min(h, RULER_H + tracks.length * TRACK_H - this._scrollTop)
    if (tracks.length && gridBottom > RULER_H) {
      const { startBeat, endBeat } = visibleBeatRange(this._scrollLeft, w - TRACK_HEADER_W, this._ppb)
      const ticks = rulerTicks(startBeat, endBeat, this._ppb, state.timeSignature, this._scrollLeft)
      ctx.lineWidth = 1
      for (const tick of ticks) {
        const x = tick.x + TRACK_HEADER_W
        if (x < TRACK_HEADER_W || x > w) continue
        ctx.strokeStyle = tick.isBar ? c['canvas-grid-bar'] : c['canvas-grid-beat']
        ctx.beginPath()
        ctx.moveTo(x + 0.5, RULER_H)
        ctx.lineTo(x + 0.5, gridBottom)
        ctx.stroke()
      }
    }

    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i]
      const trackY = RULER_H + i * TRACK_H - this._scrollTop
      if (trackY + TRACK_H < RULER_H || trackY > h) continue

      // Row separator
      ctx.strokeStyle = c['canvas-grid-bar']
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(TRACK_HEADER_W, trackY + TRACK_H - 0.5)
      ctx.lineTo(w, trackY + TRACK_H - 0.5)
      ctx.stroke()

      // Draw clips
      const clips = track.clips || []
      for (const clip of clips) {
        if (clip.type === 'midi' && clip.loop) continue
        if (clip.type === 'audio') {
          this._drawClip(ctx, clip, trackY, state, i)
        } else if (clip.type === 'midi') {
          this._drawMidiClip(ctx, clip, trackY, i)
        }
      }
    }
  }

  _drawClip(ctx, clip, trackY, state, trackIndex = 0) {
    const c = this._c
    const w = this._canvas.width
    const clipX = beatsToPx(clip.startBeat, this._ppb) - this._scrollLeft + TRACK_HEADER_W
    const clipW = beatsToPx(clip.duration, this._ppb)

    // Off-screen culling
    if (clipX + clipW < TRACK_HEADER_W) return
    if (clipX > w) return

    const clipPad = 2
    const clipH = TRACK_H - clipPad * 2
    const clipDrawY = trackY + clipPad

    // Check if drag preview modifies this clip
    let drawX = clipX
    let drawW = clipW
    if (this._drag && this._drag.clipId === clip.id) {
      const deltaBeats = (this._drag.currentX - this._drag.startX) / this._ppb
      if (this._drag.type === 'body') {
        const newStart = Math.max(0, this._drag.origStartBeat + deltaBeats)
        drawX = beatsToPx(newStart, this._ppb) - this._scrollLeft + TRACK_HEADER_W
      } else if (this._drag.type === 'trim-left') {
        const newOffset = this._drag.origOffset + deltaBeats
        const newDuration = this._drag.origDuration - deltaBeats
        if (newDuration > 0.1) {
          drawX = beatsToPx(clip.startBeat + deltaBeats, this._ppb) - this._scrollLeft + TRACK_HEADER_W
          drawW = beatsToPx(newDuration, this._ppb)
        }
      } else if (this._drag.type === 'trim-right') {
        const newDuration = Math.max(0.1, this._drag.origDuration + deltaBeats)
        drawW = beatsToPx(newDuration, this._ppb)
      }
    }

    // Clip body
    const tint = c[trackToken(trackIndex)]
    this._paintClipFrame(ctx, drawX, clipDrawY, drawW, clipH, tint, this._drag?.clipId === clip.id)

    // Clip label
    const label = clip.name || (clip.file ? clip.file.split('/').pop() : 'clip')
    ctx.fillStyle = c['canvas-clip-ink']
    ctx.font = canvasFont(11, c['font-ui'], '600')
    ctx.save()
    ctx.rect(drawX, clipDrawY, drawW, clipH)
    ctx.clip()
    ctx.fillText(label, drawX + 5, clipDrawY + 12)

    // Waveform or placeholder
    if (this._audioStore.isLodReady(clip.file)) {
      this._drawWaveform(ctx, clip, drawX, trackY, drawW, state)
    } else {
      ctx.fillStyle = withAlpha(c['canvas-clip-ink'], 0.15)
      ctx.fillRect(drawX + 1, clipDrawY + 1, drawW - 2, clipH - 2)
      ctx.fillStyle = c['canvas-clip-ink']
      ctx.font = canvasFont(10, c['font-ui'])
      ctx.fillText('Loading...', drawX + 5, clipDrawY + clipH / 2 + 4)
    }

    ctx.restore()
  }

  // Solid track-colour body with a darkened name band, so --canvas-clip-ink
  // reads on every track colour in every theme. Outline is 2px ink when active.
  _paintClipFrame(ctx, x, y, w, h, tint, active) {
    const c = this._c
    ctx.fillStyle = tint
    ctx.fillRect(x, y, w, h)
    ctx.fillStyle = shade(0.42)
    ctx.fillRect(x, y, w, 16)
    ctx.strokeStyle = active ? c['canvas-clip-ink'] : withAlpha(c['canvas-clip-ink'], 0.35)
    ctx.lineWidth = active ? 2 : 1
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1)
  }

  _drawWaveform(ctx, clip, clipX, trackY, clipW, state) {
    const spp = samplesPerPixel(this._ppb, state.bpm, state.sampleRate)
    const level = selectLodLevel(spp)
    const lod = this._audioStore.getLod(clip.file, level)
    if (!lod) return

    const clipPad = 2
    const clipDrawY = trackY + clipPad
    const clipH = TRACK_H - clipPad * 2
    const midY = clipDrawY + clipH / 2
    const halfH = (clipH - 18) / 2 // leave room for label

    const secPerBeat = 60 / state.bpm
    const startSample = (clip.offset || 0) * state.sampleRate * secPerBeat
    const maxPx = Math.min(clipW, this._canvas.width - clipX)
    const rmsInk = withAlpha(this._c['canvas-clip-ink'], 0.5)
    const peakInk = withAlpha(this._c['canvas-clip-ink'], 0.85)

    for (let px = 0; px < maxPx; px++) {
      const sampleIdx = startSample + px * spp
      const bucket = Math.floor(sampleIdx / level)
      if (bucket * 2 + 1 >= lod.length) break

      const peak = lod[bucket * 2]
      const rms  = lod[bucket * 2 + 1]

      // RMS bar
      ctx.strokeStyle = rmsInk
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(clipX + px, midY - rms * halfH)
      ctx.lineTo(clipX + px, midY + rms * halfH)
      ctx.stroke()

      // Peak markers
      ctx.strokeStyle = peakInk
      ctx.beginPath()
      ctx.moveTo(clipX + px, midY - peak * halfH)
      ctx.lineTo(clipX + px, midY - peak * halfH + 1)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(clipX + px, midY + peak * halfH)
      ctx.lineTo(clipX + px, midY + peak * halfH - 1)
      ctx.stroke()
    }
  }

  _drawMidiClip(ctx, clip, trackY, trackIndex = 0) {
    const c = this._c
    const w = this._canvas.width
    const clipX = beatsToPx(clip.startBeat, this._ppb) - this._scrollLeft + TRACK_HEADER_W
    const clipW = beatsToPx(clip.duration || 4, this._ppb)
    if (clipX + clipW < TRACK_HEADER_W || clipX > w) return

    const pad = 2
    const clipH = TRACK_H - pad * 2
    const clipDrawY = trackY + pad

    // Body
    this._paintClipFrame(ctx, clipX, clipDrawY, clipW, clipH, c[trackToken(trackIndex)], false)

    // Label
    ctx.fillStyle = c['canvas-clip-ink']
    ctx.font = canvasFont(11, c['font-ui'], '600')
    ctx.save()
    ctx.rect(clipX, clipDrawY, clipW, clipH)
    ctx.clip()
    ctx.fillText(clip.name || 'MIDI', clipX + 5, clipDrawY + 12)

    // Mini note bars
    const notes = clip.notes || []
    if (notes.length) {
      const pitches = notes.map(n => n.pitch)
      const minP = Math.min(...pitches)
      const maxP = Math.max(...pitches)
      const pitchRange = Math.max(1, maxP - minP)
      const noteAreaH = clipH - 14

      for (const note of notes) {
        const nx = clipX + beatsToPx(note.startBeat, this._ppb)
        const nw = Math.max(1, beatsToPx(note.duration, this._ppb) - 1)
        const ny = clipDrawY + 14 + (1 - (note.pitch - minP) / pitchRange) * (noteAreaH - 2)
        if (nx > clipX && nx < clipX + clipW) {
          ctx.fillStyle = c['canvas-clip-ink']
          ctx.fillRect(nx, ny, nw, 2)
        }
      }
    }

    ctx.restore()
  }

  _drawPlayhead(ctx, state) {
    const x = beatsToPx(this._playheadBeat, this._ppb) - this._scrollLeft + TRACK_HEADER_W
    if (x < TRACK_HEADER_W || x > this._canvas.width) return

    ctx.strokeStyle = this._c['canvas-playhead']
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(x, RULER_H)
    ctx.lineTo(x, this._canvas.height)
    ctx.stroke()
  }

  // ── Track headers ────────────────────────────────────────────────────────────

  _updateTrackHeaders(state) {
    const tracks = state.tracks || []
    const items = this._headerList.querySelectorAll('.track-header-item')

    // Add missing divs
    while (this._headerList.children.length < tracks.length) {
      const div = document.createElement('div')
      div.className = 'track-header-item'

      const name = document.createElement('span')
      name.className = 'track-name'

      const muteBtn = document.createElement('button')
      muteBtn.className = 'mute-btn btn btn--toggle'
      muteBtn.textContent = 'M'
      muteBtn.title = 'Mute'

      const soloBtn = document.createElement('button')
      soloBtn.className = 'solo-btn btn btn--toggle'
      soloBtn.textContent = 'S'
      soloBtn.title = 'Solo'

      const midiChSel = document.createElement('select')
      midiChSel.className = 'track-midi-ch'
      const omniOpt = document.createElement('option')
      omniOpt.value = ''
      omniOpt.textContent = 'Omni'
      midiChSel.appendChild(omniOpt)
      for (let ch = 0; ch < 16; ch++) {
        const opt = document.createElement('option')
        opt.value = String(ch)
        opt.textContent = String(ch + 1)
        midiChSel.appendChild(opt)
      }

      const instrumentChip = document.createElement('button')
      instrumentChip.className = 'track-instrument-chip'

      const instrumentGear = document.createElement('button')
      instrumentGear.className = 'track-instrument-gear'
      instrumentGear.textContent = '⚙'

      div.append(name, muteBtn, soloBtn, midiChSel, instrumentChip, instrumentGear)
      this._headerList.appendChild(div)
    }

    // Remove excess divs
    while (this._headerList.children.length > tracks.length) {
      this._headerList.removeChild(this._headerList.lastChild)
    }

    // Sync each header item
    const headerItems = this._headerList.querySelectorAll('.track-header-item')
    tracks.forEach((track, i) => {
      const item = headerItems[i]
      const nameEl = item.querySelector('.track-name')
      nameEl.textContent = track.name || 'Track'

      const top = RULER_H + i * TRACK_H - this._scrollTop
      item.style.top = top + 'px'
      item.style.height = TRACK_H + 'px'
      item.style.position = 'absolute'
      item.style.width = '100%'
      item.style.setProperty('--track-color', `var(--${trackToken(i)})`)

      // Channel lookup for mute/solo state
      const channel = state.mixer.channels.find(ch => ch.id === track.mixerChannelId)
      const muteBtn = item.querySelector('.mute-btn')
      const soloBtn = item.querySelector('.solo-btn')

      if (channel) {
        muteBtn.className = 'mute-btn btn btn--toggle' + (channel.mute ? ' active' : '')
        muteBtn.setAttribute('aria-pressed', String(!!channel.mute))
        soloBtn.className = 'solo-btn btn btn--toggle' + (channel.solo ? ' active' : '')
        soloBtn.setAttribute('aria-pressed', String(!!channel.solo))
        muteBtn.onclick = () => document.dispatchEvent(new CustomEvent('mixer-param', {
          detail: { channelId: channel.id, param: 'mute', value: !channel.mute }
        }))
        soloBtn.onclick = () => document.dispatchEvent(new CustomEvent('mixer-param', {
          detail: { channelId: channel.id, param: 'solo', value: !channel.solo }
        }))
      }

      const midiChSel = item.querySelector('.track-midi-ch')
      midiChSel.style.display = track.type === 'midi' ? '' : 'none'
      midiChSel.value = track.midiChannel ?? ''
      midiChSel.onchange = () => this._store.dispatch(
        SetTrackMidiChannel(track.id, midiChSel.value === '' ? null : Number(midiChSel.value))
      )

      // One compact line: the label opens the browser, the gear opens settings.
      // Both arm the track first, so "assign" always means "assign to this one".
      const instrumentChip = item.querySelector('.track-instrument-chip')
      const instrumentGear = item.querySelector('.track-instrument-gear')
      const isMidi = track.type === 'midi'
      instrumentChip.style.display = isMidi ? '' : 'none'
      instrumentGear.style.display = isMidi ? '' : 'none'
      if (isMidi) {
        const label = trackInstrumentLabel(track.instrument, this._packCatalog, this._fm1Installed)
        instrumentChip.textContent = label
        instrumentChip.title = `${label} — click to change`
        instrumentChip.className = 'track-instrument-chip' + (label.startsWith('Missing') ? ' missing' : '')
        const arm = () => document.dispatchEvent(new CustomEvent('track-selected', { detail: { trackId: track.id } }))
        instrumentChip.onclick = () => { arm(); document.dispatchEvent(new CustomEvent('open-instrument-browser')) }
        instrumentGear.title = 'Instrument settings'
        instrumentGear.onclick = () => { arm(); document.dispatchEvent(new CustomEvent('open-instrument-settings', { detail: { trackId: track.id } })) }
      }
    })
  }

  // ── Context menus ────────────────────────────────────────────────────────────

  _onWheel(e) {
    e.preventDefault()
    const state = this._store.getState()
    const tracks = state.tracks || []

    // Vertical
    const totalH = tracks.length * TRACK_H
    const visibleH = this._canvas.height - RULER_H - this._SB
    const maxScrollTop = Math.max(0, totalH - visibleH)
    this._scrollTop = Math.max(0, Math.min(maxScrollTop, this._scrollTop + e.deltaY * 0.5))

    // Horizontal (Shift+wheel or trackpad horizontal swipe)
    const totalW = this._getTotalBeats(state) * this._ppb
    const visibleW = this._canvas.width - TRACK_HEADER_W - this._SB
    const maxScrollLeft = Math.max(0, totalW - visibleW)
    this._scrollLeft = Math.max(0, Math.min(maxScrollLeft, this._scrollLeft + e.deltaX * 0.5))

    this.render()
  }

  _getTotalBeats(state) {
    let maxBeat = 64
    for (const track of state.tracks || []) {
      for (const clip of track.clips || []) {
        if (clip.type === 'midi' && clip.loop) continue
        maxBeat = Math.max(maxBeat, clip.startBeat + (clip.duration || 0))
      }
    }
    return maxBeat + 16
  }

  _updateScrollbars(state) {
    const tracks = state.tracks || []
    const SB = this._SB
    const w = this._canvas.width
    const h = this._canvas.height

    // ── Vertical ──
    const totalH = tracks.length * TRACK_H
    const viewH  = h - RULER_H - SB
    if (totalH > viewH) {
      const trackH  = viewH
      const thumbH  = Math.max(24, (viewH / totalH) * trackH)
      const thumbTop = (this._scrollTop / (totalH - viewH)) * (trackH - thumbH)
      this._vScrollTrack.style.display = ''
      this._vScrollThumb.style.height = thumbH + 'px'
      this._vScrollThumb.style.top    = thumbTop + 'px'
    } else {
      this._vScrollTrack.style.display = 'none'
      this._scrollTop = 0
    }

    // ── Horizontal ──
    const totalW = this._getTotalBeats(state) * this._ppb
    const viewW  = w - TRACK_HEADER_W - SB
    if (totalW > viewW) {
      const trackW  = viewW
      const thumbW  = Math.max(24, (viewW / totalW) * trackW)
      const thumbLeft = (this._scrollLeft / (totalW - viewW)) * (trackW - thumbW)
      this._hScrollTrack.style.display = ''
      this._hScrollThumb.style.width = thumbW + 'px'
      this._hScrollThumb.style.left  = thumbLeft + 'px'
    } else {
      this._hScrollTrack.style.display = 'none'
      this._scrollLeft = 0
    }
  }

  _setupScrollbarDrag(thumb, axis) {
    thumb.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const startMouse = axis === 'v' ? e.clientY : e.clientX
      const startScroll = axis === 'v' ? this._scrollTop : this._scrollLeft

      const onMove = (me) => {
        const delta = (axis === 'v' ? me.clientY : me.clientX) - startMouse
        const state = this._store.getState()
        const tracks = state.tracks || []
        const SB = this._SB

        if (axis === 'v') {
          const totalH = tracks.length * TRACK_H
          const viewH  = this._canvas.height - RULER_H - SB
          const thumbH = Math.max(24, (viewH / totalH) * viewH)
          const ratio  = delta / (viewH - thumbH)
          this._scrollTop = Math.max(0, Math.min(totalH - viewH, startScroll + ratio * (totalH - viewH)))
        } else {
          const totalW = this._getTotalBeats(state) * this._ppb
          const viewW  = this._canvas.width - TRACK_HEADER_W - SB
          const thumbW = Math.max(24, (viewW / totalW) * viewW)
          const ratio  = delta / (viewW - thumbW)
          this._scrollLeft = Math.max(0, Math.min(totalW - viewW, startScroll + ratio * (totalW - viewW)))
        }
        this.render()
      }

      const onUp = () => {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup',   onUp)
      }
      document.addEventListener('mousemove', onMove)
      document.addEventListener('mouseup',   onUp)
    })
  }

  _onContextMenu(e) {
    e.preventDefault()
    const state = this._store.getState()
    const tracks = state.tracks || []
    const mx = e.offsetX
    const my = e.offsetY


    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i]
      const trackY = RULER_H + i * TRACK_H - this._scrollTop
      if (my < trackY || my > trackY + TRACK_H) continue

      // Check if clicking on a clip
      for (const clip of track.clips || []) {
        if (clip.type === 'midi' && clip.loop) continue
        const hit = hitTestClip(clip, mx, trackY, this._ppb, this._scrollLeft, TRACK_HEADER_W, TRACK_H)
        if (hit) {
          const items = [
            { label: '⧉ Duplicate', action: () => this._store.dispatch(DuplicateClip(track.id, clip.id)) },
            { label: '⟺ Tile Across Track', action: () => this._store.dispatch(TileClip(track.id, clip.id)) },
            { label: '— Remove Clip', action: () => this._store.dispatch(RemoveClip(track.id, clip.id)) },
            { label: '✕ Remove Track', danger: true, action: () => this._store.dispatch(RemoveTrack(track.id)) },
          ]
          _showCtxMenu(e.clientX, e.clientY, items)
          return
        }
      }

      // Clicking on empty track area
      _showCtxMenu(e.clientX, e.clientY, [
        { label: '+ Add Sample', action: () => document.dispatchEvent(new CustomEvent('add-sample-to-track', { detail: { trackId: track.id } })) },
        { label: '✕ Remove Track', danger: true, action: () => this._store.dispatch(RemoveTrack(track.id)) },
      ])
      return
    }

    // Right-click on empty canvas space (below all tracks)
    _showCtxMenu(e.clientX, e.clientY, [
      { label: '+ Add Audio Track', action: () => document.dispatchEvent(new CustomEvent('add-audio-track')) },
      { label: '+ Add MIDI Track',  action: () => document.dispatchEvent(new CustomEvent('add-midi-track')) },
    ])
  }

  _onHeaderContextMenu(e) {
    e.preventDefault()
    // Find which track header was right-clicked
    const item = e.target.closest('.track-header-item')
    if (!item) return
    const state = this._store.getState()
    const tracks = state.tracks || []
    const headers = Array.from(this._headerList.querySelectorAll('.track-header-item'))
    const idx = headers.indexOf(item)
    if (idx < 0 || idx >= tracks.length) return
    const track = tracks[idx]
    _showCtxMenu(e.clientX, e.clientY, [
      { label: '✕ Remove Track', danger: true, action: () => this._store.dispatch(RemoveTrack(track.id)) },
    ])
  }

  // ── Mouse interaction ────────────────────────────────────────────────────────

  _onMouseDown(e) {
    const state = this._store.getState()
    const tracks = state.tracks || []
    const mx = e.offsetX
    const my = e.offsetY

    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i]
      const trackY = RULER_H + i * TRACK_H - this._scrollTop

      if (my < trackY || my > trackY + TRACK_H) continue
      this._selectedTrackId = track.id
      document.dispatchEvent(new CustomEvent('track-selected', { detail: { trackId: track.id } }))

      const clips = track.clips || []
      for (const clip of clips) {
        if (clip.type !== 'audio') continue
        const hitType = hitTestClip(clip, mx, trackY, this._ppb, this._scrollLeft, TRACK_HEADER_W, TRACK_H)
        if (hitType) {
          this._drag = {
            type: hitType,
            clipId: clip.id,
            trackId: track.id,
            startX: mx,
            currentX: mx,
            origStartBeat: clip.startBeat,
            origOffset: clip.offset || 0,
            origDuration: clip.duration
          }
          return
        }
      }
    }
  }

  _onDblClick(e) {
    const state = this._store.getState()
    const tracks = state.tracks || []
    const mx = e.offsetX
    const my = e.offsetY

    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i]
      const trackY = RULER_H + i * TRACK_H - this._scrollTop
      if (my < trackY || my > trackY + TRACK_H) continue

      for (const clip of track.clips || []) {
        if (clip.type === 'midi' && !clip.loop) {
          const clipX = beatsToPx(clip.startBeat, this._ppb) - this._scrollLeft + TRACK_HEADER_W
          const clipW = beatsToPx(clip.duration || 4, this._ppb)
          if (mx >= clipX && mx <= clipX + clipW) {
            document.dispatchEvent(new CustomEvent('open-piano-roll', {
              detail: { trackId: track.id, clipId: clip.id, clipName: clip.name || 'MIDI' }
            }))
            return
          }
        }
      }
    }
  }

  _onMouseMove(e) {
    if (!this._drag) return
    this._drag.currentX = e.offsetX
    this.render()
  }

  _onMouseUp(e) {
    if (!this._drag) return

    const drag = this._drag
    this._drag = null

    const deltaBeats = (e.offsetX - drag.startX) / this._ppb

    if (drag.type === 'body') {
      const newStartBeat = Math.max(0, drag.origStartBeat + deltaBeats)
      this._store.dispatch(MoveClip(drag.trackId, drag.clipId, newStartBeat))
    } else if (drag.type === 'trim-left') {
      const newOffset = drag.origOffset + deltaBeats
      const newDuration = Math.max(0.1, drag.origDuration - deltaBeats)
      this._store.dispatch(TrimClip(drag.trackId, drag.clipId, newOffset, newDuration))
    } else if (drag.type === 'trim-right') {
      const newDuration = Math.max(0.1, drag.origDuration + deltaBeats)
      this._store.dispatch(TrimClip(drag.trackId, drag.clipId, drag.origOffset, newDuration))
    }
  }
}

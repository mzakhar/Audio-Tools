/**
 * effect-dialog.js
 * Native <dialog> for Mixer insert slots:
 *   - Picker mode: add Built-in FX, Web FX Plugin, or Native VST3 FX Plugin.
 *   - Editor mode: tweak live parameters, toggle bypass, open VST3 Native GUI, or remove insert.
 */

import { openDialog, closeDialog } from '../ui/dialog.js'
import { pluginEffectParamsFor } from '../../../shared/plugin-contract.js'
import { AddEffect, RemoveEffect, SetEffectParam, SetEffectPluginState } from '../store/ProjectStore.js'

export const EFFECT_DIALOG_ID = 'effect-dialog'

const BUILTIN_FX = [
  {
    type: 'eq3',
    name: '3-Band EQ',
    sub: 'Built-in',
    defaults: { lowGain: 0, midGain: 0, highGain: 0 },
    params: [
      { id: 'lowGain', label: 'Low', min: -12, max: 12, step: 0.5, unit: 'dB' },
      { id: 'midGain', label: 'Mid', min: -12, max: 12, step: 0.5, unit: 'dB' },
      { id: 'highGain', label: 'High', min: -12, max: 12, step: 0.5, unit: 'dB' },
    ],
  },
  {
    type: 'compressor',
    name: 'Compressor',
    sub: 'Built-in',
    defaults: { threshold: -24, ratio: 4, attack: 0.003, release: 0.25, knee: 30 },
    params: [
      { id: 'threshold', label: 'Threshold', min: -60, max: 0, step: 1, unit: 'dB' },
      { id: 'ratio', label: 'Ratio', min: 1, max: 20, step: 0.5, unit: ':1' },
      { id: 'attack', label: 'Attack', min: 0.001, max: 0.5, step: 0.001, unit: 's' },
      { id: 'release', label: 'Release', min: 0.02, max: 1, step: 0.01, unit: 's' },
      { id: 'knee', label: 'Knee', min: 0, max: 40, step: 1, unit: 'dB' },
    ],
  },
  {
    type: 'gain',
    name: 'Utility Gain',
    sub: 'Built-in',
    defaults: { gain: 1 },
    params: [
      { id: 'gain', label: 'Gain', min: 0, max: 2, step: 0.01, unit: 'x' },
    ],
  },
]

export class EffectDialog {
  /**
   * @param {object} deps
   *  store           ProjectStore
   *  registry        createPluginRegistry()
   *  getEffectNode(channelId, effectId)
   *  openPluginManager()
   */
  constructor(deps) {
    this.deps = deps
    this.el = document.getElementById(EFFECT_DIALOG_ID)
    if (!this.el) return
    this.titleEl = this.el.querySelector('#efx-title')
    this.bodyEl = this.el.querySelector('#efx-body')
  }

  openPicker(trackId) {
    if (!this.el || this.el.open) return
    if (!openDialog(EFFECT_DIALOG_ID)) return
    const track = this.deps.store.getState().tracks.find(t => t.id === trackId)
    if (this.titleEl) this.titleEl.textContent = `ADD INSERT · ${track?.name || 'Track'}`
    this.bodyEl.innerHTML = ''

    const addSection = (heading, items) => {
      if (!items.length) return
      const h = document.createElement('div')
      h.className = 'pm-section-label'
      h.textContent = heading
      this.bodyEl.appendChild(h)

      const list = document.createElement('ul')
      list.className = 'pm-list'
      for (const item of items) {
        const li = document.createElement('li')
        li.className = 'pm-row'
        const info = document.createElement('div')
        info.className = 'pm-row-info'
        const name = document.createElement('span')
        name.className = 'pm-row-name'
        name.textContent = item.name
        const meta = document.createElement('span')
        meta.className = 'pm-row-meta'
        meta.textContent = item.meta
        info.append(name, meta)

        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'btn pm-small-btn'
        btn.textContent = 'ADD'
        btn.onclick = () => {
          item.onAdd()
          closeDialog(EFFECT_DIALOG_ID)
        }
        li.append(info, btn)
        list.appendChild(li)
      }
      this.bodyEl.appendChild(list)
    }

    const effects = this.deps.registry.effects()
    const vst3Fx = effects.filter(p => p.format === 'vst3')
    const webFx = effects.filter(p => p.format === 'web')

    addSection('VST3 PLUGINS', vst3Fx.map(p => ({
      name: p.name,
      meta: `VST3 · ${p.parameters.length} params`,
      onAdd: () => this.deps.store.dispatch(AddEffect(trackId, 'plugin', pluginEffectParamsFor(p))),
    })))

    addSection('WEB PLUGINS', webFx.map(p => ({
      name: p.name,
      meta: `WEB · ${p.parameters.length} params`,
      onAdd: () => this.deps.store.dispatch(AddEffect(trackId, 'plugin', pluginEffectParamsFor(p))),
    })))

    addSection('BUILT-IN EFFECTS', BUILTIN_FX.map(fx => ({
      name: fx.name,
      meta: fx.sub,
      onAdd: () => this.deps.store.dispatch(AddEffect(trackId, fx.type, { ...fx.defaults })),
    })))

    const footer = document.createElement('div')
    footer.className = 'dlg-row'
    const manageBtn = document.createElement('button')
    manageBtn.type = 'button'
    manageBtn.className = 'btn'
    manageBtn.textContent = 'PLUGIN MANAGER…'
    manageBtn.onclick = () => {
      closeDialog(EFFECT_DIALOG_ID)
      this.deps.openPluginManager?.()
    }
    footer.appendChild(manageBtn)
    this.bodyEl.appendChild(footer)
  }

  openEditor(trackId, effectId) {
    if (!this.el || this.el.open) return
    const track = this.deps.store.getState().tracks.find(t => t.id === trackId)
    const effect = track?.effects?.find(e => e.id === effectId)
    if (!track || !effect) return
    if (!openDialog(EFFECT_DIALOG_ID)) return

    const effectName = effect.type === 'plugin'
      ? (effect.params?.name || effect.params?.pluginId || 'Plugin')
      : (BUILTIN_FX.find(f => f.type === effect.type)?.name || effect.type.toUpperCase())
    if (this.titleEl) this.titleEl.textContent = `${effectName} · ${track.name || 'Track'}`
    this.bodyEl.innerHTML = ''

    const topRow = document.createElement('div')
    topRow.className = 'dlg-row'

    if (effect.type === 'plugin') {
      const bypassBtn = document.createElement('button')
      bypassBtn.type = 'button'
      bypassBtn.className = 'btn btn--toggle' + (effect.params?.bypass ? ' active' : '')
      bypassBtn.textContent = effect.params?.bypass ? 'BYPASSED' : 'ACTIVE'
      bypassBtn.onclick = () => {
        const cur = this.deps.store.getState().tracks.find(t => t.id === trackId)?.effects?.find(e => e.id === effectId)
        const next = !cur?.params?.bypass
        this.deps.store.dispatch(SetEffectParam(trackId, effectId, 'bypass', next))
        bypassBtn.classList.toggle('active', next)
        bypassBtn.textContent = next ? 'BYPASSED' : 'ACTIVE'
      }
      topRow.appendChild(bypassBtn)

      if (effect.params?.format === 'vst3') {
        const guiBtn = document.createElement('button')
        guiBtn.type = 'button'
        guiBtn.className = 'btn'
        guiBtn.textContent = 'OPEN NATIVE GUI'
        guiBtn.disabled = !this.deps.registry.hasNativeBridge()
        guiBtn.onclick = async () => {
          const node = this.deps.getEffectNode?.(track.mixerChannelId, effectId)
          if (!node?.openEditor) return
          guiBtn.disabled = true
          guiBtn.textContent = 'EDITOR OPEN…'
          try {
            const snap = await node.openEditor(this.deps.registry.audioConfig?.() || {})
            if (snap) {
              this.deps.store.dispatch(SetEffectPluginState(trackId, effectId, snap.stateBase64, snap.params))
            }
          } finally {
            guiBtn.disabled = false
            guiBtn.textContent = 'OPEN NATIVE GUI'
          }
        }
        topRow.appendChild(guiBtn)
      }
    }

    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'btn btn--danger'
    removeBtn.textContent = 'REMOVE'
    removeBtn.onclick = () => {
      this.deps.store.dispatch(RemoveEffect(trackId, effectId))
      closeDialog(EFFECT_DIALOG_ID)
    }
    topRow.appendChild(removeBtn)
    this.bodyEl.appendChild(topRow)

    // Parameter sliders
    const paramsList = document.createElement('div')
    paramsList.className = 'pm-params-grid'

    let paramDefs = []
    let currentValues = {}
    if (effect.type === 'plugin') {
      const desc = this.deps.registry.byId(effect.params?.pluginId)
      paramDefs = desc?.parameters || Object.keys(effect.params?.values || {}).map(k => ({
        id: k, label: k, min: 0, max: 1, step: 0.01, unit: '',
      }))
      currentValues = effect.params?.values || {}
      if (effect.params?.format === 'vst3' && !this.deps.registry.hasNativeBridge()) {
        const warn = document.createElement('p')
        warn.className = 'dlg-note'
        warn.textContent = 'VST3 plugin — bypassed in Web mode. Open in Synth Desktop to process audio.'
        this.bodyEl.appendChild(warn)
      }
    } else {
      const def = BUILTIN_FX.find(f => f.type === effect.type)
      paramDefs = def?.params || []
      currentValues = effect.params || {}
    }

    for (const p of paramDefs.slice(0, 32)) {
      const row = document.createElement('label')
      row.className = 'pm-param-row'
      const lbl = document.createElement('span')
      lbl.className = 'pm-param-label'
      lbl.textContent = p.label || p.name || p.id

      const slider = document.createElement('input')
      slider.type = 'range'
      slider.min = p.min
      slider.max = p.max
      slider.step = p.step
      const val = currentValues[p.id] ?? p.defaultValue ?? p.min
      slider.value = val

      const readout = document.createElement('span')
      readout.className = 'pm-param-val'
      const fmt = v => `${Number(v).toFixed(p.step < 0.05 ? 2 : 1)}${p.unit ? ' ' + p.unit : ''}`
      readout.textContent = fmt(val)

      slider.addEventListener('input', () => {
        const next = parseFloat(slider.value)
        readout.textContent = fmt(next)
        this.deps.store.dispatch(SetEffectParam(trackId, effectId, p.id, next))
      })

      row.append(lbl, slider, readout)
      paramsList.appendChild(row)
    }

    this.bodyEl.appendChild(paramsList)
  }
}

/**
 * plugin-manager-dialog.js
 * Native <dialog> for managing DAW plugins (Web Audio + Electron Desktop VST3).
 */

import { openDialog, closeDialog } from '../ui/dialog.js'
import { pluginInstrumentFor, pluginEffectParamsFor } from '../../../shared/plugin-contract.js'

export const PLUGINS_DIALOG_ID = 'plugins-dialog'

const FILTERS = [
  { id: 'all', label: 'ALL' },
  { id: 'instrument', label: 'INSTRUMENTS' },
  { id: 'effect', label: 'EFFECTS' },
  { id: 'vst3', label: 'VST3' },
  { id: 'web', label: 'WEB' },
]

export class PluginManagerDialog {
  /**
   * @param {object} deps
   *  registry        createPluginRegistry() instance
   *  onLoadInstrument(instrumentDescriptor)
   *  onInsertEffect(effectParams)
   */
  constructor(deps) {
    this.deps = deps
    this.filter = 'all'
    this.query = ''
    this.scanning = false
    this.statusMsg = ''
    this.el = document.getElementById(PLUGINS_DIALOG_ID)
    if (!this.el) return

    this.statusEl = this.el.querySelector('#pm-status')
    this.foldersSection = this.el.querySelector('#pm-folders-section')
    this.foldersEl = this.el.querySelector('#pm-folders')
    this.audioSection = this.el.querySelector('#pm-audio-section')
    this.audioInEl = this.el.querySelector('#pm-audio-in')
    this.audioOutEl = this.el.querySelector('#pm-audio-out')
    this.addFolderBtn = this.el.querySelector('#pm-add-folder-btn')
    this.scanBtn = this.el.querySelector('#pm-scan-btn')
    this.searchEl = this.el.querySelector('#pm-search')
    this.filtersEl = this.el.querySelector('#pm-filters')
    this.listEl = this.el.querySelector('#pm-list')

    for (const f of FILTERS) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ib-chip'
      btn.dataset.filter = f.id
      btn.textContent = f.label
      btn.onclick = () => { this.filter = f.id; this.render() }
      this.filtersEl?.appendChild(btn)
    }

    this.searchEl?.addEventListener('input', () => {
      this.query = this.searchEl.value || ''
      this.renderList()
    })

    this.addFolderBtn?.addEventListener('click', async () => {
      await this.deps.registry.addFolder()
      this.render()
    })

    this.scanBtn?.addEventListener('click', () => this.runScan())

    this.audioInEl?.addEventListener('change', () => {
      const val = this.audioInEl.value
      if (val === 'none') this.deps.registry.setAudioConfig({ inputDeviceId: 'none', enableInput: false })
      else if (val === '') this.deps.registry.setAudioConfig({ inputDeviceId: null, enableInput: true })
      else this.deps.registry.setAudioConfig({ inputDeviceId: Number(val), enableInput: true })
    })

    this.audioOutEl?.addEventListener('change', () => {
      const val = this.audioOutEl.value
      this.deps.registry.setAudioConfig({ outputDeviceId: val === '' ? null : Number(val) })
    })

    this._unsub = this.deps.registry?.subscribe?.(() => {
      if (this.el?.open) this.render()
    })
  }

  async open() {
    if (!this.el || this.el.open) return
    if (!openDialog(PLUGINS_DIALOG_ID)) return
    this.statusMsg = ''
    this.render()
    await this.deps.registry.refresh()
    if (this.el.open) this.render()
    this.searchEl?.focus()
  }

  async runScan() {
    if (this.scanning) return
    this.scanning = true
    this.statusMsg = 'Scanning VST3 folders…'
    this.renderStatus()
    if (this.scanBtn) this.scanBtn.disabled = true
    try {
      const res = await this.deps.registry.scan()
      const vst3Count = (res?.plugins || []).filter(p => p.format === 'vst3').length
      const errCount = (res?.errors || []).length
      this.statusMsg = errCount
        ? `Scan complete: ${vst3Count} VST3 plugin(s) found (${errCount} skipped).`
        : `Scan complete: ${vst3Count} VST3 plugin(s) found.`
    } catch (err) {
      this.statusMsg = `Scan failed: ${err.message}`
    } finally {
      this.scanning = false
      if (this.scanBtn) this.scanBtn.disabled = false
      if (this.el?.open) this.render()
    }
  }

  render() {
    if (!this.el) return
    this.renderStatus()
    this.renderFolders()
    this.renderAudioDevices()
    this.filtersEl?.querySelectorAll('.ib-chip').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.filter === this.filter)
    })
    this.renderList()
  }

  renderAudioDevices() {
    if (!this.audioSection || !this.audioInEl || !this.audioOutEl) return
    const devs = this.deps.registry.audioDevices?.() || { available: false, inputs: [], outputs: [] }
    const show = this.deps.registry.hasNativeBridge() && Boolean(devs.available)
    this.audioSection.hidden = !show
    if (!show) return

    const prefs = this.deps.registry.audioConfig?.() || {}
    const fill = (sel, items, defaults, current) => {
      sel.innerHTML = ''
      for (const [val, label] of defaults) {
        const opt = document.createElement('option')
        opt.value = val
        opt.textContent = label
        sel.appendChild(opt)
      }
      for (const d of items) {
        const opt = document.createElement('option')
        opt.value = String(d.id)
        const api = d.hostApi ? ` [${d.hostApi.replace('Windows ', '')}]` : ''
        opt.textContent = `${d.name}${api}`
        sel.appendChild(opt)
      }
      sel.value = current
    }

    const curIn = prefs.enableInput === false || prefs.inputDeviceId === 'none'
      ? 'none'
      : (prefs.inputDeviceId != null ? String(prefs.inputDeviceId) : '')
    const curOut = prefs.outputDeviceId != null ? String(prefs.outputDeviceId) : ''

    fill(this.audioInEl, devs.inputs || [], [['', 'Default Mic / Input'], ['none', 'None (Output only)']], curIn)
    fill(this.audioOutEl, devs.outputs || [], [['', 'Default Output']], curOut)
  }

  renderStatus() {
    if (!this.statusEl) return
    const reg = this.deps.registry
    const hasNative = reg.hasNativeBridge()
    const st = reg.nativeStatus()
    const vst3Count = reg.list().filter(p => p.format === 'vst3').length
    const webCount = reg.list().filter(p => p.format === 'web').length

    if (this.statusMsg) {
      this.statusEl.textContent = this.statusMsg
      return
    }
    if (!hasNative) {
      this.statusEl.textContent = `Web mode: ${webCount} Web Audio plugins ready. Native VST3 plugins require Synth Desktop.`
    } else if (st.available) {
      this.statusEl.textContent = `Desktop VST3 host connected (${st.backend || 'pedalboard'} ${st.version || ''}) · ${vst3Count} VST3, ${webCount} Web plugins.`
    } else {
      this.statusEl.textContent = `Desktop VST3 host unavailable (${st.error || 'install Python pedalboard'}). ${webCount} Web Audio plugins ready.`
    }
  }

  renderFolders() {
    if (!this.foldersSection || !this.foldersEl) return
    const hasNative = this.deps.registry.hasNativeBridge()
    this.foldersSection.hidden = !hasNative
    if (!hasNative) return

    this.foldersEl.innerHTML = ''
    const folders = this.deps.registry.folders()
    if (!folders.length) {
      const empty = document.createElement('p')
      empty.className = 'dlg-note'
      empty.textContent = 'No VST3 folders configured.'
      this.foldersEl.appendChild(empty)
      return
    }
    for (const folder of folders) {
      const row = document.createElement('div')
      row.className = 'pm-folder-row'
      const pathSpan = document.createElement('span')
      pathSpan.className = 'pm-folder-path'
      pathSpan.textContent = folder.path
      const badge = document.createElement('span')
      badge.className = 'pm-badge'
      badge.textContent = folder.exists ? (folder.builtin ? 'DEFAULT' : 'CUSTOM') : 'MISSING'
      row.append(pathSpan, badge)
      if (!folder.builtin) {
        const rm = document.createElement('button')
        rm.type = 'button'
        rm.className = 'btn pm-small-btn'
        rm.textContent = '×'
        rm.title = 'Remove folder'
        rm.onclick = async () => {
          await this.deps.registry.removeFolder(folder.path)
          this.render()
        }
        row.appendChild(rm)
      }
      this.foldersEl.appendChild(row)
    }
  }

  renderList() {
    if (!this.listEl) return
    this.listEl.innerHTML = ''
    const q = this.query.trim().toLowerCase()
    const items = this.deps.registry.list().filter(p => {
      if (this.filter === 'instrument' && !p.isInstrument) return false
      if (this.filter === 'effect' && !p.isEffect) return false
      if (this.filter === 'vst3' && p.format !== 'vst3') return false
      if (this.filter === 'web' && p.format !== 'web') return false
      if (q && !`${p.name} ${p.vendor} ${p.format}`.toLowerCase().includes(q)) return false
      return true
    })

    if (!items.length) {
      const empty = document.createElement('li')
      empty.className = 'pm-empty'
      empty.textContent = this.filter === 'vst3' && this.deps.registry.hasNativeBridge()
        ? 'No VST3 plugins scanned yet. Click RESCAN VST3 to discover installed plugins.'
        : 'No matching plugins.'
      this.listEl.appendChild(empty)
      return
    }

    for (const plugin of items) {
      const li = document.createElement('li')
      li.className = 'pm-row'

      const info = document.createElement('div')
      info.className = 'pm-row-info'
      const title = document.createElement('span')
      title.className = 'pm-row-name'
      title.textContent = plugin.name

      const meta = document.createElement('span')
      meta.className = 'pm-row-meta'
      const roles = [plugin.isInstrument ? 'INST' : null, plugin.isEffect ? 'FX' : null].filter(Boolean).join(' / ')
      meta.textContent = `${plugin.format.toUpperCase()} · ${roles} · ${plugin.parameters.length} params`
      info.append(title, meta)

      const actions = document.createElement('div')
      actions.className = 'pm-row-actions'

      if (plugin.isInstrument && this.deps.onLoadInstrument) {
        const loadBtn = document.createElement('button')
        loadBtn.type = 'button'
        loadBtn.className = 'btn pm-small-btn'
        loadBtn.textContent = 'USE INST'
        loadBtn.onclick = () => {
          this.deps.onLoadInstrument(pluginInstrumentFor(plugin))
          closeDialog(PLUGINS_DIALOG_ID)
        }
        actions.appendChild(loadBtn)
      }

      if (plugin.isEffect && this.deps.onInsertEffect) {
        const fxBtn = document.createElement('button')
        fxBtn.type = 'button'
        fxBtn.className = 'btn pm-small-btn'
        fxBtn.textContent = '+ INSERT'
        fxBtn.onclick = () => {
          this.deps.onInsertEffect(pluginEffectParamsFor(plugin))
          closeDialog(PLUGINS_DIALOG_ID)
        }
        actions.appendChild(fxBtn)
      }

      li.append(info, actions)
      this.listEl.appendChild(li)
    }
  }
}

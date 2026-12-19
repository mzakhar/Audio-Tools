/**
 * mixer-engine.js
 * Manages per-track GainNode + EffectChain + StereoPannerNode chains.
 * Each track's sources connect to MixerEngine.getOutput(channelId),
 * which feeds into AudioEngine.getMasterInput().
 *
 * Signal path: trackGain → effectChain → panNode → masterInput
 */
import AudioEngine from '../audio-engine.js'
import EffectChain from './effect-chain.js'

const _channels = new Map()  // channelId → { gain: GainNode, pan: StereoPannerNode, chainHandle: string }

const MixerEngine = {
  ensureChannel(channelId) {
    if (_channels.has(channelId)) return _channels.get(channelId)
    const ctx = AudioEngine.getContext()
    if (!ctx) throw new Error('AudioContext not initialized')

    const gain = ctx.createGain()
    const pan  = ctx.createStereoPanner()

    // Insert an effect chain between gain and pan
    // EffectChain.create wires: gain → (empty chain passthrough) → pan
    const chainHandle = EffectChain.create(ctx, gain, pan)

    pan.connect(AudioEngine.getMasterInput())

    const ch = { gain, pan, chainHandle, storeEffectMap: new Map() }
    _channels.set(channelId, ch)
    return ch
  },

  setVolume(channelId, value) {
    const ch = _channels.get(channelId)
    if (!ch) return
    // Ceiling matches the fader's own max — clamping at 1 made every notch
    // above 100% do nothing at all.
    ch.gain.gain.setTargetAtTime(Math.max(0, Math.min(1.5, value)), AudioEngine.getContext().currentTime, 0.01)
  },

  setPan(channelId, value) {
    const ch = _channels.get(channelId)
    if (!ch) return
    ch.pan.pan.setTargetAtTime(Math.max(-1, Math.min(1, value)), AudioEngine.getContext().currentTime, 0.01)
  },

  setMute(channelId, muted) {
    const ch = _channels.get(channelId)
    if (!ch) return
    const ctx = AudioEngine.getContext()
    ch.gain.gain.setTargetAtTime(muted ? 0 : 1, ctx.currentTime, 0.01)
  },

  setSolo(channelId, soloed, allChannelIds) {
    const anyOtherSoloed = soloed // if this one is being soloed, mute everything else
    allChannelIds.forEach(id => {
      const ch = _channels.get(id)
      if (!ch) return
      const ctx = AudioEngine.getContext()
      if (id === channelId) {
        ch.gain.gain.setTargetAtTime(1, ctx.currentTime, 0.01)
      } else {
        ch.gain.gain.setTargetAtTime(soloed ? 0 : 1, ctx.currentTime, 0.01)
      }
    })
  },

  /**
   * Add an effect to a channel's effect chain.
   * @param {string} channelId
   * @param {string} type  — 'eq3' | 'compressor' | 'gain'
   * @param {object} [params] — initial param values
   * @returns {string} effectId
   */
  addEffect(channelId, type, params) {
    const ch = this.ensureChannel(channelId)
    return EffectChain.addEffect(ch.chainHandle, type, params)
  },

  /**
   * Remove an effect from a channel's effect chain.
   * @param {string} channelId
   * @param {string} effectId
   */
  removeEffect(channelId, effectId) {
    const ch = _channels.get(channelId)
    if (!ch) return
    EffectChain.removeEffect(ch.chainHandle, effectId)
  },

  /**
   * Update a param on an effect in a channel's effect chain.
   * @param {string} channelId
   * @param {string} effectId
   * @param {string} param
   * @param {number} value
   */
  setEffectParam(channelId, effectId, param, value) {
    const ch = _channels.get(channelId)
    if (!ch) return
    EffectChain.setEffectParam(ch.chainHandle, effectId, param, value)
  },

  /**
   * Reconcile a channel's live EffectChain with the store's `track.effects[]`.
   * Preserves running plugin instances when id + type + pluginId match.
   */
  syncEffects(channelId, effects = []) {
    const ch = _channels.get(channelId)
    if (!ch) return
    const wanted = Array.isArray(effects) ? effects : []
    const sigOf = e => `${e.id}|${e.type}|${e.params?.pluginId || ''}|${e.params?.rack?.id || ''}`
    const prevSigs = [...ch.storeEffectMap.values()].map(v => v.sig)
    const nextSigs = wanted.map(sigOf)
    const sameOrder = prevSigs.length === nextSigs.length && prevSigs.every((s, i) => s === nextSigs[i])

    if (!sameOrder) {
      for (const entry of ch.storeEffectMap.values()) {
        try { EffectChain.removeEffect(ch.chainHandle, entry.chainEffectId) } catch (_) {}
      }
      ch.storeEffectMap.clear()
      for (const eff of wanted) {
        try {
          const chainEffectId = EffectChain.addEffect(ch.chainHandle, eff.type, eff.params || {})
          ch.storeEffectMap.set(eff.id, { chainEffectId, sig: sigOf(eff) })
        } catch (_) {}
      }
      return
    }

    // Same chain topology: push param/bypass updates in-place
    for (const eff of wanted) {
      const entry = ch.storeEffectMap.get(eff.id)
      if (!entry) continue
      if (eff.type === 'plugin') {
        EffectChain.setEffectParam(ch.chainHandle, entry.chainEffectId, 'bypass', Boolean(eff.params?.bypass))
        for (const [k, v] of Object.entries(eff.params?.values || {})) {
          EffectChain.setEffectParam(ch.chainHandle, entry.chainEffectId, k, v)
        }
      } else if (eff.type !== 'rack') {
        for (const [k, v] of Object.entries(eff.params || {})) {
          try { EffectChain.setEffectParam(ch.chainHandle, entry.chainEffectId, k, v) } catch (_) {}
        }
      }
    }
  },

  /** Return the live EffectChain node wrapper for a store effect id. */
  getEffectNode(channelId, storeEffectId) {
    const ch = _channels.get(channelId)
    if (!ch) return null
    const mapped = ch.storeEffectMap.get(storeEffectId)
    const targetId = mapped ? mapped.chainEffectId : storeEffectId
    return EffectChain.getEffectNode(ch.chainHandle, targetId)
  },

  getOutput(channelId) {
    const ch = this.ensureChannel(channelId)
    return ch.gain
  },

  destroyChannel(channelId) {
    const ch = _channels.get(channelId)
    if (!ch) return
    EffectChain.destroy(ch.chainHandle)
    ch.pan.disconnect()
    _channels.delete(channelId)
  },

  destroy() {
    _channels.forEach((_, id) => this.destroyChannel(id))
  }
}

export default MixerEngine

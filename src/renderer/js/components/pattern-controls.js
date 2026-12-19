import ProjectStore, { AddClip } from '../store/ProjectStore.js'
import { activePattern, listPatterns, nextPatternName, arrangementCopy } from '../sequencer/patterns.js'
import { newId } from '../utils/new-id.js'

let menuId = 0

// Shared shell for both loop surfaces. The owner resolves the relevant track and player.
export function createPatternControls(container, { getTrack, beatsPerBar, defaultBeats, select, beforeEdit = () => {} }) {
  const id = `pattern-actions-${++menuId}`
  container.innerHTML = `<label class="seq-field"><span class="micro-label">PATTERN</span><select aria-label="Pattern" title="Choose a pattern; changes at the next loop"></select></label>
    <button type="button" class="btn" popovertarget="${id}" title="Pattern actions" aria-label="Pattern actions">⋯</button>
    <div id="${id}" popover><button type="button" class="btn" data-action="new" title="Create an empty pattern">NEW</button>
    <button type="button" class="btn" data-action="duplicate" title="Copy the active pattern">DUPLICATE</button>
    <button type="button" class="btn" data-action="arrange" title="Append a copy to Arrange">TO ARRANGE</button></div>`
  const picker = container.querySelector('select')
  let pendingId = null, pendingTrackId = null
  const choose = (track, clipId) => {
    pendingId = clipId
    pendingTrackId = track.id
    select(track.id, clipId)
    refresh()
  }
  picker.addEventListener('change', () => { const track = getTrack(); if (track && picker.value) choose(track, picker.value) })
  container.addEventListener('click', e => {
    const action = e.target.closest('[data-action]')?.dataset.action
    if (!action) return
    beforeEdit()
    const track = getTrack()
    if (!track) return
    const pattern = activePattern(track)
    if (action === 'arrange') {
      if (pattern) ProjectStore.dispatch(AddClip(track.id, arrangementCopy(track, pattern, beatsPerBar(), newId())))
    } else {
      const clip = { id: newId(), type: 'midi', name: nextPatternName(track), loop: true, startBeat: 0,
        duration: pattern?.duration ?? defaultBeats(), notes: action === 'duplicate' ? (pattern?.notes ?? []).map(n => ({ ...n, id: newId() })) : [] }
      ProjectStore.dispatch(AddClip(track.id, clip))
      choose(track, clip.id)
    }
    container.querySelector('[popover]')?.hidePopover?.()
    refresh()
  })
  function refresh() {
    const track = getTrack(), patterns = listPatterns(track), selected = activePattern(track)
    if (pendingTrackId !== track?.id || selected?.id === pendingId || !patterns.some(p => p.id === pendingId)) pendingId = null
    if (patterns.length) {
      picker.replaceChildren(...patterns.map(pattern => {
        const option = document.createElement('option'); option.value = pattern.id; option.textContent = pattern.name || 'Pattern'; return option
      }))
      if (pendingId || selected) picker.value = pendingId ?? selected.id
    } else {
      const empty = document.createElement('option')
      empty.value = ''
      empty.textContent = '(no pattern)'
      picker.replaceChildren(empty)
    }
    picker.title = pendingId ? 'Queued for the next loop' : 'Choose a pattern; changes at the next loop'
    picker.disabled = !patterns.length
    for (const button of container.querySelectorAll('[data-action]')) button.disabled = !track || (button.dataset.action !== 'new' && !selected)
  }
  refresh()
  return { refresh }
}

import { openDialog, closeDialog } from '../ui/dialog.js'

export function createKitDialog({ state, selected, choose, create, rename, remove }) {
  const dialog = document.createElement('dialog')
  dialog.id = 'kit-dialog'
  dialog.innerHTML = `<form method="dialog"><h2>Kit</h2><label>Kit <select aria-label="Kit"></select></label>
    <label>Name <input aria-label="Kit name" maxlength="80"></label>
    <button type="button" data-action="new" title="Create an empty kit">New</button>
    <button type="button" data-action="duplicate" title="Copy this kit and its pads">Duplicate</button>
    <button type="button" data-action="rename" title="Rename this kit">Rename</button>
    <button type="button" data-action="delete" title="Delete this kit; tracks return to the default">Delete</button>
    <button type="button" data-action="close" title="Close kit dialog">Close</button></form>`
  document.body.append(dialog)
  const select = dialog.querySelector('select'), name = dialog.querySelector('input')
  const button = action => dialog.querySelector(`[data-action="${action}"]`)
  function render() {
    const kits = state()
    select.replaceChildren()
    const builtin = document.createElement('option')
    builtin.value = 'default-909'; builtin.textContent = kits['default-909']?.name || 'Drum Kit'; select.append(builtin)
    for (const kit of Object.values(kits)) {
      if (kit.id === 'default-909') continue
      const option = document.createElement('option'); option.value = kit.id; option.textContent = kit.name; select.append(option)
    }
    select.value = selected() || 'default-909'
    name.value = kits[select.value]?.name || 'Drum Kit'
    button('rename').disabled = button('delete').disabled = select.value === 'default-909'
  }
  select.addEventListener('change', () => { choose(select.value); render() })
  button('new').addEventListener('click', () => { create(false, name.value); render() })
  button('duplicate').addEventListener('click', () => { create(true, name.value); render() })
  button('rename').addEventListener('click', () => { rename(select.value, name.value); render() })
  button('delete').addEventListener('click', () => { remove(select.value); render() })
  button('close').addEventListener('click', () => closeDialog(dialog.id))
  return { open() { render(); openDialog(dialog.id) }, destroy() { dialog.remove() } }
}

import { describe, it, expect, vi } from 'vitest'
vi.mock('../src/renderer/js/ui/dialog.js', () => ({ openDialog: vi.fn(), closeDialog: vi.fn() }))
import { createKitDialog } from '../src/renderer/js/components/kit-dialog.js'

describe('kit dialog', () => {
  it('lists kits, chooses one, and forwards management actions', () => {
    const kits = { 'default-909': { id: 'default-909', name: 'Drums', slots: {} }, mine: { id: 'mine', name: 'Mine', slots: {} } }
    let selected = 'default-909'
    const choose = vi.fn(id => { selected = id }), create = vi.fn(), rename = vi.fn(), remove = vi.fn()
    const dialog = createKitDialog({ state: () => kits, selected: () => selected, choose, create, rename, remove })
    dialog.open()
    const root = document.getElementById('kit-dialog')
    const select = root.querySelector('select'), name = root.querySelector('input')
    expect(root.querySelector('[data-action=delete]').disabled).toBe(true)
    select.value = 'mine'; select.dispatchEvent(new Event('change'))
    expect(choose).toHaveBeenCalledWith('mine')
    name.value = 'Changed'
    root.querySelector('[data-action=rename]').click()
    expect(rename).toHaveBeenCalledWith('mine', 'Changed')
    root.querySelector('[data-action=duplicate]').click()
    expect(create).toHaveBeenCalledWith(true, 'Mine')
    root.querySelector('[data-action=delete]').click()
    expect(remove).toHaveBeenCalledWith('mine')
    dialog.destroy()
  })
})

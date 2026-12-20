import { createWebBridge, parsePairingCode } from '../agent/web-transport.js'
import { openDialog } from '../ui/dialog.js'

const DIALOG_ID = 'agent-connect-dialog'
const PAIRING_KEY = 'synth.agentPairing'
const MESSAGES = {
  connected: 'Connected to the agent.',
  offline: 'Agent unreachable. Retrying…',
  rejected: 'Pairing rejected. Run project_connect for a new code.',
  replaced: 'Pairing replaced. Run project_connect for a new code.'
}

export function createAgentConnectDialog({ onConnect }) {
  const dialog = document.getElementById(DIALOG_ID)
  const form = dialog.querySelector('form')
  const input = form.elements.code
  const disconnect = form.querySelector('[data-disconnect]')
  const status = form.querySelector('[role="status"]')
  let bridge

  function forgetPairing() {
    try { sessionStorage.removeItem(PAIRING_KEY) } catch { /* Storage may be blocked. */ }
  }

  function stop() {
    bridge?.close()
    bridge = undefined
    forgetPairing()
    disconnect.disabled = true
  }

  function connect(text) {
    const pairing = parsePairingCode(text)
    if (!pairing) {
      input.setAttribute('aria-invalid', 'true')
      status.textContent = 'Enter the pairing code from project_connect.'
      input.focus()
      return
    }
    input.removeAttribute('aria-invalid')
    bridge?.close()
    input.value = text.trim()
    try { sessionStorage.setItem(PAIRING_KEY, input.value) } catch { /* Storage may be blocked. */ }
    status.textContent = 'Connecting…'
    disconnect.disabled = false
    bridge = createWebBridge({ ...pairing, onStatus: next => {
      if (next === 'rejected' || next === 'replaced') stop()
      status.textContent = MESSAGES[next]
    } })
    onConnect(bridge)
  }

  form.addEventListener('submit', event => {
    event.preventDefault()
    connect(input.value)
  })
  disconnect.addEventListener('click', () => {
    stop()
    input.value = ''
    input.removeAttribute('aria-invalid')
    status.textContent = 'Disconnected.'
    input.focus()
  })

  return {
    open: () => openDialog(DIALOG_ID),
    resume() {
      let code
      try { code = sessionStorage.getItem(PAIRING_KEY) } catch { return }
      if (parsePairingCode(code)) connect(code)
      else if (code) forgetPairing()
    }
  }
}

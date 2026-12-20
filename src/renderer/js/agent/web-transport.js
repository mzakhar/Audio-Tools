export function parsePairingCode(text) {
  const match = typeof text === 'string' && /^(4781[1-9]|47820)-([A-Z2-7]{10})$/.exec(text.trim())
  return match ? { port: Number(match[1]), token: match[2] } : null
}

export function createWebBridge({
  port, token, fetch = globalThis.fetch, onStatus = () => {},
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
}) {
  const base = `http://127.0.0.1:${port}`
  const controller = new AbortController()
  const { signal } = controller
  const headers = { Authorization: `Bearer ${token}` }
  const options = { signal, cache: 'no-store', redirect: 'error', credentials: 'omit' }
  const post = message => fetch(`${base}/reply`, {
    ...options, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(message)
  })
  let started = false
  let status

  function report(next) {
    if (status === next) return
    status = next
    onStatus(next)
  }

  function rejected(response) {
    if (response.status !== 401 && response.status !== 409) return false
    controller.abort()
    report(response.status === 401 ? 'rejected' : 'replaced')
    return true
  }

  async function poll(handler) {
    let delay = 1000
    while (!signal.aborted) {
      try {
        const response = await fetch(`${base}/next`, { ...options, method: 'GET', headers })
        if (signal.aborted || rejected(response)) return
        if (response.status !== 200 && response.status !== 204) throw new Error(`HTTP ${response.status}`)
        const request = response.status === 200 ? await response.json() : null
        if (signal.aborted) return
        delay = 1000
        report('connected')
        if (request && !signal.aborted) await handler(request)
      } catch {
        if (signal.aborted) return
        report('offline')
        await sleep(delay)
        delay = Math.min(delay * 2, 10_000)
      }
    }
  }

  return {
    onRequest(handler) {
      if (started || signal.aborted) return
      started = true
      void poll(handler)
    },
    async reply(message) {
      if (signal.aborted) return
      const response = await post(message)
      // The agent may have timed out while the page was rendering.
      if (signal.aborted || rejected(response) || response.ok || response.status === 404) return
      if (response.status === 413) {
        const failure = await post({ id: message.id, ok: false, error: 'Synth web reply exceeds 64 MB' })
        if (!signal.aborted) rejected(failure)
        return
      }
      throw new Error(`HTTP ${response.status}`)
    },
    close: () => controller.abort()
  }
}

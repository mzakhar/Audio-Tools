// Synth agent MCP: newline-delimited JSON-RPC 2.0 over stdio. See specs/agent-mcp.md.
// Tool shape: { name, description, inputSchema, run(args, ctx) -> any JSON }.
import { createInterface } from 'node:readline'
import { resolve, relative, isAbsolute, dirname, sep } from 'node:path'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { sampleTools } from './sample-tools.js'
import { createProjectTools } from './project-tools.js'
import { createWebPeer, DEFAULT_ORIGINS } from './web-peer.js'

export const PROTOCOL_VERSION = '2025-06-18'

function escapes(root, target) {
  const r = relative(root, target)
  return r === '..' || r.startsWith('..' + sep) || isAbsolute(r)
}

/** Workspace path guard: inputs may be anywhere, outputs must stay inside the workspace. */
export function workspaceContext(workspace) {
  const root = resolve(workspace)
  return {
    workspace: root,
    resolveIn: (p) => {
      if (typeof p !== 'string' || !p) throw new Error('path is required')
      return isAbsolute(p) ? p : resolve(root, p)
    },
    resolveOut: (p) => {
      if (typeof p !== 'string' || !p) throw new Error('output path is required')
      const full = resolve(root, p)
      const outside = `output must stay inside the workspace: ${p}`
      if (escapes(root, full)) throw new Error(outside)
      mkdirSync(root, { recursive: true })
      let ancestor = full
      while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor)
      if (escapes(realpathSync(root), realpathSync(ancestor))) throw new Error(outside)
      mkdirSync(dirname(full), { recursive: true })
      return full
    },
    rel: (p) => relative(root, p).split('\\').join('/'),
  }
}

/** Pure-ish request handler: returns the JSON-RPC response object, or null for notifications. */
export function createHandler(tools, ctx) {
  const byName = new Map(tools.map((t) => [t.name, t]))
  return async function handle(msg) {
    const { id, method, params } = msg ?? {}
    const isNote = id === undefined || id === null
    const ok = (result) => (isNote ? null : { jsonrpc: '2.0', id, result })
    const fail = (code, message) => (isNote ? null : { jsonrpc: '2.0', id, error: { code, message } })
    switch (method) {
      case 'initialize':
        return ok({
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'synth', version: '0.1.0' },
          instructions: `Synth sample lab and project control. Workspace: ${ctx.workspace}. Outputs are workspace-relative paths.`,
        })
      case 'ping': return ok({})
      case 'tools/list':
        return ok({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
      case 'tools/call': {
        const tool = byName.get(params?.name)
        if (!tool) return fail(-32602, `unknown tool: ${params?.name}`)
        try {
          const args = params.arguments ?? {}
          const { properties = {}, required = [], additionalProperties } = tool.inputSchema
          const allowed = Object.keys(properties).join(', ') || '(none)'
          if (additionalProperties === false) {
            const unknown = Object.keys(args).find(key => !Object.hasOwn(properties, key))
            if (unknown !== undefined) throw new Error(`Unknown argument "${unknown}". Allowed keys: ${allowed}`)
          }
          const missing = required.find(key => !Object.hasOwn(args, key))
          if (missing !== undefined) throw new Error(`Missing required argument "${missing}". Allowed keys: ${allowed}`)
          const result = await tool.run(args, ctx)
          return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 1) }], structuredContent: result })
        } catch (err) {
          return ok({ content: [{ type: 'text', text: String(err?.message ?? err) }], isError: true })
        }
      }
      default:
        if (method?.startsWith('notifications/')) return null
        return fail(-32601, `method not found: ${method}`)
    }
  }
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : undefined
}

export function main(argv = process.argv.slice(2)) {
  const workspace = argValue(argv, '--workspace') || process.env.SYNTH_MCP_WORKSPACE || 'synth-workspace'
  const ctx = workspaceContext(workspace)
  mkdirSync(ctx.workspace, { recursive: true })
  const origins = new Set(DEFAULT_ORIGINS)
  for (const origin of (process.env.SYNTH_MCP_ORIGINS ?? '').split(',')) {
    if (origin.trim()) origins.add(origin.trim())
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--allow-origin') continue
    const origin = argv[++i]?.trim()
    if (!origin || origin.startsWith('--')) throw new Error('--allow-origin requires an origin')
    origins.add(origin)
  }
  const peer = createWebPeer({ origins })
  const handle = createHandler([...sampleTools, ...createProjectTools(undefined, { peer })], ctx)
  const write = (obj) => { if (obj) process.stdout.write(JSON.stringify(obj) + '\n') }
  let closed = false
  const input = createInterface({ input: process.stdin })
  input.on('close', () => {
    closed = true
    peer.close()
  })
  input.on('line', async (line) => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) }
    write(await handle(msg))
    // A connect already awaiting the Electron config check can bind after EOF.
    if (closed) peer.close()
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()

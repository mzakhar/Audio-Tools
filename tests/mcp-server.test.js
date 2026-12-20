import { afterAll, describe, it, expect, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHandler, workspaceContext } from '../src/mcp/server.js'

const temp = mkdtempSync(join(tmpdir(), 'synth-mcp-'))
const ctx = workspaceContext(join(temp, 'workspace'))
afterAll(() => rmSync(temp, { recursive: true, force: true }))
const echo = { name: 'echo', description: 'echo', inputSchema: { type: 'object' }, run: (args) => ({ got: args }) }
const boom = { name: 'boom', description: 'fails', inputSchema: { type: 'object' }, run: () => { throw new Error('nope') } }
const handle = createHandler([echo, boom], ctx)

describe('mcp server core', () => {
  it('initializes and lists tools', async () => {
    const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    expect(init.result.capabilities.tools).toEqual({})
    const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(list.result.tools.map((t) => t.name)).toEqual(['echo', 'boom'])
    expect(list.result.tools[0]).not.toHaveProperty('run')
  })

  it('calls tools; errors are tool results, unknown tools are protocol errors', async () => {
    const ok = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { a: 1 } } })
    expect(ok.result.structuredContent).toEqual({ got: { a: 1 } })
    const bad = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'boom' } })
    expect(bad.result).toMatchObject({ isError: true, content: [{ text: 'nope' }] })
    const missing = await handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'zzz' } })
    expect(missing.error.code).toBe(-32602)
  })

  it('reports unknown and missing arguments before running the tool', async () => {
    const run = vi.fn(args => args)
    const inputSchema = { properties: { path: {}, out: {} }, required: ['path'], additionalProperties: false }
    const handleTool = createHandler([{ name: 'check', inputSchema, run }], ctx)
    const call = args => handleTool({ id: 1, method: 'tools/call', params: { name: 'check', arguments: args } })
    for (const [args, message] of [
      [{ path: 'input.wav', ot: 'output.wav' }, 'Unknown argument "ot". Allowed keys: path, out'],
      [{ out: 'output.wav' }, 'Missing required argument "path". Allowed keys: path, out']
    ]) {
      expect((await call(args)).result).toMatchObject({ isError: true, content: [{ text: message }] })
    }
    expect(run).not.toHaveBeenCalled()
    expect((await call({ path: 'input.wav' })).result.structuredContent).toEqual({ path: 'input.wav' })
  })

  it('ignores notifications and rejects unknown methods', async () => {
    expect(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull()
    expect((await handle({ jsonrpc: '2.0', id: 6, method: 'nope' })).error.code).toBe(-32601)
  })

  it('keeps outputs inside the workspace', () => {
    expect(ctx.resolveOut('a/b.wav').startsWith(ctx.workspace)).toBe(true)
    expect(() => ctx.resolveOut('../escape.wav')).toThrow(/inside the workspace/)
    expect(() => ctx.resolveOut(join(tmpdir(), 'elsewhere.wav'))).toThrow(/inside the workspace/)
    expect(ctx.rel(ctx.resolveOut('x/y.wav'))).toBe('x/y.wav')
    expect(ctx.rel(ctx.resolveOut('..takes/y.wav'))).toBe('..takes/y.wav')
  })

  it('refuses a link outside the workspace for existing and new outputs', ({ skip }) => {
    const outside = join(temp, 'outside')
    const workspace = join(temp, 'linked-workspace')
    const linked = workspaceContext(workspace)
    mkdirSync(outside)
    mkdirSync(workspace)
    writeFileSync(join(outside, 'existing.wav'), 'untouched')
    try { symlinkSync(outside, join(workspace, 'linked'), 'junction') }
    catch (error) {
      if (error.code === 'EPERM') return skip()
      throw error
    }
    for (const out of ['linked', 'linked/existing.wav', 'linked/new/output.wav']) {
      expect(() => linked.resolveOut(out)).toThrow(/inside the workspace/)
    }
    expect(existsSync(join(outside, 'new'))).toBe(false)
  })
})

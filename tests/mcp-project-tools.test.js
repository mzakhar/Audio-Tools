import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bridgeClient, createProjectTools, projectTools, routedClient } from '../src/mcp/project-tools.js'
import { createHandler, workspaceContext } from '../src/mcp/server.js'

vi.mock('node:os', async importOriginal => {
  const os = await importOriginal()
  return { ...os, homedir: vi.fn(os.homedir) }
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const findTool = (tools, name) => tools.find(tool => tool.name === name)
const bytes = Buffer.from([82, 73, 70, 70, 1, 2, 3])
const wavBase64 = bytes.toString('base64')

async function withWorkspace(run) {
  const dir = await mkdtemp(join(tmpdir(), 'synth-project-tools-'))
  try { return await run(workspaceContext(dir)) }
  finally { await rm(dir, { recursive: true, force: true }) }
}

describe('MCP project tools', () => {
  it('exports the project tool contract', () => {
    expect(projectTools.map(tool => tool.name)).toEqual([
      'project_connect', 'project_state', 'project_apply_plan', 'project_set_bpm', 'track_add', 'pattern_write',
      'arrange', 'sample_to_track', 'sample_to_pads', 'render_stems', 'render_mix'
    ])
  })

  it('converts step rows using the live meter and resolves an exact track name', async () => {
    const call = vi.fn().mockResolvedValueOnce({
      timeSignature: [3, 4], tracks: [{ id: 'drums-1', name: '808 Kit', type: 'midi', instrument: { type: 'kit' } }]
    }).mockResolvedValueOnce({ clipId: 'clip-1' })
    const tool = findTool(createProjectTools(call), 'pattern_write')
    const result = await tool.run({ track: '808 Kit', name: 'A', resolution: '1/8', steps: { kick: 'x-| X...' } })
    expect(result).toEqual({ clipId: 'clip-1' })
    expect(call).toHaveBeenNthCalledWith(1, 'state')
    expect(call).toHaveBeenNthCalledWith(2, 'writePattern', {
      track: 'drums-1', name: 'A', bars: 1, replace: true,
      notes: [
        { pitch: 36, startBeat: 0, duration: 1, velocity: 0.8 },
        { pitch: 36, startBeat: 1, duration: 0.5, velocity: 1 }
      ]
    })
  })

  it('flattens sections into placements and resolves their track references', async () => {
    const call = vi.fn().mockResolvedValueOnce({
      timeSignature: [3, 4], tracks: [{ id: 'bass-1', name: 'Bass', type: 'midi' }]
    })
    await findTool(createProjectTools(call), 'arrange').run({
      sections: [{ bars: 2, patterns: {} }, { bars: 3, patterns: { Bass: 'B' } }], clear: true
    })
    expect(call).toHaveBeenLastCalledWith('arrange', {
      clear: true, placements: [{ trackId: 'bass-1', patternName: 'B', startBeat: 6, bars: 3 }]
    })
  })

  it('passes input WAV bytes through to the requested track and pads', async () => withWorkspace(async ctx => {
    await writeFile(ctx.resolveOut('sample.wav'), bytes)
    const call = vi.fn()
    const tools = createProjectTools(call)
    await findTool(tools, 'sample_to_track').run({ path: 'sample.wav', bar: 2, track: 'Take' }, ctx)
    await findTool(tools, 'sample_to_pads').run({ track: 'Drums', pads: { kick: 'sample.wav' } }, ctx)
    expect(call).toHaveBeenNthCalledWith(1, 'importAudio', { track: 'Take', bar: 2, name: 'sample', wavBase64 })
    expect(call).toHaveBeenNthCalledWith(2, 'loadPads', {
      track: 'Drums', kitId: undefined, pads: [{ note: 36, name: 'sample', wavBase64 }]
    })
  }))

  it('writes stems to safe, distinct workspace paths and reports skipped tracks', async () => withWorkspace(async ctx => {
    const call = vi.fn().mockResolvedValue([
      { trackId: 'one', name: '../Bass', wavBase64 },
      { trackId: 'two', name: 'Bass', wavBase64 },
      { trackId: 'three', name: 'Device', reason: 'FM-1' }
    ])
    const { stems, skipped } = await findTool(createProjectTools(call), 'render_stems').run({ bars: 2 }, ctx)
    expect(call).toHaveBeenCalledWith('renderStems', { trackIds: undefined, bars: 2 })
    expect(stems.map(stem => stem.path)).toEqual(['stems/Bass.wav', 'stems/Bass-2.wav'])
    for (const { path } of stems) expect(await readFile(ctx.resolveIn(path))).toEqual(bytes)
    expect(skipped).toEqual([{ trackId: 'three', name: 'Device', reason: 'FM-1' }])
  }))

  it('writes the mix to the default or requested path and rejects paths outside the workspace', async () => withWorkspace(async ctx => {
    const tool = findTool(createProjectTools(async () => ({ wavBase64 })), 'render_mix')
    const { path } = await tool.run({}, ctx)
    expect(path).toMatch(/^mix\/.+\.wav$/)
    expect(await readFile(ctx.resolveIn(path))).toEqual(bytes)
    await expect(tool.run({ out: 'finished.wav' }, ctx)).resolves.toEqual({ path: 'finished.wav' })
    await expect(tool.run({ out: '../outside.wav' }, ctx)).rejects.toThrow(/inside the workspace/)
  }))

  it('refuses mix and stem output through a workspace link', async ({ skip }) => withWorkspace(ctx => withWorkspace(async outside => {
    try { await symlink(outside.workspace, ctx.resolveIn('stems'), 'junction') }
    catch (error) {
      if (error.code === 'EPERM') return skip()
      throw error
    }
    const tools = createProjectTools(async method => method === 'renderMix'
      ? { wavBase64 } : [{ trackId: 'one', name: 'Bass', wavBase64 }])
    await expect(findTool(tools, 'render_mix').run({ out: 'stems/new/mix.wav' }, ctx)).rejects.toThrow(/inside the workspace/)
    await expect(findTool(tools, 'render_stems').run({}, ctx)).rejects.toThrow(/inside the workspace/)
  })))

  it('picks the newest bridge config across both app names and honors the override', async () => withWorkspace(async ctx => {
    vi.stubEnv('APPDATA', ctx.workspace)
    vi.stubEnv('XDG_CONFIG_HOME', ctx.workspace)
    vi.stubEnv('SYNTH_BRIDGE_FILE', undefined)
    vi.mocked(homedir).mockReturnValueOnce(ctx.workspace).mockReturnValueOnce(ctx.workspace)
    const appData = process.platform === 'darwin' ? join(ctx.workspace, 'Library', 'Application Support') : ctx.workspace
    const dev = join(appData, 'synth-daw', 'agent-bridge.json')
    const packaged = join(appData, 'Synth DAW', 'agent-bridge.json')
    for (const [name, file, port] of [['synth-daw', dev, 23456], ['Synth DAW', packaged, 23457]]) {
      await mkdir(join(appData, name), { recursive: true })
      await writeFile(file, JSON.stringify({ port, token: name, pid: process.pid }))
    }
    const fetch = vi.fn(async (_url, { headers }) => Response.json({ ok: true, result: headers.Authorization }))
    const client = bridgeClient({ fetch })
    await utimes(dev, 100, 100)
    await expect(client('state')).resolves.toBe('Bearer Synth DAW')
    await utimes(packaged, 50, 50)
    await expect(client('state')).resolves.toBe('Bearer synth-daw')
    vi.stubEnv('SYNTH_BRIDGE_FILE', packaged)
    await expect(client('state')).resolves.toBe('Bearer Synth DAW')
  }))

  it('withholds the bridge token for a dead PID and treats EPERM as alive', async () => {
    const pid = 23456
    const kill = vi.spyOn(process, 'kill')
      .mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
      .mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'EPERM' }) })
    const fetch = vi.fn(async () => Response.json({ ok: true, result: 'connected' }))
    const client = bridgeClient({ readConfig: async () => ({ port: 23456, token: 'test', pid }), fetch })
    await expect(client('state')).rejects.toThrow('Synth is not running')
    expect(fetch).not.toHaveBeenCalled()
    await expect(client('state')).resolves.toBe('connected')
    expect(kill.mock.calls).toEqual([[pid, 0], [pid, 0]])
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('returns the not-running message as an MCP tool error for both missing config and refused connections', async () => {
    const unavailable = [
      bridgeClient({ readConfig: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }) } }),
      bridgeClient({
        readConfig: async () => ({ port: 23456, token: 'test', pid: process.pid }),
        fetch: async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) }
      })
    ]
    for (const client of unavailable) {
      const handle = createHandler(createProjectTools(client), {})
      const { result } = await handle({ id: 1, method: 'tools/call', params: { name: 'project_state' } })
      expect(result).toEqual({
        isError: true, content: [{ type: 'text', text: 'Synth is not running (start the desktop app; the bridge is Electron-only)' }]
      })
    }
  })

  it('tells callers to check project state before retrying a bridge timeout', async () => {
    const client = bridgeClient({
      readConfig: async () => ({ port: 23456, token: 'test', pid: process.pid }),
      fetch: async () => new Response('Gateway Timeout', { status: 504 })
    })
    await expect(client('setBpm', { bpm: 90 })).rejects.toThrow(
      'Synth did not answer within 120 s; the change may still have been applied — check project_state before retrying'
    )
  })

  it('prefers Electron over a paired browser', async () => {
    const electron = vi.fn().mockResolvedValue({ source: 'electron' })
    const peer = { isConnected: () => true, call: vi.fn() }
    await expect(routedClient({ electron, peer })('state', {})).resolves.toEqual({ source: 'electron' })
    expect(electron).toHaveBeenCalledWith('state', {})
    expect(peer.call).not.toHaveBeenCalled()
  })

  it('falls back to a paired browser when Electron is unavailable', async () => {
    const electron = bridgeClient({ readConfig: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }) } })
    const peer = { isConnected: () => true, call: vi.fn().mockResolvedValue({ source: 'web' }) }
    await expect(routedClient({ electron, peer })('setBpm', { bpm: 100 })).resolves.toEqual({ source: 'web' })
    expect(peer.call).toHaveBeenCalledWith('setBpm', { bpm: 100 })
  })

  it('gives connection instructions when neither transport is reachable', async () => {
    const electron = bridgeClient({
      readConfig: async () => ({ port: 23456, token: 'test', pid: process.pid }),
      fetch: async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) }
    })
    const peer = { isConnected: () => false, call: vi.fn() }
    await expect(routedClient({ electron, peer })('state')).rejects.toThrow(
      'Synth is not reachable: start the desktop app, or open Synth in Chrome/Firefox and run project_connect'
    )
    expect(peer.call).not.toHaveBeenCalled()
  })

  it('does not replay a desktop call after an application error', async () => {
    const electron = vi.fn().mockRejectedValue(new Error('Project call failed'))
    const peer = { isConnected: () => true, call: vi.fn() }
    await expect(routedClient({ electron, peer })('setBpm', { bpm: 100 })).rejects.toThrow('Project call failed')
    expect(peer.call).not.toHaveBeenCalled()
  })

  it('reports Electron on project_connect when the bridge PID is live', async () => withWorkspace(async ctx => {
    const config = ctx.resolveOut('agent-bridge.json')
    vi.stubEnv('SYNTH_BRIDGE_FILE', config)
    await writeFile(config, JSON.stringify({ port: 23456, token: 'test', pid: process.pid }))
    const peer = { connect: vi.fn() }
    const handle = createHandler(createProjectTools(undefined, { peer }), ctx)
    const request = { id: 1, method: 'tools/call', params: { name: 'project_connect' } }
    expect((await handle(request)).result.structuredContent).toEqual({ transport: 'electron' })
    expect(peer.connect).not.toHaveBeenCalled()
    expect((await handle({ ...request, params: { ...request.params, arguments: { unexpected: true } } })).result.isError).toBe(true)
  }))

  it('returns the browser pairing code on project_connect when there is no live Electron config', async () => withWorkspace(async ctx => {
    vi.stubEnv('SYNTH_BRIDGE_FILE', ctx.resolveIn('missing.json'))
    const peer = { connect: vi.fn().mockResolvedValue({ code: '47811-ABCDE23457', port: 47811, connected: false }) }
    const tools = createProjectTools(undefined, { peer })
    await expect(findTool(tools, 'project_connect').run({})).resolves.toEqual({
      transport: 'web', code: '47811-ABCDE23457', port: 47811,
      instructions: 'In Synth open ⋯ > Connect agent… and paste this code. Chrome asks once to allow local network access.'
    })
    expect(peer.connect).toHaveBeenCalledOnce()
  }))
})

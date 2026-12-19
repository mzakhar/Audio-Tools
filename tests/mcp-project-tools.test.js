import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { bridgeClient, createProjectTools, projectTools } from '../src/mcp/project-tools.js'
import { createHandler, workspaceContext } from '../src/mcp/server.js'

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
      'project_state', 'project_apply_plan', 'project_set_bpm', 'track_add', 'pattern_write',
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

  it('returns the not-running message as an MCP tool error for both missing config and refused connections', async () => {
    const unavailable = [
      bridgeClient({ readConfig: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }) } }),
      bridgeClient({
        readConfig: async () => ({ port: 23456, token: 'test' }),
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
})

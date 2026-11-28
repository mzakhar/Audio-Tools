import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { referencedSamples, saveSamples, restoreSamples, missingMessage } from '../src/renderer/js/pads/project-samples.js'
import { sampleIdOf } from '../src/renderer/js/instruments/user-samples.js'
import { samplePath, writeSample, readSample, listSamples, MAX_SAMPLE_BYTES } from '../src/main/project-samples.js'
import { BrowserAdapter, ElectronAdapter } from '../src/renderer/js/io/FileAdapter.js'

const bytesOf = (...n) => new Uint8Array(n)
const A = bytesOf(1, 2, 3), B = bytesOf(4, 5, 6, 7)
const idA = sampleIdOf(A), idB = sampleIdOf(B)
const slot = (sampleId, name) => ({ voice: 'sample', sampleId, name })
const state = {
  kits: {
    k1: { slots: { 36: slot(idA, 'kick'), 37: slot(idA, 'kick 2'), 38: { voice: 'bd' } } },
    unused: { slots: { 36: slot(idB, 'snare') } }
  }
}

describe('referencedSamples', () => {
  it('dedupes, skips non-sample voices, includes unused kits', () => {
    expect(referencedSamples(state)).toEqual([{ id: idA, name: 'kick' }, { id: idB, name: 'snare' }])
    expect(referencedSamples({})).toEqual([])
  })
})

describe('saveSamples', () => {
  it('writes absent ids, skips present, reports ids stored nowhere', async () => {
    const store = new Map([[idA, A.buffer]])
    const write = vi.fn()
    const r = await saveSamples({
      state, userSamples: { read: async id => store.get(id) ?? null },
      folder: { list: async () => [], write }
    })
    expect(write).toHaveBeenCalledTimes(1)
    expect(r).toEqual({ written: [idA], missing: [{ id: idB, name: 'snare' }] })
    const skip = vi.fn()
    const r2 = await saveSamples({ state, userSamples: { read: async () => A.buffer }, folder: { list: async () => [idA, idB], write: skip } })
    expect(skip).not.toHaveBeenCalled()
    expect(r2.written).toEqual([])
  })
  it('a write failure rejects (aborts the save)', async () => {
    await expect(saveSamples({ state, userSamples: { read: async () => A.buffer }, folder: { list: async () => [], write: async () => { throw new Error('disk') } } })).rejects.toThrow('disk')
  })
})

describe('restoreSamples', () => {
  it('puts absent ids, skips present, flags corrupt and absent files', async () => {
    const files = new Map([[idA, A], [idB, bytesOf(9, 9, 9, 9)]])   // B corrupt
    const put = vi.fn(async () => ({}))
    const r = await restoreSamples({ state, userSamples: { has: async () => false, put }, folder: { read: async id => files.get(id) ?? null } })
    expect(r).toEqual({ restored: [idA], missing: [{ id: idB, name: 'snare' }] })
    expect(sampleIdOf(put.mock.calls[0][0].bytes)).toBe(idA)
    const r2 = await restoreSamples({ state, userSamples: { has: async () => true, put }, folder: { read: async () => null } })
    expect(r2).toEqual({ restored: [], missing: [] })
    const r3 = await restoreSamples({ state, userSamples: { has: async () => false, put }, folder: { read: async () => null } })
    expect(r3.missing.length).toBe(2)
  })
})

describe('missingMessage', () => {
  it('lists names, caps at three', () => {
    expect(missingMessage([], 'x')).toBe('')
    expect(missingMessage([{ name: 'a' }], 'missing')).toBe('1 pad sample missing: a')
    expect(missingMessage(['a', 'b', 'c', 'd', 'e'].map(name => ({ name })), 'missing')).toBe('5 pad samples missing: a, b, c +2')
  })
})

describe('main project-samples files', () => {
  let dir
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'samples-')) })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('rejects traversal, bad ids', () => {
    for (const bad of ['../x', 'smp-1-1', 'smp-0000000000000000-1/../x', 'smp-0000000000000000-1.bin', '', null, 5]) {
      expect(() => samplePath(dir, bad)).toThrow(/Invalid/)
    }
  })
  it('round-trips, lists, returns null when absent', async () => {
    expect(await readSample(dir, idA)).toBeNull()
    expect(await listSamples(dir)).toEqual([])
    await writeSample(dir, idA, A.buffer)
    await writeSample(dir, idA, A)
    expect([...await readSample(dir, idA)]).toEqual([1, 2, 3])
    expect(await listSamples(dir)).toEqual([idA])
    expect((await readdir(join(dir, 'samples')))).toEqual([`${idA}.bin`])
  })
  it('does not list a truncated file, so the next save rewrites it', async () => {
    await mkdir(join(dir, 'samples'), { recursive: true })
    await writeFile(join(dir, 'samples', `.bin`), new Uint8Array([1]))
    expect(await listSamples(dir)).toEqual([])
  })
  it('refuses oversize and non-bytes, cleans temp on failure', async () => {
    await expect(writeSample(dir, idA, new Uint8Array(MAX_SAMPLE_BYTES + 1))).rejects.toThrow(/too large/)
    await expect(writeSample(dir, idA, 'str')).rejects.toThrow(/Invalid/)
    await expect(writeSample(dir, idA, A, { fsRename: async () => { throw new Error('boom') } })).rejects.toThrow('boom')
    expect(await readdir(join(dir, 'samples'))).toEqual([])
  })
  it('refuses a samples/ link', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'outside-'))
    try {
      await symlink(outside, join(dir, 'samples'), 'junction')
      await expect(writeSample(dir, idA, A)).rejects.toThrow(/Invalid/)
      await expect(readSample(dir, idA)).rejects.toThrow(/Invalid/)
    } finally { await rm(outside, { recursive: true, force: true }) }
  })
  it('refuses a non-file asset', async () => {
    await mkdir(join(dir, 'samples', `${idA}.bin`), { recursive: true })
    await expect(readSample(dir, idA)).rejects.toThrow(/Invalid/)
    await writeFile(join(dir, 'x'), '')
  })
})

describe('FileAdapter samples', () => {
  function fakeFolder() {
    const files = new Map()
    let has = false
    const samples = {
      getFileHandle: async (name, opts) => {
        if (!files.has(name) && !opts?.create) throw Object.assign(new Error('nf'), { name: 'NotFoundError' })
        return {
          getFile: async () => ({ size: files.get(name)?.length ?? 0, arrayBuffer: async () => files.get(name).buffer }),
          createWritable: async () => { let d; return { write: async b => { d = b }, close: async () => { files.set(name, new Uint8Array(d)) } } }
        }
      },
      entries: async function* () {
        for (const [name, bytes] of files) yield [name, { kind: 'file', getFile: async () => ({ size: bytes.length }) }]
        yield ['notes.txt', { kind: 'file', getFile: async () => ({ size: 0 }) }]
      }
    }
    const root = {
      getDirectoryHandle: async (name, opts) => {
        if (name !== 'samples') throw new Error('wrong dir')
        if (!has && !opts?.create) throw Object.assign(new Error('nf'), { name: 'NotFoundError' })
        has = true
        return samples
      }
    }
    return { root, files }
  }
  it('browser write/read/list; refuses bad ids', async () => {
    const { root } = fakeFolder()
    expect(await BrowserAdapter.readSample(root, idA)).toBeNull()
    expect(await BrowserAdapter.listSamples(root)).toEqual([])
    await BrowserAdapter.writeSample(root, idA, A)
    expect([...await BrowserAdapter.readSample(root, idA)]).toEqual([1, 2, 3])
    expect(await BrowserAdapter.listSamples(root)).toEqual([idA])
    await expect(BrowserAdapter.writeSample(root, '../x', A)).rejects.toThrow(/Invalid/)
    await expect(BrowserAdapter.readSample(null, idA)).rejects.toThrow('no-folder')
  })
  it('electron forwards to the bridge', async () => {
    const electronFS = { writeSample: vi.fn(), readSample: vi.fn(async () => [1]), listSamples: vi.fn(async () => [idA]) }
    vi.stubGlobal('window', { electronFS })
    try {
      await ElectronAdapter.writeSample('/p', idA, A)
      expect(electronFS.writeSample).toHaveBeenCalledWith('/p', idA, A)
      expect([...await ElectronAdapter.readSample('/p', idA)]).toEqual([1])
      expect(await ElectronAdapter.listSamples('/p')).toEqual([idA])
      await expect(ElectronAdapter.readSample('', idA)).rejects.toThrow('no-folder')
    } finally { vi.unstubAllGlobals() }
  })
})

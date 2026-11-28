// project-samples.js — pad samples inside a project folder: <projectDir>/samples/<sampleId>.bin.
// Same containment rules as fm1-flash-files.js: the renderer names only a content-hash id, and
// samples/ plus the asset must be real (non-link) entries inside the real project folder.
// Assets are content-addressed and immutable, so temp file + rename is enough.
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { relative, resolve, isAbsolute } from 'node:path'

export const SAMPLE_ID = /^smp-[0-9a-f]{16}-\d+$/
export const MAX_SAMPLE_BYTES = 64 * 1024 * 1024

const invalid = () => new Error('Invalid sample path')
const inside = (base, path) => {
  const rel = relative(base, path)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

export function samplePath(projectDir, id) {
  if (typeof projectDir !== 'string' || !projectDir || typeof id !== 'string' || !SAMPLE_ID.test(id)) throw invalid()
  const dir = resolve(projectDir, 'samples')
  const file = resolve(dir, `${id}.bin`)
  if (!inside(dir, file)) throw invalid()
  return { dir, file }
}

const lstatOrNull = path => lstat(path).catch(e => { if (e?.code === 'ENOENT') return null; throw e })

async function checkDir(projectDir, dir) {
  const st = await lstatOrNull(dir)
  if (!st) return false
  if (st.isSymbolicLink() || !st.isDirectory()) throw invalid()
  if (!inside(await realpath(projectDir), await realpath(dir))) throw invalid()
  return true
}

const toBytes = bytes => {
  const tag = Object.prototype.toString.call(bytes)
  if (tag === '[object ArrayBuffer]') return new Uint8Array(bytes)
  if (tag === '[object Uint8Array]') return bytes
  throw new Error('Invalid sample data')
}

// fsRename: the rename step, passed in only by the temp-file cleanup test
export async function writeSample(projectDir, id, bytes, { fsRename = rename } = {}) {
  const { dir, file } = samplePath(projectDir, id)
  const data = toBytes(bytes)
  if (data.byteLength > MAX_SAMPLE_BYTES) throw new Error('Sample too large')
  if (!await checkDir(projectDir, dir)) {
    await mkdir(dir, { recursive: true })
    await checkDir(projectDir, dir)
  }
  const existing = await lstatOrNull(file)
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw invalid()
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    const handle = await open(tmp, 'wx')
    try { await handle.writeFile(data) } finally { await handle.close() }
    await fsRename(tmp, file)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}

/** The sample bytes, or null when the file does not exist. */
export async function readSample(projectDir, id) {
  const { dir, file } = samplePath(projectDir, id)
  if (!await checkDir(projectDir, dir)) return null
  const st = await lstatOrNull(file)
  if (!st) return null
  if (st.isSymbolicLink() || !st.isFile()) throw invalid()
  const handle = await open(file, 'r')
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.size > MAX_SAMPLE_BYTES) throw new Error('Sample file refused (not a file, or over 64 MiB)')
    return new Uint8Array(await handle.readFile())
  } finally {
    await handle.close()
  }
}

/** Ids of the samples present in samples/ (empty when the folder has none). */
export async function listSamples(projectDir) {
  const { dir } = samplePath(projectDir, 'smp-0000000000000000-0')
  if (!await checkDir(projectDir, dir)) return []
  // Only whole files: the id ends in its byte length, so a truncated or empty file is not "present" and the next save rewrites it.
  const ids = []
  for (const n of await readdir(dir)) {
    const id = n.slice(0, -4)
    if (!n.endsWith('.bin') || !SAMPLE_ID.test(id)) continue
    const info = await lstat(resolve(dir, n)).catch(() => null)
    if (info?.isFile() && info.size === Number(id.split('-')[2])) ids.push(id)
  }
  return ids
}

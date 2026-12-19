import { lstatSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { decodeWav, encodeWav } from '../shared/sample-lab/wav.js'
import { applyOps, biquad, pitch, stretch } from '../shared/sample-lab/dsp.js'
import { detectBpm, detectKey, detectOnsets, extractDrums, keyShift, levels, peaks } from '../shared/sample-lab/analyze.js'
import { flip, sliceAudio } from '../shared/sample-lab/chop.js'

const stem = path => basename(path, extname(path))
const twoDigits = number => String(number).padStart(2, '0')
const metadata = audio => ({
  seconds: audio.channels[0].length / audio.sampleRate,
  sampleRate: audio.sampleRate,
  channels: audio.channels.length,
})
const regionAudio = ({ sampleRate, channels }, { start, end }) => ({
  sampleRate, channels: channels.map(channel => channel.subarray(start, end)),
})

function readAudio(path, ctx) {
  const full = ctx.resolveIn(path)
  return { full, identity: statSync(full, { bigint: true }), audio: decodeWav(readFileSync(full)) }
}

function inside(root, full) {
  const delta = relative(root, full)
  return delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta)
}

function checkedOutput(path, ctx, sources) {
  if (typeof path !== 'string' || !path) throw new Error('output path is required')
  const full = resolve(ctx.workspace, path)
  const refuse = () => { throw new Error(`output must stay inside the workspace: ${path}`) }
  if (!inside(ctx.workspace, full)) refuse()
  const root = realpathSync(ctx.workspace)
  let exists = true
  for (let ancestor = full; ; ancestor = dirname(ancestor)) {
    // Check the nearest existing ancestor before resolveOut creates directories.
    if (lstatSync(ancestor, { throwIfNoEntry: false })) {
      if (!inside(root, realpathSync(ancestor))) refuse()
      break
    }
    exists = false
  }
  if (exists) {
    const output = statSync(full, { bigint: true })
    if (sources.some(({ identity }) => output.dev === identity.dev && output.ino === identity.ino)) {
      throw new Error(`output would overwrite the input: ${path}`)
    }
    if (!output.isFile() || output.nlink > 1n) throw new Error(`output must be a regular WAV file without hard links: ${path}`)
  }
  return path
}

function writeAudio(audio, path, bits, ctx) {
  const bytes = encodeWav(audio, { bits })
  const full = ctx.resolveOut(path)
  writeFileSync(full, bytes)
  return { path: ctx.rel(full), ...metadata(audio) }
}

function listSamples(ctx) {
  const files = [], errors = []
  function visit(directory) {
    const entries = readdirSync(ctx.resolveIn(directory), { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) visit(full)
      if (!entry.isFile() || extname(entry.name).toLowerCase() !== '.wav') continue
      const path = ctx.rel(full)
      try {
        files.push({ path, ...metadata(readAudio(full, ctx).audio) })
      } catch (error) {
        errors.push({ path, error: error.message })
      }
    }
  }
  visit(ctx.workspace)
  return { files, ...(errors.length ? { errors } : {}) }
}

const string = description => ({ type: 'string', description })
const number = (description, limits = {}) => ({ type: 'number', description, ...limits })
const integer = (description, limits = {}) => ({ type: 'integer', description, ...limits })
const choice = (values, defaultValue) => ({ enum: values, ...(defaultValue === undefined ? {} : { default: defaultValue }) })
const array = (items, minItems = 0) => ({ type: 'array', items, minItems })
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const pathInput = string('Input WAV path. Relative paths start in the workspace.')
const output = string('Output WAV path inside the workspace.')
const directory = string('Output folder inside the workspace.')
const bitsInput = { type: 'integer', ...choice([16, 32], 16), description: '16-bit PCM or 32-bit float WAV.' }
const bpmInput = number('Tempo in beats per minute.', { exclusiveMinimum: 0 })
const sensitivityInput = number('Onset sensitivity. Higher values accept weaker peaks.', { minimum: 0, maximum: 1, default: 0.5 })
const sliceOptions = {
  mode: choice(['onsets', 'grid', 'equal'], 'onsets'),
  count: integer('Number of onset or equal slices. Limited by the source frame count.', { minimum: 1, default: 16 }),
  bpm: { ...bpmInput, default: 120 },
  beats: number('Grid interval in beats.', { exclusiveMinimum: 0, default: 1 }),
  sensitivity: sensitivityInput,
}

const hz = number('Cutoff or center frequency in Hz, capped just below Nyquist.', { exclusiveMinimum: 0 })
const q = number('Biquad Q.', { exclusiveMinimum: 0, default: Math.SQRT1_2 })
const slope = { ...choice([12, 24], 12), description: 'dB per octave. 24 cascades two stages.' }
const seconds = label => number(`${label} in seconds.`, { minimum: 0 })
const semitones = number('Pitch shift in semitones.')
const filter = { hz, q, slope }
const op = (name, properties = {}, required = []) => object({ op: { const: name }, ...properties }, ['op', ...required])
const ops = array({ oneOf: [
  op('trim', { start: seconds('Start'), end: seconds('End') }),
  op('reverse'),
  op('gain', { db: number('Gain change in dB.') }, ['db']),
  op('normalize', { peakDb: number('Peak target in dBFS.', { default: -1 }) }),
  op('fade', { in: seconds('Fade-in'), out: seconds('Fade-out') }),
  op('pitch', { semitones, mode: choice(['varispeed', 'preserve'], 'varispeed') }, ['semitones']),
  op('stretch', { ratio: number('Output duration divided by input duration.', { exclusiveMinimum: 0 }) }, ['ratio']),
  ...['lowpass', 'highpass', 'bandpass'].map(type => op(type, filter, ['hz'])),
  op('lowend', { ...filter, hz: { ...hz, default: 200 } }),
  op('highend', { ...filter, hz: { ...hz, default: 2000 } }),
  op('saturate', {
    drive: number('Drive in dB before RMS-compensated shaping.', { default: 6 }),
    mode: choice(['tanh', 'hard', 'fold'], 'tanh'),
    mix: number('Wet fraction.', { minimum: 0, maximum: 1, default: 1 }),
  }),
  op('bitcrush', {
    bits: integer('Quantizer resolution in bits.', { minimum: 1, maximum: 32, default: 8 }),
    downsample: integer('Frames held per quantized sample.', { minimum: 1, default: 1 }),
  }),
  op('mono'),
  op('loop', { times: integer('Total copies to concatenate.', { minimum: 1 }) }, ['times']),
] }, 1)

function drumFilter(audio, kind) {
  const { channels, sampleRate } = audio
  if (kind === 'other') return audio
  if (kind === 'kick') return { sampleRate, channels: biquad(channels, sampleRate, 'lowpass', 250) }
  if (kind === 'hat') return { sampleRate, channels: biquad(channels, sampleRate, 'highpass', 5000) }
  const highpassed = biquad(channels, sampleRate, 'highpass', 150)
  return { sampleRate, channels: biquad(highpassed, sampleRate, 'lowpass', 8000) }
}

export const sampleTools = [
  {
    name: 'sample_list',
    description: 'List WAVs in the workspace and its subfolders with relative paths, duration in seconds, rate in Hz and channel count.',
    inputSchema: object({}),
    run: (_, ctx) => listSamples(ctx),
  },
  {
    name: 'sample_analyze',
    description: 'Analyze a PCM or float WAV. Returns duration in seconds, peak and RMS in dBFS, onset times in seconds, estimated BPM and key with confidence, and 64 min/max waveform columns. Silence levels are null. Key confidence is low on drums or noise and key may be null.',
    inputSchema: object({ path: pathInput, sensitivity: sensitivityInput }, ['path']),
    run({ path, sensitivity }, ctx) {
      const { full, audio } = readAudio(path, ctx)
      const { peakDb, rmsDb } = levels(audio)
      return {
        path: ctx.rel(full), ...metadata(audio),
        peakDb: Number.isFinite(peakDb) ? peakDb : null,
        rmsDb: Number.isFinite(rmsDb) ? rmsDb : null,
        onsets: detectOnsets(audio, { sensitivity }),
        bpm: detectBpm(audio), key: detectKey(audio), peaks: peaks(audio),
      }
    },
  },
  {
    name: 'sample_process',
    description: 'Apply WAV processing ops in order. Times are seconds, frequencies Hz, gain and drive dB, pitch semitones. Varispeed pitch changes duration. Preserve pitch mode keeps duration. Stretch ratios above 1 make audio longer while keeping pitch. Default output is <stem>_<last op>.wav, 16-bit PCM.',
    inputSchema: object({ path: pathInput, out: output, bits: bitsInput, ops }, ['path', 'ops']),
    run({ path, out, bits, ops }, ctx) {
      if (!Array.isArray(ops) || !ops.length) throw new Error('ops must contain at least one operation')
      const source = readAudio(path, ctx)
      const audio = applyOps(source.audio, ops)
      const target = checkedOutput(out ?? `${stem(source.full)}_${ops.at(-1).op}.wav`, ctx, [source])
      return writeAudio(audio, target, bits, ctx)
    },
  },
  {
    name: 'sample_slice',
    description: 'Write contiguous, zero-crossing WAV slices and return their paths and start/end sample indexes. Onset and equal modes default to 16 slices. Grid defaults to one beat at 120 BPM. Default folder is <stem>_slices and filenames start at <stem>_01.wav. Out names a folder.',
    inputSchema: object({ path: pathInput, out: directory, bits: bitsInput, ...sliceOptions }, ['path']),
    run({ path, out, bits, ...options }, ctx) {
      const source = readAudio(path, ctx)
      const name = stem(source.full)
      const regions = sliceAudio(source.audio, options)
      const targets = regions.map((_, i) => checkedOutput(join(out ?? `${name}_slices`, `${name}_${twoDigits(i + 1)}.wav`), ctx, [source]))
      const slices = regions.map((region, i) => ({
        ...region, ...writeAudio(regionAudio(source.audio, region), targets[i], bits, ctx),
      }))
      return { sampleRate: source.audio.sampleRate, slices }
    },
  },
  {
    name: 'sample_flip',
    description: 'Assemble a WAV from slicesOf (an input WAV and slicing options) or slices (an array of WAV paths). Order uses zero-based indexes, "rN" for reversed slices and null for silence. Slots default to 0.25 beats at 120 BPM and use optional per-slot varispeed pitch in semitones. Output defaults to <stem>_flip.wav.',
    inputSchema: {
      ...object({
        slicesOf: pathInput,
        slices: array(pathInput, 1),
        order: array({ oneOf: [integer('Slice index.', { minimum: 0 }), { type: 'string', pattern: '^r[0-9]+$' }, { type: 'null' }] }, 1),
        stepBeats: number('Slot length in beats.', { exclusiveMinimum: 0, default: 0.25 }),
        pitch: array({ oneOf: [semitones, { type: 'null' }] }),
        out: output, bits: bitsInput,
        ...sliceOptions,
      }, ['order']),
      oneOf: [{ required: ['slicesOf'] }, { required: ['slices'] }],
    },
    run({ slicesOf, slices, order, stepBeats, pitch, out, bits, ...options }, ctx) {
      if ((slicesOf === undefined) === (slices === undefined)) throw new Error('provide exactly one of slicesOf or slices')
      if (slices !== undefined && (!Array.isArray(slices) || !slices.length)) throw new Error('slices must be a nonempty path array')
      const sources = slices === undefined ? [readAudio(slicesOf, ctx)] : slices.map(path => readAudio(path, ctx))
      const first = sources[0]
      const target = checkedOutput(out ?? `${stem(first.full)}_flip.wav`, ctx, sources)
      const inputs = slices === undefined
        ? sliceAudio(first.audio, options).map(region => regionAudio(first.audio, region))
        : sources.map(source => source.audio)
      const audio = flip(inputs, { order, stepBeats, pitch, bpm: options.bpm })
      return writeAudio(audio, target, bits, ctx)
    },
  },
  {
    name: 'sample_extract_drums',
    description: 'Classify drum transients by spectrum and save the strongest hit per class to <stem>_drums by default. Use all:true to also save each hit. This is classification, not ML source separation. Overlapping sounds can bleed through. Hit bounds are seconds. Provide BPM or estimate it. Pattern rows kick, snare and hat use x/. at 16th-note resolution in 4/4.',
    inputSchema: object({
      path: pathInput, out: directory, bits: bitsInput, bpm: bpmInput,
      sensitivity: { ...sensitivityInput, default: 0.65 }, all: { type: 'boolean', default: false },
    }, ['path']),
    run({ path, out, bits, bpm, sensitivity, all = false }, ctx) {
      const source = readAudio(path, ctx)
      const result = extractDrums(source.audio, { bpm, sensitivity })
      const folder = out ?? `${stem(source.full)}_drums`
      const best = new Map()
      for (const hit of result.hits) {
        if (!best.has(hit.class) || best.get(hit.class).strength < hit.strength) best.set(hit.class, hit)
      }
      const targets = new Map(Array.from(best, ([kind]) => [kind, checkedOutput(join(folder, `${kind}.wav`), ctx, [source])]))
      const counts = {}
      const allTargets = all ? result.hits.map(hit => {
        counts[hit.class] = (counts[hit.class] ?? 0) + 1
        return checkedOutput(join(folder, `${hit.class}_${twoDigits(counts[hit.class])}.wav`), ctx, [source])
      }) : []
      const save = (hit, target) => {
        const rate = source.audio.sampleRate
        const audio = regionAudio(source.audio, { start: Math.round(hit.at * rate), end: Math.round(hit.end * rate) })
        return writeAudio(drumFilter(audio, hit.class), target, bits, ctx).path
      }
      const samples = Object.fromEntries(Array.from(best, ([kind, hit]) => [kind, save(hit, targets.get(kind))]))
      const hits = all ? result.hits.map((hit, i) => ({ ...hit, path: save(hit, allTargets[i]) })) : result.hits
      return { ...result, hits, samples }
    },
  },
  {
    name: 'sample_key_match',
    description: 'Detect the source key or provide fromKey, then transpose toward targetKey by up to six semitones while preserving duration. Uses relative keys across major/minor modes. Key names use note plus mode, e.g. A minor. Detection confidence is low on drums and noise. Default output is <stem>_key_match.wav.',
    inputSchema: object({
      path: pathInput, out: output, bits: bitsInput,
      targetKey: string('Target key, e.g. A minor.'),
      fromKey: string('Optional source key override, e.g. C major.'),
    }, ['path', 'targetKey']),
    run({ path, out, bits, targetKey, fromKey }, ctx) {
      const source = readAudio(path, ctx)
      const { audio } = source
      const detected = fromKey === undefined ? detectKey(audio) : null
      const sourceKey = fromKey ?? detected?.key
      if (!sourceKey) throw new Error('could not detect a musical key; supply fromKey')
      const semitones = keyShift(sourceKey, targetKey)
      const target = checkedOutput(out ?? `${stem(source.full)}_key_match.wav`, ctx, [source])
      const adjusted = { ...audio, channels: pitch(audio.channels, audio.sampleRate, semitones, 'preserve') }
      return { ...writeAudio(adjusted, target, bits, ctx), fromKey: sourceKey, targetKey, semitones, confidence: detected?.confidence ?? null }
    },
  },
  {
    name: 'sample_tempo_match',
    description: 'Stretch a WAV from its supplied or estimated BPM to targetBpm while preserving pitch. BPM values must be positive. Detection folds to 70–180 BPM and needs repeated onsets. Default output is <stem>_tempo_match.wav.',
    inputSchema: object({ path: pathInput, out: output, bits: bitsInput, bpm: bpmInput, targetBpm: bpmInput }, ['path', 'targetBpm']),
    run({ path, out, bits, bpm, targetBpm }, ctx) {
      const source = readAudio(path, ctx)
      const { audio } = source
      const detected = bpm === undefined ? detectBpm(audio) : null
      const sourceBpm = bpm ?? detected?.bpm
      if (!Number.isFinite(sourceBpm) || sourceBpm <= 0) throw new Error('a positive source bpm is required when tempo cannot be detected')
      if (!Number.isFinite(targetBpm) || targetBpm <= 0) throw new Error('targetBpm must be greater than zero')
      const target = checkedOutput(out ?? `${stem(source.full)}_tempo_match.wav`, ctx, [source])
      const adjusted = { ...audio, channels: stretch(audio.channels, audio.sampleRate, sourceBpm / targetBpm) }
      return { ...writeAudio(adjusted, target, bits, ctx), bpm: sourceBpm, targetBpm, confidence: detected?.confidence ?? null }
    },
  },
]

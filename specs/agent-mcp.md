# Agent MCP — let coding agents make sounds and drive the project

A coding agent (Claude Code, Codex, anything that speaks MCP) gets a toolbox
for sample work and for the open Synth project: render stems one instrument at
a time, chop and flip samples, pitch and filter them, saturate, pull drum hits
out of a loop, key-match, write sequencer lines, and chain patterns into an
arrangement.

## Prior art: Mozart's MCP

Mozart AI ships a hosted MCP (`https://api.mozartai.com/mcp`, OAuth). Worth
copying:

| Mozart | What we take |
|---|---|
| Library model: everything lands in a per-session project, referenced by id | Everything lands in one **workspace folder**; tools take and return workspace-relative paths |
| `separate_stems`, `create_stem` (solo loop of one instrument) | `render_stems` renders each track of the live project on its own |
| `audio_to_midi` | `sample_extract_drums` returns the drum hits *and* a kit pattern |
| Jobs + `get_job` polling, idempotency keys | Not needed: everything here runs locally in seconds and returns synchronously |
| `estimate_cost`, daily caps | Not needed: no credits, no network |
| `get_waveform` | `sample_analyze` returns peaks, onsets, bpm, key |

What we do *not* copy: generative audio from a prompt. Synth's sources are its
own instruments (palettes, racks, packs, kits) and the samples the agent brings.

## Shape

```
agent ──stdio MCP──▶ src/mcp/server.js  (plain Node, no Electron)
                       │
                       ├─ sample tools ──▶ src/shared/sample-lab/*  (pure PCM DSP, WAV in/out)
                       │                    files live in the workspace folder
                       │
                       └─ project tools ─┬─ Electron loopback bridge → IPC ───────┐
                                        └─ MCP loopback peer ← browser polling ─┤
                                                                               ▼
                                                                 renderer bridge handler
                                                           (ProjectStore, TimelinePlayer.bounce)
```

Two tiers on purpose:

- **Sample tools run headless.** They need no running app, no Web Audio. Pure
  functions over `Float32Array` channels, testable in vitest, usable from CI.
- **Project tools need a running Synth instance.** Synth voices are Web Audio
  graphs; only the renderer can render them (`OfflineAudioContext`). The bridge
  is a thin relay; logic that can be pure (step strings, arrangement layout)
  lives in `src/shared/agent/` and runs in the MCP process.

Project tools prefer Electron and can use a paired web or LAN tab. Sample tools
still work against any folder.

## Running it

```sh
node src/mcp/server.js --workspace E:/Music/synth-workspace
claude mcp add synth -- node E:/Projects/Synth/src/mcp/server.js --workspace E:/Music/synth-workspace
```

`--workspace` (or `SYNTH_MCP_WORKSPACE`) defaults to `./synth-workspace`.
Inputs may be any readable path (the agent already has the filesystem);
**outputs are always written inside the workspace**, and a path that escapes it
is refused. The server checks both the requested path and the real path of its
nearest existing ancestor, including the output itself when it exists. This
covers directory symlinks and junctions for samples, mixes, and stems. Sample
tools also refuse to overwrite their source files or write to hard-linked files.

Tool calls check top-level required arguments and reject unknown arguments for
schemas with `additionalProperties: false`. These tool errors identify the
argument and list the allowed keys.

## Sample tools (headless)

All take `path` (input WAV) and write a new file (`out`, default derived name);
input is never overwritten. WAV in: PCM 8/16/24/32-bit and float32, any rate,
mono/stereo. WAV out: 16-bit or float32 (`bits`), input rate.
The reader accepts overstated RIFF or data sizes, including `0xFFFFFFFF`
streaming sizes, reads only the available complete frames, and tolerates a
missing final pad byte. Both `fmt` and `data` chunks are required.

| Tool | Does |
|---|---|
| `sample_list` | WAVs in the workspace (path, seconds, rate, channels) |
| `sample_analyze` | duration, peak/RMS dB, onsets (sec), bpm estimate, key estimate (+ confidence), 64-column peaks |
| `sample_process` | ordered chain of ops (below), one output file |
| `sample_slice` | cut into slices: `mode: onsets` (transients), `grid` (every N beats at `bpm`), `equal` (N parts). Zero-crossing snapped. Writes `name_01.wav…`, returns slice list |
| `sample_flip` | rebuild a loop from slices: `order` like `[0,3,2,2,"r5",7]` (`rN` = reversed, `null` = silence), each slot `stepBeats` long at `bpm`, optional per-slot `pitch` semitones |
| `sample_extract_drums` | onset hits classified kick/snare/hat/other by spectrum; writes one-shots per class (best hit, plus all with `all: true`) and returns a 16th-grid pattern per class at the detected or given bpm |
| `sample_key_match` | detect key, shift to `targetKey` (nearest direction, ±6 st), tempo preserved |
| `sample_tempo_match` | stretch to `targetBpm` from detected/given `bpm`, pitch preserved |

`sample_process` ops (`{op, ...}`):

| op | params |
|---|---|
| `trim` | `start`, `end` sec |
| `reverse` | — |
| `gain` | `db` |
| `normalize` | `peakDb` (default −1) |
| `fade` | `in`, `out` sec |
| `pitch` | `semitones`, `mode: 'varispeed' \| 'preserve'` (varispeed changes length, like a sampler; preserve keeps length) |
| `stretch` | `ratio` (>1 longer), pitch preserved |
| `lowpass` / `highpass` / `bandpass` | `hz`, `q` (biquad, RBJ), `slope: 12\|24` |
| `lowend` / `highend` | shortcuts: lowpass 200 Hz / highpass 2 kHz, `hz` overridable |
| `saturate` | `drive` dB, `mode: tanh \| hard \| fold`, `mix` 0..1, output gain-compensated |
| `bitcrush` | `bits`, `downsample` |
| `mono` | — |
| `loop` | `times` |

Honest limits: drum extraction is transient classification, not ML source
separation — hits that overlap other material carry bleed (each class gets a
matching filter to reduce it). Key detection is a Krumhansl chroma correlation;
it uses an 8192-point FFT, ignores bins below 80 Hz, and weights chroma peaks
by the logarithm of their magnitude plus one. On drums or noise it returns
low confidence, and the tool says so.

## Project tools (live app)

Electron main starts the bridge on `127.0.0.1` with an ephemeral port. It
writes `{port, token, pid}` to `<userData>/agent-bridge.json` with mode 0600
where the OS honours it, and removes the file on quit. For each call, the MCP
server picks the newest `agent-bridge.json` by modification time from the
`synth-daw` and `Synth DAW` app data directories. `SYNTH_BRIDGE_FILE` overrides
that search. The server checks that the recorded PID exists before sending the
token and treats a permission-denied process probe as evidence it exists.
Launch with `SYNTH_AGENT_BRIDGE=0` to disable the bridge.

The bridge accepts only JSON `POST /call` requests with
`Authorization: Bearer <token>` and `Host: 127.0.0.1:<port>`. It rejects
requests with an `Origin` header or a body over 64 MiB, sends no CORS headers,
and waits up to 120 seconds for the renderer. A missing configuration, dead
PID, or refused connection reports that Synth is not running. A 504 reports
that the change may still have been applied and directs the caller to check
`project_state` before retrying.

Each mutating call is **one `dispatchBatch`**, so one Ctrl+Z undoes what the
agent did.

| Tool | Does |
|---|---|
| `project_connect` | Select the live desktop bridge or generate a pairing code for a browser tab |
| `project_state` | bpm, time signature, tracks (id, name, type, instrument, clips, patterns), kits (slots), via `buildDigest` |
| `project_apply_plan` | the DAW-assistant plan vocabulary (`specs/daw-assistant.md`), validated by `validatePlan`, applied by `applyPlan` |
| `project_set_bpm` | tempo |
| `track_add` | MIDI track with an instrument (`palette`, `kit`, `pack`, `rack`), or audio track |
| `pattern_write` | write a looping pattern on a track using `bars` and `resolution`: `steps` strings per row (`"x...x...X..x...."`, `X` accent, `x` hit, `.` rest, `-` tie) keyed by kit pad / note name, or raw `notes`. Drops notes starting outside the pattern and clips durations at its end. With `replace: false`, keeps existing notes and applies the same bounds to them when shortening the pattern |
| `arrange` | chain patterns into the timeline: `sections: [{bars, patterns: {trackId: patternName}}]` lays arrangement copies bar by bar. By default it removes overlapping non-loop MIDI clips on each target track. `clear: true` wipes all non-loop MIDI clips on involved tracks |
| `sample_to_track` | put a workspace WAV on an audio track as a clip at `bar` |
| `sample_to_pads` | load workspace WAVs onto kit pads (`note` → file), e.g. straight from `sample_extract_drums` |
| `render_stems` | bounce each track (or `trackIds`) alone to `stems/<track>.wav` in the workspace; `bars` or to the last clip end |
| `render_mix` | bounce the whole arrangement to the workspace |

Stems use `TimelinePlayer.bounce` with the track list filtered to one track, so
they inherit its limits: no mixer volume/pan, no insert effects or sends, FM-1
tracks refused. Loop patterns are not heard until `arrange` places copies.
Stems share the same render length and report a reason for each skipped FM-1
track. Without `bars`, the length runs to the last arrangement clip end, or
one bar for an empty arrangement.

Project tools accept track IDs and exact track names. A `sample_to_track` bar
is one-based and defaults to 1. This tool needs an open project folder for
`recordings/` and decodes the WAV before writing it. Sample names must be
strings and are sanitized to `\w`, `.`, and `-`. The MCP tool derives the
name from the input filename when omitted, and the renderer uses `agent-sample`
when it receives no name or sanitization leaves it empty. `sample_to_pads`
stores samples in IndexedDB, so it works before the project has a folder.

## Workflow the agent is meant to do

1. `project_state` — see what's there.
2. `track_add` a kit track, `pattern_write` a beat, `pattern_write` a bass line on
   a palette track.
3. `arrange` intro/verse/drop from those patterns.
4. `render_stems` — one WAV per instrument.
5. `sample_slice` the bass stem on the beat, `sample_flip` it, `sample_process`
   `pitch −12` + `lowend` + `saturate`, `sample_to_track` it back.
6. Bring an outside loop: `sample_analyze`, `sample_tempo_match`,
   `sample_key_match`, `sample_extract_drums`, `sample_to_pads`.

## Files

```
src/shared/sample-lab/wav.js        decode/encode WAV (pure)
src/shared/sample-lab/dsp.js        ops: reverse, gain, fades, biquads, saturate, crush, resample, WSOLA stretch, pitch
src/shared/sample-lab/analyze.js    fft, onsets (reuses pads/slicer.js), bpm, chroma key, drum classify
src/shared/sample-lab/chop.js       slice regions, flip assembly
src/shared/agent/patterns.js        step strings → notes, arrangement layout (pure)
src/mcp/server.js                   stdio JSON-RPC MCP (no SDK: newline-delimited JSON-RPC 2.0)
src/mcp/sample-tools.js             sample tool table
src/mcp/project-tools.js            project tool table + bridge client
src/mcp/web-peer.js                 MCP loopback listener for paired browser tabs
src/main/agent-bridge.js            127.0.0.1 HTTP relay → renderer
src/renderer/js/agent/bridge-handler.js   renderer methods over ProjectStore / bounce
```

No new npm dependency. The MCP protocol surface used (initialize, tools/list,
tools/call, ping) is small enough to own; the SDK would add zod and transport
layers for nothing we use.

## Web bridge

Project tools can pair with Synth open in a browser tab, including
`https://synth.zakharhome.org`, `http://themachine/synth/`, and local development.

### Why the Electron bridge cannot be reused

The Electron bridge is a server inside the app. A browser tab cannot listen, so the
direction flips: the **MCP process listens on loopback and the page connects out to it**.
The renderer reuses `createBridgeHandler` through `initAgentBridge(bridge)` in
`src/renderer/js/app.js`. Each transport supplies `onRequest(fn)` and `reply(msg)`.
Payloads are JSON with base64 WAV.

### HTTP long-polling

The page holds `GET /next` for up to 25 seconds and polls again after an idle `204`.
It runs one call at a time through the existing handler and sends the result with
`POST /reply`. A newer pending poll replaces the older one with `409`. On a network
failure the tab retries with exponential backoff from one to ten seconds.

### Pairing and security

The page cannot read `agent-bridge.json`, so the token reaches it by hand:

1. Agent calls `project_connect`. With no live Electron bridge, the MCP process binds the
   first free port in **47811–47820** on `127.0.0.1` and returns a pairing code
   `<port>-<token>`. Each call generates a fresh ten-character base32 token,
   invalidates the old pairing and rejects its pending calls.
2. User pastes the code into **Connect agent…** (native `<dialog>` on the `⋯` menu, hidden
   in Electron). The page stores it in `sessionStorage` and resumes after reload.
   Disconnect clears the saved code and stops polling.
3. Chrome shows its Local Network Access prompt once per site; the user allows it.

Checks on every request (pure `checkPeerRequest`, unit-tested like `checkRequest`):

- `Host` is `127.0.0.1:<port>` (blocks DNS rebinding).
- `Origin` is in an exact allowlist with `https://synth.zakharhome.org`, `http://themachine`,
  `http://192.168.1.3`, `http://localhost:5173`, and `http://localhost:4173`. Extend it with
  repeatable `--allow-origin` flags or a comma-separated `SYNTH_MCP_ORIGINS` value.
  CORS echoes only exact allowlisted origins. Missing origins, unknown origins, and `*` are refused.
- Bearer token, timing-safe; five bad tokens close the listener until `project_connect`
  runs again.
- The listener enforces the 64 MiB reply cap during upload and gives calls 120 seconds.
  The MCP server closes the listener when stdin ends.

The Electron bridge keeps its rules (no CORS, `Origin` rejected). This is a separate
listener in the MCP process with the opposite `Origin` rule, on purpose: its only clients
are pages.

### Browser rules that shape it

- **Mixed content:** `http://127.0.0.1` counts as potentially trustworthy, so an HTTPS page
  may fetch it in Chrome and Firefox. Safari refuses; Safari is unsupported here.
- **Local Network Access (Chrome 142+):** a public or LAN origin reaching loopback needs the
  per-site permission. `localhost` dev pages do not trigger it.
- **CSP:** `src/renderer/index.html:6` becomes `connect-src 'self' http://127.0.0.1:*`.
  This is the reviewed change AGENTS.md asks for. It only opens loopback, not a third party.
- **Audio:** renders use `OfflineAudioContext` and decoding works on a suspended context,
  so no click is needed per call. VST3 inserts bypass on web as they already do.

### Routing in the MCP

`project-tools.js` picks a transport per call: live Electron bridge first (PID check as
today), else a paired page, else an error naming both ways in (start the app, or run
`project_connect` and paste the code). Several agents can each run their own MCP process;
each gets its own port, and a page pairs with one at a time (newest pairing wins).

### Gaps on web

| Tool | Web behaviour |
|---|---|
| `sample_to_track` | needs an open project folder (directory handle, HTTPS only); refuses with a message otherwise |
| `sample_to_pads` | works everywhere (IndexedDB) |
| `render_stems` / `render_mix` | work; WAV comes back over `POST /reply` |
| everything else | works |

### Files

```
src/mcp/web-peer.js                          listener, checkPeerRequest (pure), queue, long-poll
src/mcp/project-tools.js                     transport routing, project_connect tool
src/renderer/js/agent/web-transport.js       createWebBridge({ port, token, fetch }) -> { onRequest, reply, close }
src/renderer/js/components/agent-connect-dialog.js   paste code, show status
src/renderer/js/app.js                       attach desktop or browser transport to the shared handler
src/renderer/index.html                      CSP connect-src
tests/mcp-web-peer.test.js, tests/agent-web-transport.test.js
```

### Verify

- Automated tests cover the request checks, real HTTP polling and reply handling,
  lockout, body limits, the browser poll loop, and Electron-first routing.
- Local: verified in Edge against a served `out/renderer` and the MCP process.
  Ran `track_add`, `pattern_write`, `arrange`, `sample_to_pads`, `render_stems`, and
  `render_mix`, then verified pairing after reload, Disconnect, and shutdown on stdin EOF.
- Hosted: after a fleet deploy, pair from `https://synth.zakharhome.org` in Chrome, accept
  the LNA prompt, repeat one render.

## Phases

| Phase | Scope | State |
|---|---|---|
| 0 | spec, MCP core, workspace path guard | shipped |
| 1 | sample-lab DSP + headless sample tools + tests | shipped |
| 2 | Electron bridge + project tools + tests | shipped |
| 3 | transport (play/stop/loop region) over the bridge | deferred — render covers the agent's need to hear results |
| 4 | per-stem mixer/FX in bounce | deferred — needs bounce to build the mixer graph offline |
| 5 | ML stem separation (Demucs-class) | deferred — needs a model runtime; out of the no-dependency budget |
| 6 | web bridge: project tools from a browser tab (see Web bridge) | shipped |

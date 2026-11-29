# Pads view: functional assessment and gap analysis

Status: assessment and plan, 2026-11-28; workstreams A–E shipped (see §5). Built from code reads only, nothing run in a browser.
Compared against Akai MPC, Maschine, the Ableton Drum Rack, FL FPC, Koala and the SP-404.

## 1. Bug: pads ignore the selected synth preset

**Root cause:** `padsTrack()` at `src/renderer/js/app.js:1069-1081`. Each on-screen or PC-key pad press goes through it, and so do `padsRelease` (`:1088`) and `startPadsLoop` (`:1133`):

1. If the armed track's instrument is a `kit`, that track is used.
2. If not, the code finds the first kit track and quietly re-arms it: it sets `_midiTargetTrackId`, then calls `refreshHot()` and `syncInstrumentUi()`.
3. If there is no kit track, it creates a "Pads" track with the `default-909` kit.

So a pad press always plays the 909 kit and moves the global arm. That also changes the instrument slot shown on F1, and the next pad press reverts any preset the user picks. The "bank 3" the user sees is most likely the kit or Pads track being re-armed. Check: pick a synth preset, press a pad in F5, and watch the slot flip to "Drum Kit".

Other details:
- `getKit` (`app.js:1425`) falls back to `DEFAULT_KIT_ID`, so the grid shows 909 labels whatever is armed.
- Hardware SMC-PAD notes do not go through `padsTrack()` (`app.js:2416-2474`). Hardware respects the selection until an on-screen press re-arms the kit.
- This was deliberate: `specs/pads-view.md:64` says "What plays the pads: `{type:'kit'}`" (#54). No test covers it.

**Fix (decided 2026-11-28):** the pads keep their own kit track, as the spec says, but a pad press must **never move the global arm**. The keyboard stays on the armed synth while the pads play the kit, at the same time:
- `padsTrack()` returns the pads' kit track, held in pad state or the first kit track, and stops writing `_midiTargetTrackId` and calling `syncInstrumentUi()`.
- Recording to the kit track is its own target, so the gate in `pads/pads-session.js:13` (`armedType === 'kit'`) needs to check that track instead of the armed one.
- Hardware pads (SMC-PAD) should reach the same kit track by device (see §3, multi-MIDI). Today they go to whatever track is armed.

What a pad can hold is the other half (§3): every pad should be able to hold a sample **or an instrument** (palette voice, pack preset, rack, FM-1) at a chosen note. The kit slot model already has a `voice` discriminator (`pads/kit.js:47`, `voice: 'sample'` alongside the 909 voices), so an instrument slot fits it.

## 2. What exists today

| Area | State |
|---|---|
| Grid | 4 banks (A-D) × 16 pads = notes 36-99. The default 909 kit fills notes 36-59: bank A full, bank B pads 1-8 (aliases), banks C and D silent with no empty state |
| Assign a sound | (a) drop an audio file on one pad, with no visible hint (only mentioned in Shift-hover help); (b) SLICE…, which always overwrites **bank A pads 1-16** with no choice of target |
| Prerequisite | Drop and slice need an armed kit track (`app.js:1249`). In a fresh project the first drop fails with "Arm a kit track first", though a pad press would have created the track |
| Per-pad params | tune, decay, filter, level. Set by knobs acting on the *last-hit* pad, which has no visible selection marker. The hat choke is hard-coded. Mute is global and reachable only through Overlay → MENU |
| Velocity | on-screen pads always play at velocity 108 |
| Loop record | Layer/overdub, undo, wipe, count-in, metronome, Snap (grid + strength, applied at record time only), swing, Repeat, Full level, Ladder. Recording goes to one "Pads loop" clip per kit track starting at beat 0. LAYER does nothing unless the global transport is playing, and the view has no play button |
| Persistence | kits and pad settings are saved in the project (schema v7). **Sample audio lives only in IndexedDB**, so a reloaded or shared project has silent pads with no warning |
| Spec phases 0-5 | built. Hardware checks pending for phases 1, 3, 4 and 5. Missing from the spec: Kit editor dialog, Pad test dialog, pan, choke editing, slots pointing at palette or pack sounds. The spec header still says "plan, not built" |
| Unrelated | `components/pad-grid.js` is a separate 8-pad GM grid on F1, not the Pads view |

## 3. Gap analysis vs common MPC/DAW workflows

Priority: **P0** = without it the view is not usable as an MPC; **P1** = expected by anyone who has used one; **P2** = differentiator, defer.

### Pad assignment and the kit model

| Capability | Standard? | Here | Gap | Pri |
|---|---|---|---|---|
| Pad focus: click selects a pad, the selection is visible, and everything edits it | yes, all | knobs edit the last-hit pad, with no marker | add a selected-pad state with an outline and a pad name/param panel | P0 |
| Select a pad, then browse and load (sample, pack preset, synth voice) | yes, all | none | "Assign…" on the selected pad opens the instrument browser (one-shots, packs, palettes, racks, FM-1, 909 voices) | P0 |
| A pad holds an instrument, not only a sample (Maschine sound slot, MPC per-pad program/keygroup, Drum Rack chain with any instrument) | yes | sample or 909 voice only | slot `{ voice: 'instrument', instrument: {type, …}, note }` built through the one instrument factory (`specs/ui-shell.md`); per-pad tune moves the note | P0 |
| Drag from a browser or file onto a pad | yes | file drop only, no visible hint | an "Drop sample" hint on empty pads; multi-file drop fills consecutive pads | P1 |
| Empty pad state | yes | silent, no flash, no label | dim "empty" label, click opens Assign | P0 |
| Clear, copy, swap pads | yes | `setKitSlot(null)` exists in the store but nothing in the UI calls it | context menu: clear / copy / paste / swap | P1 |
| Kit save, load, browse, new | yes | dropdown with one entry (`default-909`) | new/duplicate/rename kit; kit list in the existing library | P1 |
| Slice to a chosen pad or bank | yes | always bank A 1-16 | target = selected pad onward / current bank | P1 |
| Pan, ADSR/one-shot vs gate, reverse | yes | tune, decay, filter, level only | pan + one-shot/gate first | P1 |
| User choke and mute groups | yes | hat choke only | choke group number per pad | P1 |
| Velocity layers, round robin | differentiator | none | defer | P2 |
| Samples saved with the project | yes (MPC/Live embed or collect) | IndexedDB only | include sample bytes in the project file, or warn on load when missing | P0 (data loss) |

### Performance

| Capability | Standard? | Here | Gap | Pri |
|---|---|---|---|---|
| Velocity from on-screen pads | most (pointer Y position, or pressure) | fixed 108 | velocity from vertical hit position; Full Level already exists | P1 |
| Note repeat with rate and swing | yes | yes (Repeat) | needs a clearer label, plus rate visible | P1 |
| Pads as keyboard (one pad's sound played chromatically across the 16 pads) | yes | none | per-bank mode toggle: the selected pad's sound across 16 semitones | P1 |
| Pad mute/solo | yes | mute buried in Overlay → MENU | M/S on the selected-pad panel | P1 |
| 16 Levels, scales/chords, aftertouch | differentiator | none (aftertouch parsed, not consumed) | defer | P2 |

### Sequencing

| Capability | Standard? | Here | Gap | Pri |
|---|---|---|---|---|
| Live loop record with overdub | yes | yes, but only when transport is playing and the view has no play button | play/stop in the view, or LAYER starts transport | P0 |
| Erase while held | yes | wipe only (whole pass) | hold Erase + pad removes that pad's hits | P1 |
| Quantize after recording, with strength | yes | input quantize only | post-quantize on the Pads loop clip (the piano roll already has a snap grid) | P1 |
| Per-pad step grid | yes (MPC Step Seq, Maschine) | the 16-step Sequencer exists but has no link to pads | show the selected pad's row as 16 steps over the Pads loop clip | P1 |
| Multiple patterns, choose length | yes | one clip per kit track, starting at beat 0 | patterns as clips; new pattern = new clip at the playhead | P1 |
| Song mode / arranging patterns | yes | Arrange exists, but pads only write one loop at beat 0 | follows once patterns are clips | P2 |
| One pattern store | yes | three unconnected stores: Sequencer tracks, 909 `state.patterns`, arrange clips | long-term: converge on arrange clips | P2 |
| Global swing, metronome, count-in | yes | metronome and swing live in `state.pads`; count-in is a menu toggle | move to transport state | P1 |

### Mixing and integration

| Capability | Standard? | Here | Gap | Pri |
|---|---|---|---|---|
| Per-pad mixer / routing / FX | yes | per-track mixer only (vol, pan, M/S, 4 inserts, 2 fixed sends) | defer per-pad routing; level and pan per pad is enough | P2 |
| Bounce / stems / MIDI export | yes | bounce exists; no stems, no MIDI export | defer | P2 |
| Controller mapping | yes | SMC-PAD learn, profile and LEDs built; hardware check pending | finish phase 0 hardware capture | P1 |

### Multi-MIDI: keyboard and pad controller at the same time

The app can listen to **only one MIDI input**. `MidiController.selectInput` (`midi/MidiController.js:58`) keeps a single `_input` and clears the previous one. `device-group.js` merges mirrored ports of one device; it doesn't open several devices. Routing is by channel only (`midi/midi-routing.js`): declared channel, otherwise the armed track, otherwise the single Omni track. The event already carries `device` (`MidiController.js:103`), but routing ignores it. So a keyboard and an SMC-PAD can't play two tracks together, unless the hardware is set to different channels *and* you could open both ports, which you can't.

| Capability | Standard? | Here | Gap | Pri |
|---|---|---|---|---|
| Several MIDI inputs open at once | yes, all DAWs | one input | open every enabled input (one per `groupInputs` group); per-device enable toggles | P0 |
| Per-track input: device + channel (Live "MIDI From", Logic/MPC track input) | yes | channel only, device ignored | `track.midiInput = { device, channel }`; `routeChannel` gets a device filter, still pure and testable | P0 |
| Pad controller drives the pads' kit track, keyboard drives the armed synth | yes (MPC/Maschine default) | both go to the armed track | the pad profile's device routes to the pads' kit track by default | P0 |
| Per-device state (sustain, program, note map, velocity curve) | yes | single `_holdState`, `_channelPrograms`, `_noteMap`, `_curve` | key that state by device, so one device's pedal doesn't hold the other's notes | P1 |
| Record several inputs to several tracks in one pass | yes | one armed track records | defer | P2 |
| MIDI out / clock (pad LEDs aside) | yes | not started (by design, `specs/midi-bridge.md`) | build when hardware needs it | P2 |

### Discoverability

| Convention | Here | Gap |
|---|---|---|
| On-screen hints / context help | Shift-hover only | persistent one-line hint for the selected pad / empty pad |
| Plain labels | OVERLAY, MENU, LADDER, REPEAT hold, LEARN | rename or add tooltips (`title=`) |
| Factory content | one 909 kit, banks C and D empty | a few default kits; banks C and D chromatic over the armed instrument, or hidden until used |

## 4. Recommended order

1. **Fix §1**: pads play their kit track without re-arming. Removes the "bank 3" bug; the keyboard keeps the selected synth.
2. **Pad focus + Assign + instrument slots**: a selected pad, an empty state, "Assign…" through the existing instrument browser, and slots that hold a sample or any instrument at a note. Answers "how do I put a sound on a pad".
3. **Multi-MIDI**: all inputs open, per-track device + channel input, pad controller routed to the kit track. Keyboard and pads at once.
4. **Samples persist**: save sample bytes with the project, or warn about missing ones.
5. **Loop record usable**: play/stop in the view, post-quantize, erase-while-held, slice target = selected pad.
6. **Kit management**: new/duplicate/rename, clear/copy/swap, pan, one-shot/gate, choke groups, pads-as-keyboard.
7. **Patterns as clips**, then song mode via Arrange.

Items 1, 2, 3 and 5 together are the minimum for the view to feel like an MPC. The rest is depth.

## 5. Implementation plan (decided 2026-11-28)

Decision added: **retire the 909 Rhythm Composer and the synth page's 16-step Sequencer**, and replace both with one generic **Sequencer** tab (F4). It is a step grid over MIDI clips on any MIDI track: rows are pads for a kit track, pitches for a melodic track. It writes arrange clips, so there is one pattern store. A v7→v8 migration converts existing 909 patterns into MIDI clips on a kit track. The synth page loses its sequencer section.

Workstreams. Each runs in its own worktree/branch, parallel where files allow:

| WS | Branch | Scope | Depends | Status |
|---|---|---|---|---|
| A | `mzakhar/pads-slots` | §1 re-arm fix (pads' own kit track); pad focus/selection, empty state, Assign… via instrument browser, Clear/Copy/Swap; instrument slots `{voice:'instrument', instrument, note}` | — | shipped #71 |
| B | `mzakhar/multi-midi` | all inputs open; per-device curve/note map/output; `track.midiDevice` + channel; device-aware routing; per-device hold/program/sounding state; pad device routes to the pads' kit track | — (integrates with A's pads track on merge) | shipped #69 |
| C | `mzakhar/sample-persist` | embed referenced user samples in saved projects, restore on open, warn on missing | — | shipped #67 |
| D | `mzakhar/generic-sequencer` | remove the 909 view + synth-page Sequencer; new Sequencer tab over arrange clips; schema v8 migration of 909 patterns | — | shipped #70 |
| E | `mzakhar/pads-loop` | play/stop in the Pads view, post-quantize, erase-while-held, slice to selected pad/bank, velocity from hit position | A | this branch |
| F | later | kit management (new/rename, pan, one-shot/gate, choke groups, pads-as-keyboard); pad patterns as clips through D's Sequencer | A, D | not started |

# DAW Plugin Support

## Goal

Let Synth host DAW plugins as both **MIDI track instruments** and **mixer channel
insert effects** across both environments Synth ships in:

1. **Web plugins (`format: 'web'`)** — pure Web Audio API instruments and
   effects that run everywhere (browser, plain-HTTP LAN, HTTPS, Electron, and
   `OfflineAudioContext` bounce) without requiring `AudioWorklet`.
2. **Native VST3 plugins (`format: 'vst3'`)** — real `.vst3` instruments and
   effects (such as `Koala.vst3` / `KoalaFX.vst3`) hosted in Electron Desktop
   via an out-of-process VST3 sidecar (`scripts/vst3-host.py`, powered by
   `pedalboard`/JUCE). Projects saved with VST3 plugins open cleanly on the web
   deploy with an honest "desktop-only / missing" badge and passthrough bypass.

## Data Model

### Catalog Entry

```js
{
  id: 'web:tape-sat' | 'vst3:<id>',
  format: 'web' | 'vst3',
  kind: 'instrument' | 'effect',
  isInstrument: boolean,
  isEffect: boolean,
  name: string,
  vendor: string,
  path: string | null,
  pluginName: string | null,
  parameters: [{
    id: string,
    name: string,
    min: number,
    max: number,
    step: number,
    defaultValue: number,
    label: string,
    unit: string,
  }]
}
```

### Track Instrument (`ProjectStore` v9)

```js
{
  type: 'plugin',
  pluginId: string,
  format: 'web' | 'vst3',
  name: string,
  path?: string | null,
  pluginName?: string | null,
  params: { [paramId]: number },
  state?: string | null,          // base64 raw_state chunk (VST3)
  bendRange?: number,
  modDest?: 'default' | 'off',
}
```

### Mixer Insert Effect (`track.effects[]`)

```js
{
  id: string,
  type: 'plugin',
  params: {
    pluginId: string,
    format: 'web' | 'vst3',
    name: string,
    path?: string | null,
    pluginName?: string | null,
    values: { [paramId]: number },
    state?: string | null,
    bypass?: boolean,
  }
}
```

## Native VST3 Host Protocol

`src/main/plugin-host.js` spawns `scripts/vst3-host.py` and speaks
newline-delimited JSON over stdin/stdout. Before importing `pedalboard` or
loading any plugin binary, the sidecar duplicates fd 1 to a private protocol
stream and redirects OS fd 1 to stderr so chatty VST3 binaries (e.g., Koala's
`[debug]` logs) never corrupt the JSON-RPC channel.

- **Windows bundle resolution**: a `.vst3` directory bundle is resolved to
  `<bundle>.vst3/Contents/x86_64-win/<name>.vst3` automatically before calling
  `pedalboard.VST3Plugin.get_plugin_names_for_file()`.
- **Multi-plugin bundles**: one `.vst3` file may expose multiple sub-plugins
  (e.g. `Koala.vst3` exposes `Koala Sampler (Instrument)` and
  `Koala Sampler (Effect)`). Each sub-plugin gets its own catalog entry keyed by
  `(path, pluginName)`.
- **Path authorization**: `src/main/plugin-host.js` only loads `.vst3` binaries
  located within default OS VST3 directories or user-registered plugin folders.
- **Native GUI & live audio**: `openEditor` starts a real-time `sounddevice`
  duplex audio stream (selected mic/line input → `plug.process()` → speakers,
  falling back to output-only) while `plug.show_editor()` is open, and returns
  the updated `stateBase64` + `params` snapshot when closed. On Windows, a
  Win32 helper thread centers the JUCE HWND on screen (`x >= 40, y >= 40`) and
  sets the window title to the plugin name (avoiding JUCE's `Top = -31`
  off-screen title bar). Audio devices are listed via `listAudioDevices` and
  configured in the Plugin Manager (`⋯ → Plugins…`). Note: `pedalboard` does
  not expose a live VST3 `AudioPlayHead`, so plugins with internal sequencers
  should disable "Sync to Host" to use their own transport, or be sequenced
  from Synth's Sequencer/Pads/Arrange.

## UI Integration (`specs/ui-shell.md`)

No new bar, rail, or sidebar is added:

- **Plugin Manager `<dialog>`**: opened from the `⋯` menu (`Plugins…`) or from
  the Mixer insert picker. Lists Web and VST3 plugins, manages scan folders in
  Electron, and rescans.
- **Instrument Browser**: adds a `PLUGINS` scope chip alongside `ALL`, `PACKS`,
  `INTERNAL`, `RACKS`, `PRESETS`, `FM-1`.
- **Instrument Settings**: adds `Plugin` to the `Patch` tab source picker, with
  live parameter controls and `Open Native GUI` / `Capture State` for VST3.
- **Synth Knob Panel**: renders live parameter sliders for the armed plugin
  track plus a `Native GUI` button for VST3 plugins.
- **Mixer Strips**: wires the 4 insert slots (`+` opens the Insert Picker
  dialog for built-in FX + Web FX plugins + VST3 FX plugins; clicking an
  occupied slot opens its live parameter / bypass / native GUI / remove dialog).

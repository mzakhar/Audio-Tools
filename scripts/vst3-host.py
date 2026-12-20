#!/usr/bin/env python3
"""
vst3-host.py — Out-of-process native VST3 plugin host sidecar for Synth DAW.

Speaks newline-delimited JSON-RPC over stdin and a duplicated protocol fd
(originally stdout). OS fd 1 is redirected to stderr before importing
pedalboard so chatty VST3 binaries (such as Koala's debug output) never
corrupt the JSON protocol stream.
"""

import base64
import json
import os
import sys
import threading
import time
import traceback

# Preserve original stdout for JSON-RPC and redirect fd 1 -> stderr
_PROTO_FD = os.dup(1)
os.dup2(2, 1)
_PROTO_OUT = os.fdopen(_PROTO_FD, "w", encoding="utf-8", buffering=1)
sys.stdout = sys.stderr

try:
    import numpy as np
    import pedalboard
    from pedalboard import VST3Plugin
    _PEDALBOARD_ERROR = None
except Exception as exc:  # pragma: no cover
    np = None
    pedalboard = None
    VST3Plugin = None
    _PEDALBOARD_ERROR = str(exc)

try:
    import sounddevice as sd
    _SD_ERROR = None
except Exception as exc:  # pragma: no cover
    sd = None
    _SD_ERROR = str(exc)

_INSTANCES = {}


def _send(obj):
    _PROTO_OUT.write(json.dumps(obj, separators=(",", ":")) + "\n")
    _PROTO_OUT.flush()


def _resolve_vst3_binary(bundle_path):
    """Resolve a .vst3 bundle directory to its platform binary when required."""
    if not os.path.isdir(bundle_path):
        return bundle_path
    if sys.platform == "win32":
        for arch_dir in ("x86_64-win", "x86-win"):
            candidate_dir = os.path.join(bundle_path, "Contents", arch_dir)
            if os.path.isdir(candidate_dir):
                for entry in os.listdir(candidate_dir):
                    if entry.lower().endswith(".vst3"):
                        return os.path.join(candidate_dir, entry)
    return bundle_path


def _find_vst3_bundles(folders):
    found = []
    seen = set()
    for folder in folders or []:
        if not folder or not os.path.isdir(folder):
            continue
        for root, dirs, files in os.walk(folder):
            # Treat *.vst3 directories as atomic bundles (do not recurse inside)
            vst3_dirs = [d for d in dirs if d.lower().endswith(".vst3")]
            for d in vst3_dirs:
                full = os.path.normpath(os.path.join(root, d))
                key = full.lower()
                if key not in seen:
                    seen.add(key)
                    found.append(full)
            dirs[:] = [d for d in dirs if not d.lower().endswith(".vst3")]
            for f in files:
                if f.lower().endswith(".vst3"):
                    full = os.path.normpath(os.path.join(root, f))
                    key = full.lower()
                    if key not in seen:
                        seen.add(key)
                        found.append(full)
    return found


def _serialize_parameters(plugin):
    params = []
    for key, param in plugin.parameters.items():
        try:
            raw = float(param.raw_value)
        except Exception:
            raw = 0.0
        try:
            rng = param.range
            step = float(rng[2]) if rng and len(rng) >= 3 and rng[2] else 0.01
        except Exception:
            step = 0.01
        try:
            label = str(param.name or key)
        except Exception:
            label = str(key)
        try:
            unit = str(getattr(param, "label", "") or "")
        except Exception:
            unit = ""
        params.append({
            "id": str(key),
            "name": label,
            "min": 0.0,
            "max": 1.0,
            "step": step if step > 0 and step <= 1 else 0.01,
            "defaultValue": max(0.0, min(1.0, raw)),
            "label": label,
            "unit": unit,
        })
    return params


def _snapshot_params(plugin):
    out = {}
    for key, param in plugin.parameters.items():
        try:
            out[str(key)] = float(param.raw_value)
        except Exception:
            pass
    return out


def _require_pedalboard():
    if _PEDALBOARD_ERROR or pedalboard is None:
        raise RuntimeError(f"pedalboard unavailable: {_PEDALBOARD_ERROR or 'not installed'}")


def _handle_ping(_params):
    return {
        "ok": _PEDALBOARD_ERROR is None,
        "backend": "pedalboard",
        "version": getattr(pedalboard, "__version__", None) if pedalboard else None,
        "liveAudio": sd is not None,
        "error": _PEDALBOARD_ERROR,
    }


def _handle_list_audio_devices(_params):
    if sd is None:
        return {
            "available": False,
            "error": _SD_ERROR or "sounddevice not installed",
            "inputs": [],
            "outputs": [],
            "defaultInputId": None,
            "defaultOutputId": None,
        }
    try:
        defaults = sd.default.device
        default_in = int(defaults[0]) if defaults and defaults[0] is not None and defaults[0] >= 0 else None
        default_out = int(defaults[1]) if defaults and defaults[1] is not None and defaults[1] >= 0 else None
    except Exception:
        default_in = None
        default_out = None

    inputs = []
    outputs = []
    for idx, dev in enumerate(sd.query_devices()):
        try:
            host_api = sd.query_hostapis(dev["hostapi"])["name"]
        except Exception:
            host_api = ""
        # On Windows, keep MME & WASAPI (skip DirectSound/WDM-KS duplicates for a clean picker)
        if sys.platform == "win32" and host_api and ("WASAPI" not in host_api and "MME" not in host_api):
            continue
        name = str(dev.get("name") or f"Device {idx}")
        sr = float(dev.get("default_samplerate") or 44100.0)
        if dev.get("max_input_channels", 0) > 0:
            inputs.append({
                "id": idx,
                "name": name,
                "hostApi": host_api,
                "channels": int(dev["max_input_channels"]),
                "sampleRate": sr,
                "isDefault": idx == default_in,
            })
        if dev.get("max_output_channels", 0) > 0:
            outputs.append({
                "id": idx,
                "name": name,
                "hostApi": host_api,
                "channels": int(dev["max_output_channels"]),
                "sampleRate": sr,
                "isDefault": idx == default_out,
            })
    return {
        "available": True,
        "error": None,
        "inputs": inputs,
        "outputs": outputs,
        "defaultInputId": default_in,
        "defaultOutputId": default_out,
    }


def _handle_scan(params):
    _require_pedalboard()
    folders = params.get("folders") or []
    bundles = _find_vst3_bundles(folders)
    plugins = []
    errors = []
    for bundle_path in bundles:
        resolved = _resolve_vst3_binary(bundle_path)
        try:
            names = VST3Plugin.get_plugin_names_for_file(resolved)
        except Exception as exc:
            errors.append({"path": bundle_path, "error": str(exc)})
            continue
        for sub_name in names:
            try:
                plug = pedalboard.load_plugin(resolved, plugin_name=sub_name)
                plugins.append({
                    "format": "vst3",
                    "name": sub_name or plug.name,
                    "pluginName": sub_name,
                    "vendor": "VST3",
                    "path": bundle_path,
                    "isInstrument": bool(plug.is_instrument),
                    "isEffect": bool(plug.is_effect),
                    "kind": "instrument" if plug.is_instrument else "effect",
                    "parameters": _serialize_parameters(plug),
                })
                del plug
            except Exception as exc:
                errors.append({"path": bundle_path, "pluginName": sub_name, "error": str(exc)})
    return {"plugins": plugins, "errors": errors}


def _handle_load(params):
    _require_pedalboard()
    instance_id = str(params["instanceId"])
    bundle_path = str(params["path"])
    plugin_name = params.get("pluginName")
    resolved = _resolve_vst3_binary(bundle_path)
    plug = pedalboard.load_plugin(resolved, plugin_name=plugin_name)
    state_b64 = params.get("stateBase64")
    if state_b64:
        try:
            plug.raw_state = base64.b64decode(state_b64)
        except Exception:
            pass
    initial_params = params.get("params") or {}
    for key, val in initial_params.items():
        if key in plug.parameters:
            try:
                plug.parameters[key].raw_value = max(0.0, min(1.0, float(val)))
            except Exception:
                pass
    _INSTANCES[instance_id] = plug
    return {
        "instanceId": instance_id,
        "name": plugin_name or plug.name,
        "isInstrument": bool(plug.is_instrument),
        "isEffect": bool(plug.is_effect),
        "parameters": _serialize_parameters(plug),
    }


def _handle_unload(params):
    instance_id = str(params["instanceId"])
    _INSTANCES.pop(instance_id, None)
    return {"ok": True}


def _handle_set_param(params):
    plug = _INSTANCES.get(str(params["instanceId"]))
    if plug is None:
        raise KeyError(f"Unknown plugin instance: {params.get('instanceId')}")
    key = str(params["paramId"])
    val = max(0.0, min(1.0, float(params["value"])))
    if key not in plug.parameters:
        raise KeyError(f"Unknown parameter: {key}")
    plug.parameters[key].raw_value = val
    return {"value": float(plug.parameters[key].raw_value), "stringValue": str(plug.parameters[key].string_value)}


def _handle_get_state(params):
    plug = _INSTANCES.get(str(params["instanceId"]))
    if plug is None:
        raise KeyError(f"Unknown plugin instance: {params.get('instanceId')}")
    raw = bytes(plug.raw_state or b"")
    return {
        "stateBase64": base64.b64encode(raw).decode("ascii") if raw else None,
        "params": _snapshot_params(plug),
    }


def _handle_set_state(params):
    plug = _INSTANCES.get(str(params["instanceId"]))
    if plug is None:
        raise KeyError(f"Unknown plugin instance: {params.get('instanceId')}")
    state_b64 = params.get("stateBase64")
    if state_b64:
        plug.raw_state = base64.b64decode(state_b64)
    return {"params": _snapshot_params(plug)}


def _ensure_editor_window_visible_win32(title, stop_event):
    """
    JUCE/pedalboard on Windows positions its editor client area at (0, 0),
    which pushes the 31px title bar above the top of the screen (Top = -31).
    Watch for our process's editor HWND, ensure standard caption/close chrome,
    rename it from "Pedalboard" to the plugin name, and center it on screen.
    """
    if sys.platform != "win32":
        return
    try:
        import ctypes
        from ctypes import wintypes
    except Exception:
        return

    user32 = ctypes.windll.user32
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    GWL_STYLE = -16
    WS_CAPTION = 0x00C00000
    WS_SYSMENU = 0x00080000
    WS_MINIMIZEBOX = 0x00020000
    SWP_FRAMECHANGED = 0x0020
    SWP_NOZORDER = 0x0004
    SWP_SHOWWINDOW = 0x0040
    SM_CXSCREEN = 0
    SM_CYSCREEN = 1

    my_pid = os.getpid()
    adjusted = set()
    deadline = time.monotonic() + 5.0

    while not stop_event.is_set() and time.monotonic() < deadline:
        found = []

        def _enum_cb(hwnd, _lparam):
            if not user32.IsWindowVisible(hwnd):
                return True
            pid = wintypes.DWORD(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value != my_pid:
                return True
            rect = wintypes.RECT()
            if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
                return True
            w = rect.right - rect.left
            h = rect.bottom - rect.top
            if w > 50 and h > 50:
                found.append((hwnd, rect, w, h))
            return True

        user32.EnumWindows(WNDENUMPROC(_enum_cb), 0)
        for hwnd, rect, w, h in found:
            if hwnd in adjusted:
                continue
            style = user32.GetWindowLongW(hwnd, GWL_STYLE)
            new_style = style | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX
            if new_style != style:
                user32.SetWindowLongW(hwnd, GWL_STYLE, new_style)
            if title:
                user32.SetWindowTextW(hwnd, str(title))
            screen_w = user32.GetSystemMetrics(SM_CXSCREEN) or 1280
            screen_h = user32.GetSystemMetrics(SM_CYSCREEN) or 800
            x = max(40, (screen_w - w) // 2)
            y = max(40, (screen_h - h) // 2)
            user32.SetWindowPos(hwnd, 0, x, y, w, h, SWP_FRAMECHANGED | SWP_NOZORDER | SWP_SHOWWINDOW)
            adjusted.add(hwnd)
        if adjusted:
            return
        time.sleep(0.05)


def _start_live_audio_stream(plug, params):
    """
    Start a real-time sounddevice stream feeding audio into/out of `plug` while
    its native editor window is open. Falls back from duplex (mic+speakers) to
    output-only if no input device is available or input opening fails.
    """
    if sd is None or np is None:
        return None, {"active": False, "error": _SD_ERROR or "sounddevice not installed"}

    enable_input = params.get("enableInput", True)
    req_in = params.get("inputDeviceId")
    req_out = params.get("outputDeviceId")
    if req_in == "none":
        enable_input = False
        req_in = None
    in_dev = int(req_in) if req_in is not None and str(req_in).lstrip("-").isdigit() else None
    out_dev = int(req_out) if req_out is not None and str(req_out).lstrip("-").isdigit() else None

    def _dev_info(dev_id, kind):
        try:
            if dev_id is not None:
                return dev_id, sd.query_devices(dev_id, kind)
            defaults = sd.default.device
            d_idx = int(defaults[0 if kind == "input" else 1])
            if d_idx >= 0:
                return d_idx, sd.query_devices(d_idx, kind)
        except Exception:
            pass
        return None, None

    out_idx, out_info = _dev_info(out_dev, "output")
    if out_info is None:
        return None, {"active": False, "error": "No audio output device available"}

    out_ch = min(2, max(1, int(out_info.get("max_output_channels", 2))))
    sr = float(out_info.get("default_samplerate") or 44100.0)
    blocksize = 512

    in_idx, in_info = _dev_info(in_dev, "input") if enable_input else (None, None)

    # Try full duplex (live mic/line input -> plugin -> speakers) when plugin accepts audio
    if enable_input and in_info is not None and getattr(plug, "is_effect", False):
        in_ch = min(2, max(1, int(in_info.get("max_input_channels", 1))))
        in_sr = float(in_info.get("default_samplerate") or sr)
        stream_sr = sr if abs(sr - in_sr) < 1 else 44100.0

        def _duplex_cb(indata, outdata, frames, _time_info, _status):
            try:
                if indata.shape[1] == 1:
                    stereo = np.vstack([indata[:, 0], indata[:, 0]]).astype(np.float32, copy=False)
                else:
                    stereo = np.ascontiguousarray(indata[:, :2].T, dtype=np.float32)
                res = plug.process(stereo, stream_sr, reset=False)
                outdata[:, 0] = res[0]
                if outdata.shape[1] > 1:
                    outdata[:, 1] = res[1] if res.shape[0] > 1 else res[0]
            except Exception:
                outdata.fill(0)

        try:
            stream = sd.Stream(
                device=(in_idx, out_idx),
                samplerate=stream_sr,
                blocksize=blocksize,
                channels=(in_ch, out_ch),
                dtype="float32",
                callback=_duplex_cb,
            )
            stream.start()
            return stream, {
                "active": True,
                "mode": "duplex",
                "sampleRate": stream_sr,
                "inputDevice": in_info.get("name"),
                "outputDevice": out_info.get("name"),
            }
        except Exception:
            pass  # Fall through to output-only stream

    # Output-only real-time stream (pads/keys inside plugin GUI are heard live)
    silence = np.zeros((2, blocksize), dtype=np.float32)

    def _out_cb(outdata, frames, _time_info, _status):
        try:
            if getattr(plug, "is_effect", False):
                buf = silence if frames == blocksize else np.zeros((2, frames), dtype=np.float32)
                res = plug.process(buf, sr, reset=False)
            else:
                res = plug([], duration=frames / sr, sample_rate=sr, reset=False)
                if res.ndim == 1:
                    res = np.vstack([res, res])
            n = min(frames, res.shape[1])
            outdata[:n, 0] = res[0, :n]
            if outdata.shape[1] > 1:
                outdata[:n, 1] = res[1, :n] if res.shape[0] > 1 else res[0, :n]
            if n < frames:
                outdata[n:].fill(0)
        except Exception:
            outdata.fill(0)

    try:
        stream = sd.OutputStream(
            device=out_idx,
            samplerate=sr,
            blocksize=blocksize,
            channels=out_ch,
            dtype="float32",
            callback=_out_cb,
        )
        stream.start()
        return stream, {
            "active": True,
            "mode": "output-only",
            "sampleRate": sr,
            "inputDevice": None,
            "outputDevice": out_info.get("name"),
        }
    except Exception as exc:
        return None, {"active": False, "error": str(exc)}


def _handle_open_editor(params):
    plug = _INSTANCES.get(str(params["instanceId"]))
    if plug is None:
        raise KeyError(f"Unknown plugin instance: {params.get('instanceId')}")
    stop_event = threading.Event()
    helper = None
    if sys.platform == "win32":
        title = getattr(plug, "name", None) or "VST3 Plugin"
        helper = threading.Thread(
            target=_ensure_editor_window_visible_win32,
            args=(title, stop_event),
            daemon=True,
        )
        helper.start()
    stream, live_info = _start_live_audio_stream(plug, params)
    try:
        plug.show_editor()
    finally:
        if stream is not None:
            try:
                stream.stop()
                stream.close()
            except Exception:
                pass
        stop_event.set()
        if helper is not None:
            helper.join(timeout=0.2)
    raw = bytes(plug.raw_state or b"")
    return {
        "stateBase64": base64.b64encode(raw).decode("ascii") if raw else None,
        "params": _snapshot_params(plug),
        "liveAudio": live_info,
    }


def _handle_render_instrument(params):
    _require_pedalboard()
    plug = _INSTANCES.get(str(params["instanceId"]))
    if plug is None:
        raise KeyError(f"Unknown plugin instance: {params.get('instanceId')}")
    sample_rate = float(params.get("sampleRate", 44100.0))
    duration_sec = max(0.005, float(params.get("durationSec", 0.05)))
    raw_events = params.get("events") or []
    midi_events = []
    for ev in raw_events:
        msg_bytes = bytes(ev.get("bytes") or [])
        offset = max(0.0, float(ev.get("offsetSec", 0.0)))
        if msg_bytes:
            midi_events.append((msg_bytes, offset))
    audio = plug(midi_events, duration=duration_sec, sample_rate=sample_rate, reset=False)
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        arr = np.vstack([arr, arr])
    elif arr.shape[0] == 1:
        arr = np.vstack([arr[0], arr[0]])
    elif arr.shape[0] > 2:
        arr = arr[:2]
    arr = np.ascontiguousarray(arr, dtype=np.float32)
    return {
        "channels": int(arr.shape[0]),
        "frames": int(arr.shape[1]),
        "audioBase64": base64.b64encode(arr.tobytes()).decode("ascii"),
    }


def _handle_process_effect(params):
    _require_pedalboard()
    plug = _INSTANCES.get(str(params["instanceId"]))
    if plug is None:
        raise KeyError(f"Unknown plugin instance: {params.get('instanceId')}")
    sample_rate = float(params.get("sampleRate", 44100.0))
    channels = int(params.get("channels", 2))
    frames = int(params.get("frames", 0))
    raw_bytes = base64.b64decode(params["audioBase64"])
    arr = np.frombuffer(raw_bytes, dtype=np.float32).reshape((channels, frames)).copy()
    out = plug.process(arr, sample_rate, reset=False)
    out = np.ascontiguousarray(out, dtype=np.float32)
    return {
        "channels": int(out.shape[0]),
        "frames": int(out.shape[1]),
        "audioBase64": base64.b64encode(out.tobytes()).decode("ascii"),
    }


_HANDLERS = {
    "ping": _handle_ping,
    "listAudioDevices": _handle_list_audio_devices,
    "scan": _handle_scan,
    "load": _handle_load,
    "unload": _handle_unload,
    "setParam": _handle_set_param,
    "getState": _handle_get_state,
    "setState": _handle_set_state,
    "openEditor": _handle_open_editor,
    "renderInstrument": _handle_render_instrument,
    "processEffect": _handle_process_effect,
}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            method = req.get("method")
            if method == "shutdown":
                _INSTANCES.clear()
                _send({"id": req_id, "result": {"ok": True}})
                break
            handler = _HANDLERS.get(method)
            if handler is None:
                _send({"id": req_id, "error": f"Unknown method: {method}"})
                continue
            result = handler(req.get("params") or {})
            _send({"id": req_id, "result": result})
        except Exception as exc:
            _send({
                "id": req_id,
                "error": str(exc),
                "trace": traceback.format_exc(),
            })


if __name__ == "__main__":
    main()

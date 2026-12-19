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
        "error": _PEDALBOARD_ERROR,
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


def _handle_open_editor(params):
    plug = _INSTANCES.get(str(params["instanceId"]))
    if plug is None:
        raise KeyError(f"Unknown plugin instance: {params.get('instanceId')}")
    plug.show_editor()
    raw = bytes(plug.raw_state or b"")
    return {
        "stateBase64": base64.b64encode(raw).decode("ascii") if raw else None,
        "params": _snapshot_params(plug),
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

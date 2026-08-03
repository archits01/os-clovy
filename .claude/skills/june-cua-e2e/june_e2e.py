#!/usr/bin/env python3
"""Reusable end-to-end driver for the oc-desktop (June) app via cua-driver.

Discovers June's main window, drives the chat composer (foreground px input,
required because WKWebView drops background synthetic input), and screenshots
just June's window so a coding agent can verify behavior.

Usage:
  june_e2e.py send "<message>" <label> [wait_secs]   # send a turn, save <label>.png
  june_e2e.py shot <label>                            # just screenshot
  june_e2e.py newsession                              # click "New session"
"""
import base64
import json
import os
import subprocess
import sys
import time

CUA = os.path.expanduser("~/.local/bin/cua-driver")
SHOT_DIR = "/tmp/june-e2e"
os.makedirs(SHOT_DIR, exist_ok=True)


def call(tool, args):
    p = subprocess.run([CUA, "call", tool, json.dumps(args)], capture_output=True, text=True)
    try:
        return json.loads(p.stdout)
    except Exception:
        return {"_raw": p.stdout[:400], "_err": p.stderr[:400]}


def _proc_path(pid):
    try:
        return subprocess.run(["ps", "-o", "command=", "-p", str(pid)],
                              capture_output=True, text=True).stdout.strip()
    except Exception:
        return ""


def _is_dev_build(pid):
    """Our dev build runs from src-tauri/target/debug; the installed app runs
    from /Applications/June.app. Only ever drive the dev build."""
    p = _proc_path(pid)
    return "target/debug" in p or "oc-desktop" in p


def find_june():
    """The largest main window of our DEV BUILD June (target/debug), not the
    installed /Applications/June.app that may also be open."""
    d = call("list_windows", {})
    best = None
    for w in d.get("windows", []):
        if w.get("app_name") != "June":
            continue
        pid = w.get("owner_pid") or w.get("pid")
        if not _is_dev_build(pid):
            continue
        b = w.get("bounds", {}) or {}
        area = (b.get("width", 0) or 0) * (b.get("height", 0) or 0)
        if best is None or area > best[2]:
            best = (pid, w.get("window_id"), area)
    return (best[0], best[1]) if best else (None, None)


def snapshot(pid, wid, shot=True):
    return call("get_window_state", {"pid": pid, "window_id": wid,
                                     "include_screenshot": shot, "max_elements": 400})


def save_shot(js, name):
    b = js.get("screenshot_png_b64")
    if not b:
        return None
    path = os.path.join(SHOT_DIR, name if name.endswith(".png") else name + ".png")
    open(path, "wb").write(base64.b64decode(b))
    return path


def px_center(js, el):
    """Map an AX element frame (screen points) -> window-local screenshot pixels
    (the space `click`/`type` x,y expect). elements[0] is the AXWindow."""
    win = js["elements"][0]["frame"]
    scale = js.get("screenshot_width") / win["w"]
    f = el["frame"]
    cx = (f["x"] - win["x"] + f["w"] / 2) * scale
    cy = (f["y"] - win["y"] + f["h"] / 2) * scale
    return int(cx), int(cy)


def find(js, role=None, substr=None):
    for e in js.get("elements", []):
        if role and e.get("role") != role:
            continue
        t = (e.get("label") or "") + " " + (e.get("value") or "")
        if substr and substr.lower() not in t.lower():
            continue
        return e
    return None


def click(pid, wid, x, y):
    call("click", {"pid": pid, "window_id": wid, "x": x, "y": y, "delivery_mode": "foreground"})


def ensure_front(pid):
    """Activate June + dismiss any stray menu so get_window_state returns the
    webview tree, not an open menu / the menu bar."""
    call("press_key", {"pid": pid, "key": "Escape", "delivery_mode": "foreground"})
    call("bring_to_front", {"pid": pid})
    time.sleep(0.6)


def send_turn(pid, wid, text, label, wait=12):
    ensure_front(pid)
    js = snapshot(pid, wid, shot=True)  # need screenshot_width for coord mapping
    comp = find(js, "AXTextArea", "essage") or find(js, "AXTextArea")
    if not comp:
        print("!! composer not found")
        return None
    x, y = px_center(js, comp)
    click(pid, wid, x, y)
    time.sleep(0.8)
    call("type_text", {"pid": pid, "text": text, "delivery_mode": "foreground"})
    time.sleep(0.5)
    call("press_key", {"pid": pid, "key": "Return", "delivery_mode": "foreground"})
    time.sleep(wait)
    js2 = snapshot(pid, wid, shot=True)
    p = save_shot(js2, label)
    print(f"sent: {text[:50]!r} -> {p}")
    return p


def new_session(pid, wid):
    ensure_front(pid)
    js = snapshot(pid, wid, shot=True)  # need screenshot_width for coord mapping
    el = find(js, "AXButton", "New session")
    if not el:
        print("!! New session not found")
        return
    x, y = px_center(js, el)
    click(pid, wid, x, y)
    time.sleep(1.5)
    print("clicked New session")


def main():
    pid, wid = find_june()
    if not pid:
        print("!! June window not found — is the app running?")
        sys.exit(1)
    cmd = sys.argv[1] if len(sys.argv) > 1 else "shot"
    if cmd == "send":
        text = sys.argv[2]
        label = sys.argv[3] if len(sys.argv) > 3 else "turn"
        wait = int(sys.argv[4]) if len(sys.argv) > 4 else 12
        send_turn(pid, wid, text, label, wait)
    elif cmd == "newsession":
        new_session(pid, wid)
    elif cmd == "shot":
        label = sys.argv[2] if len(sys.argv) > 2 else "shot"
        js = snapshot(pid, wid, shot=True)
        print(save_shot(js, label))


if __name__ == "__main__":
    main()

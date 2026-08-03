---
name: june-cua-e2e
description: >
  Drive the oc-desktop (June) macOS app end-to-end from a coding agent using the
  trycua cua-driver — send real chat turns, screenshot June's window, and verify
  agent behavior (streaming, reasoning collapse, no message doubling, persistence)
  without a human touching the mouse. Use whenever you change the Hermes gateway
  adapter, the auth wiring, or any chat-rendering path and need to confirm it live.
---

# June cua-driver E2E testing

This skill lets **you (the agent) drive the running June desktop app yourself** —
type into the composer, send turns, and read back screenshots of June's window —
so you can verify UI/agent behavior without asking the user to click anything.

It exists because June is a Tauri app (WKWebView) and `cua-driver`'s DOM `page`
tool is unreliable on WKWebView. Instead we drive at the **AX + pixel** layer:
read the accessibility tree, map element frames to screenshot pixels, and deliver
**foreground** synthetic input (background input is silently dropped by WKWebView).

## Prerequisites (one-time)

1. **cua-driver installed** at `~/.local/bin/cua-driver` (v0.7.1+). Check:
   `~/.local/bin/cua-driver --version`.
2. **TCC grants** held by the `com.trycua.driver` / `CuaDriver` identity:
   Accessibility **and** Screen Recording. If snapshots come back as the Apple
   menu bar instead of June, the grants are missing or the daemon isn't running.
3. **June is running.** Launch from the symlinked path so the baked build cache
   resolves (see gotcha below):
   ```bash
   cd /private/tmp/os-june && nohup pnpm tauri dev >/tmp/june-dev.log 2>&1 &
   ```
4. **The `/ws/gateway` relay is up** on :3000 (local worktree server), and the app
   is signed in (native Keychain session). If not signed in, the first turn will
   trigger the system-browser sign-in.

## Start the driver daemon

`cua-driver` needs a **background daemon running under its own granted identity**.
If you call it straight from a terminal, it falls back to the terminal's identity
(no TCC grants) and returns the menu bar. Start it detached, once per session:

```bash
open -g -a CuaDriver --args serve
```

`-g` keeps it backgrounded so it doesn't steal focus from June.

## The driver script

`june_e2e.py` (co-located in this folder) is the reusable harness. It:

- **Auto-discovers June** — the largest on-screen window owned by app `"June"`.
- **Maps AX → screenshot pixels** — `px_center()` uses
  `scale = screenshot_width / windowFrame.w` to convert an element's screen-point
  frame into the window-local pixel coords that `click`/`type` expect.
  `elements[0]` is always the `AXWindow`, used as the origin.
- **Sends foreground input** — every `click` / `type_text` / `press_key` passes
  `delivery_mode: "foreground"`. **This is mandatory** — WKWebView drops
  background synthetic events, so a session with `delivery_mode:"background"`
  looks like nothing happened.
- **Dismisses stray menus** — `ensure_front()` presses `Escape` then
  `bring_to_front` before every snapshot, so `get_window_state` returns the
  webview tree, not an open menu or the menu bar.
- **Screenshots just June** into `/tmp/june-e2e/<label>.png` for you to `Read`.

### Usage

```bash
cd .claude/skills/june-cua-e2e   # or wherever the script lives

python3 june_e2e.py newsession                 # click "New session"
python3 june_e2e.py send "<message>" <label> [wait_secs]   # send a turn
python3 june_e2e.py shot <label>               # just screenshot June
```

- `<label>` names the PNG (`/tmp/june-e2e/<label>.png`). Read it to verify.
- `wait_secs` (default 12) is how long to wait for the stream to finish before
  screenshotting. Give longer turns (code blocks, long answers) 16–18s.

### A realistic multi-turn run (the canonical smoke test)

```bash
python3 june_e2e.py newsession
python3 june_e2e.py send "I'm building an internal dashboard for my team and I'm torn between Next.js and SvelteKit. We're 3 devs who all know React well. Which would you pick and why?" t1 16
python3 june_e2e.py send "it's mostly data tables and charts, not much fancy interactivity. does that change your answer?" t2 16
python3 june_e2e.py send "okay let's go with Next.js. what's the fastest way to scaffold it with typescript and tailwind?" t3 18
```

Then `Read` `/tmp/june-e2e/t1.png`, `t2.png`, `t3.png`.

## What to verify in each screenshot

This is the whole point — check the rendering invariants that our adapter bugs
have historically broken:

- **No message doubling** — the user bubble and the assistant reply each appear
  **once**. (Regression source: `getLatestRun` returning null →
  `mergeAgentRuntimeSnapshot` re-appending deltas → `mergeStreamText`
  concatenating persisted+live.)
- **Reasoning collapses** — a **"Thought ⌄"** chip, not an expanded thinking
  block sitting in the transcript. (Regression source: reasoning item not marked
  complete on `message.start`.)
- **History persists** — prior turns stay in the transcript after each new turn /
  reload. (Regression source: `listItems()` returning `[]` wiped the transcript.)
- **HUD not stuck** — no phantom "1 running" after the turn completes.
  (Regression source: sessions never reporting `status:"running"` then
  `"completed"` via `sessionDto`.)
- **Markdown renders** — bullets, inline code, and fenced code blocks display
  correctly (all three appear in the canonical run above).
- **Context is used** — later turns reference earlier ones (real conversation,
  not a stateless echo).

## Gotchas (learned the hard way)

- **Launch June from `/private/tmp/os-june`** (the symlink to this repo). The
  Cargo/Swift build cache has `/private/tmp/os-june` paths baked in; launching
  from the real repo path triggers a full rebuild / module-cache mismatch.
- **CSP uses `127.0.0.1`, not `localhost`.** The gateway URL must be
  `ws://127.0.0.1:3000/ws/gateway` — `connect-src` treats them as different
  origins and silently blocks `localhost`.
- **Snapshots need `include_screenshot: true`** whenever you're about to compute
  coordinates — `px_center` divides by `screenshot_width`, which is `null`
  without the screenshot (TypeError).
- **If a snapshot returns the menu bar**, the daemon isn't running under the
  granted identity → re-run `open -g -a CuaDriver --args serve`, then retry.
- **Give the stream time.** Screenshotting too early catches a mid-stream
  transcript; bump `wait_secs` rather than trusting a fast turn.

## Extending

The script's building blocks (`find_june`, `snapshot`, `find`, `px_center`,
`click`, `ensure_front`) are reusable for any new surface — e.g. clicking the
model picker, opening a panel, or driving onboarding. Add new sub-commands to
`main()` following the `send` / `newsession` pattern; always go through
`ensure_front` + a fresh screenshot snapshot before mapping coordinates.

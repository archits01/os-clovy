/**
 * desktop-connection.ts — pure helpers for the VNC viewer's connection layer.
 *
 * Ported verbatim from oc-workspace (src/lib/desktop-connection.ts). The
 * load-bearing decisions (which URL + subprotocols to use, reconnect backoff)
 * are framework-agnostic, so this file is copied unchanged into June.
 *
 * Two connection modes:
 *   - 'direct' — open the VNC websocket STRAIGHT to the per-VM
 *     `wss://agent-<hex>-vnc.<apex>/websockify` hostname, fronted by the
 *     oc-desktop-gate edge Worker (capability-gated). browser → edge → VM.
 *   - 'bff' — legacy/dev path through oc-workspace's `/ws/desktop` proxy.
 *     Kept as a fallback and for local dev where the edge gate isn't in front.
 */

export interface DesktopTokenLike {
  /** Upstream gate-fronted URL, e.g. wss://agent-ab12-vnc.tryopencomputer.com/websockify */
  wsUrl: string;
  /** Server-minted capability (opaque). */
  capability: string;
  ttlSeconds: number;
}

export type DesktopMode = "direct" | "bff";

// A gate-fronted per-VM hostname: wss://agent-<hex>-vnc.<...>
const GATE_HOST_RE = /^wss:\/\/agent-[0-9a-f]+-vnc\./i;
// A loopback websockify URL (local dev fast path: a Tailscale/SSH port-forward
// to the VM's websockify, served on 127.0.0.1/localhost). Connect straight to
// it — there is no BFF proxy or edge gate in front of a loopback forward.
const LOOPBACK_WS_RE = /^wss?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//i;

/**
 * Decide the connection mode. An explicit override always wins; otherwise
 * default to 'direct' when the server handed us a real gate-fronted wsUrl OR a
 * loopback forward, and 'bff' when it didn't (safer to go through the proxy).
 */
export function resolveDesktopMode(
  desktop: Pick<DesktopTokenLike, "wsUrl">,
  override?: string | null,
): DesktopMode {
  if (override === "direct" || override === "bff") return override;
  const url = desktop.wsUrl ?? "";
  return GATE_HOST_RE.test(url) || LOOPBACK_WS_RE.test(url) ? "direct" : "bff";
}

export interface ResolveConnectionOpts {
  /** host:port used to build the BFF URL (June: the oc-workspace origin host). */
  origin: string;
  /** true when the BFF origin is https (→ wss for the BFF URL). */
  secure: boolean;
  /** Supabase/OC JWT — only needed for the BFF path. */
  jwt: string;
  /** Force a mode. */
  modeOverride?: string | null;
}

export interface DesktopConnection {
  url: string;
  /**
   * WebSocket subprotocols. `binary` is FIRST so any server that selects the
   * first-supported (raw websockify during the pre-gate rollout window) lands
   * on the framing noVNC needs; the gate scans the whole list for `cap.*`.
   */
  wsProtocols: string[];
  mode: DesktopMode;
}

/**
 * Build the WebSocket URL + subprotocols for the chosen mode.
 *
 * direct: connect to the gate-fronted wsUrl; carry the capability as a
 *   `cap.<token>` subprotocol.
 * bff: connect to the oc-workspace proxy; carry jwt + cap as subprotocols, as
 *   the proxy expects (desktop-ws-proxy.ts reads both).
 */
export function resolveDesktopConnection(
  desktop: DesktopTokenLike,
  opts: ResolveConnectionOpts,
): DesktopConnection {
  const mode = resolveDesktopMode(desktop, opts.modeOverride);
  if (mode === "direct") {
    return {
      url: desktop.wsUrl,
      wsProtocols: ["binary", `cap.${desktop.capability}`],
      mode,
    };
  }
  const proto = opts.secure ? "wss" : "ws";
  return {
    url: `${proto}://${opts.origin}/ws/desktop`,
    wsProtocols: [`jwt.${opts.jwt}`, `cap.${desktop.capability}`],
    mode,
  };
}

export interface BackoffOpts {
  baseMs?: number;
  maxMs?: number;
  rng?: () => number;
}

/**
 * Exponential backoff with full jitter for auto-reconnect. attempt 0 →
 * ~[base/2, base], doubling each attempt, capped at maxMs.
 */
export function nextBackoffMs(attempt: number, opts: BackoffOpts = {}): number {
  const base = opts.baseMs ?? 500;
  const max = opts.maxMs ?? 15_000;
  const rng = opts.rng ?? Math.random;
  const ceiling = Math.min(max, base * 2 ** Math.max(0, attempt));
  return Math.round(ceiling * (0.5 + 0.5 * rng()));
}

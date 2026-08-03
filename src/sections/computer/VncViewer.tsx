// VncViewer — wraps @novnc/novnc's RFB client. Ported from oc-workspace
// (src/sections/computer/VncViewer.tsx) with June-specific couplings adapted:
//   • auth token: June's native OC session (`oc_access_token`) instead of
//     getSupabaseClient()
//   • instance fetches: absolute to the oc-workspace origin (derived from the
//     gateway URL) instead of same-origin relative paths
//   • mode override: Vite env instead of NEXT_PUBLIC_*
// The connection/reconnect engine is otherwise unchanged.

import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  resolveDesktopConnection,
  nextBackoffMs,
  type DesktopTokenLike,
} from "./desktop-connection";

export type VncStatus =
  | "idle"
  | "fetching-token"
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

export interface VncViewerProps {
  /** Bumps the connection epoch — useful for parent-driven reconnects. */
  reconnectKey?: number;
  onStatusChange?: (status: VncStatus, detail?: string) => void;
  className?: string;
}

const MAX_RECONNECT_ATTEMPTS = 8;

/** HTTP origin of the oc-workspace BFF (where /api/oc/instance* live), derived
 * from the gateway WS URL so it tracks the same host. */
function ocHttpOrigin(): string {
  const gw =
    (import.meta.env.VITE_OC_GATEWAY_URL as string | undefined)?.trim() ||
    "ws://127.0.0.1:3000/ws/gateway";
  try {
    const u = new URL(gw);
    const proto = u.protocol === "wss:" ? "https:" : "http:";
    return `${proto}//${u.host}`;
  } catch {
    return "http://127.0.0.1:3000";
  }
}

export function VncViewer({ reconnectKey = 0, onStatusChange, className }: VncViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<unknown | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generationRef = useRef(0);
  const attemptRef = useRef(0);
  const intentionalCloseRef = useRef(false);
  const [status, setStatus] = useState<VncStatus>("idle");
  const [error, setError] = useState<string | null>(null);

  const tellParent = useCallback(
    (s: VncStatus, detail?: string) => {
      setStatus(s);
      if (detail) setError(detail);
      else if (s !== "error" && s !== "disconnected") setError(null);
      onStatusChange?.(s, detail);
    },
    [onStatusChange],
  );

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const teardownRfb = useCallback(() => {
    const rfb = rfbRef.current as { disconnect?: () => void } | null;
    if (rfb && typeof rfb.disconnect === "function") {
      try {
        rfb.disconnect();
      } catch {
        // already disconnected — swallow
      }
    }
    rfbRef.current = null;
  }, []);

  useEffect(() => {
    let cancelled = false;

    const openConnection = async () => {
      const myGeneration = ++generationRef.current;
      intentionalCloseRef.current = false;
      const isStale = () => cancelled || myGeneration !== generationRef.current;

      try {
        tellParent("fetching-token");

        // June: mint the VM desktop token in Rust (oc_desktop_token) — the
        // warm-up + /instance/desktop fetches run natively, bypassing the
        // webview's cross-origin CORS (a browser fetch to the :3000 BFF is
        // blocked). Rust also handles auth (the Keychain OC session). Terminal
        // cases (not signed in / instance not running) surface as a rejection.
        let desktop: DesktopTokenLike;
        try {
          desktop = await invoke<DesktopTokenLike>("oc_desktop_token");
        } catch (e) {
          const msg =
            typeof e === "string" ? e : ((e as { message?: string })?.message ?? String(e));
          intentionalCloseRef.current = true;
          tellParent("error", msg || "Desktop unavailable");
          return;
        }
        if (isStale() || !containerRef.current) return;

        tellParent("connecting");
        // Dynamic import keeps noVNC off the cold path.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const mod = (await import("@novnc/novnc")) as any;
        if (isStale() || !containerRef.current) return;

        // Direct mode (the returned wsUrl is a real gate-fronted -vnc host) uses
        // only wsUrl + capability; the origin/jwt fields matter only for the BFF
        // fallback, so we derive them from the workspace origin with an empty jwt.
        const httpOrigin = ocHttpOrigin();
        const conn = resolveDesktopConnection(desktop, {
          origin: new URL(httpOrigin).host,
          secure: new URL(httpOrigin).protocol === "https:",
          jwt: "",
          modeOverride: import.meta.env.VITE_OC_DESKTOP_MODE as string | undefined,
        });

        const connectStartedAt =
          typeof performance !== "undefined" ? performance.now() : 0;

        const RFB = mod.default;
        // credentials.password covers a password-auth'd VNC server ('password');
        // harmless when SecurityType None (never read). Without a handler noVNC
        // fires `credentialsrequired` and closes — so always provide it.
        const rfb = new RFB(containerRef.current, conn.url, {
          wsProtocols: conn.wsProtocols,
          credentials: { password: "password" },
        });
        rfbRef.current = rfb;

        const target = rfb as unknown as EventTarget;
        target.addEventListener("connect", () => {
          if (isStale()) return;
          attemptRef.current = 0; // healthy connection resets backoff
          emitConnectMetric(rfb, conn.mode, connectStartedAt);
          tellParent("connected");
        });
        target.addEventListener("disconnect", () => {
          if (isStale()) return;
          rfbRef.current = null;
          if (intentionalCloseRef.current) return;
          scheduleReconnect();
        });
        target.addEventListener("securityfailure", (e: Event) => {
          if (isStale()) return;
          const detail = (e as CustomEvent).detail as { reason?: string } | undefined;
          intentionalCloseRef.current = true;
          tellParent("error", detail?.reason ?? "Security failure");
        });

        applyViewerSettings(rfb);
      } catch (err) {
        if (isStale()) return;
        rfbRef.current = null;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg !== "Failed to fetch") {
          console.error("[oc-desktop] connection failed:", msg, err);
        }
        scheduleReconnect(msg);
      }
    };

    const scheduleReconnect = (detail?: string) => {
      if (cancelled) return;
      clearReconnectTimer();
      const attempt = attemptRef.current;
      if (attempt >= MAX_RECONNECT_ATTEMPTS) {
        tellParent(detail ? "error" : "disconnected", detail);
        return;
      }
      attemptRef.current = attempt + 1;
      const delay = nextBackoffMs(attempt);
      tellParent("connecting", detail);
      reconnectTimerRef.current = setTimeout(() => {
        if (cancelled) return;
        void openConnection();
      }, delay);
    };

    void openConnection();

    return () => {
      cancelled = true;
      intentionalCloseRef.current = true;
      generationRef.current++;
      clearReconnectTimer();
      teardownRfb();
    };
  }, [reconnectKey, tellParent, clearReconnectTimer, teardownRfb]);

  // Ctrl-Alt-Del via a custom event the toolbar dispatches on the container.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onCad = () => {
      const rfb = rfbRef.current as { sendCtrlAltDel?: () => void } | null;
      try {
        rfb?.sendCtrlAltDel?.();
      } catch {
        // ignore
      }
    };
    el.addEventListener("oc-cad", onCad);
    return () => el.removeEventListener("oc-cad", onCad);
  }, []);

  return (
    <div
      ref={containerRef}
      className={className}
      data-vnc-status={status}
      data-vnc-error={error ?? ""}
      style={{ position: "relative", width: "100%", height: "100%" }}
    />
  );
}

/** Apply the embedded-canvas viewer settings identically on every connect. */
function applyViewerSettings(rfb: unknown) {
  const w = rfb as {
    scaleViewport: boolean;
    resizeSession: boolean;
    background: string;
    showDotCursor: boolean;
  };
  try {
    // Scale to fit (CSS) but DO NOT request a remote resize: the VM's TigerVNC
    // is a fixed 1920x1080 with no RandR, so resizeSession=true negotiates a
    // resize it can't honor and paints a torn band. Scale-only avoids it.
    w.scaleViewport = true;
    w.resizeSession = false;
    w.background = "#1a1a2e";
    w.showDotCursor = true;
  } catch {
    // older RFB builds may freeze these — ignore
  }
}

/** One-line structured connect metric. Greppable as `[oc-desktop-metric]`. */
function emitConnectMetric(rfb: unknown, mode: string, startedAt: number) {
  try {
    const ms =
      typeof performance !== "undefined" ? Math.round(performance.now() - startedAt) : 0;
    const r = rfb as { _fbWidth?: number; _fbHeight?: number };
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio : 1;
    // eslint-disable-next-line no-console
    console.info("[oc-desktop-metric] connect", {
      ms,
      fbWidth: r._fbWidth ?? null,
      fbHeight: r._fbHeight ?? null,
      mode,
      dpr,
    });
  } catch {
    // metrics must never break the connection
  }
}

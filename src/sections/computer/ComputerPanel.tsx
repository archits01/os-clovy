import { IconComputerUse } from "central-icons/IconComputerUse";
import { IconCrossMedium } from "central-icons/IconCrossMedium";
import { IconRotate } from "central-icons/IconRotate";
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import { VncViewer, type VncStatus } from "./VncViewer";

// Reuse the Files/artifact panel's dock so Computer shares the exact right-dock
// slot, width var (--agent-files-w on .app-shell), resize handle, entrance
// animation, and main-card/composer insets. Computer and Files are mutually
// exclusive (AgentWorkspace enforces this), so sharing the slot is clean.
const AGENT_FILES_WIDTH_KEY = "june:agent:files-panel-width";
const FILES_PANEL_MIN_W = 300;
const FILES_PANEL_MAX_W = 600;

function clampFilesPanelWidth(width: number) {
  const viewportCap =
    typeof window === "undefined" ? FILES_PANEL_MAX_W : Math.round(window.innerWidth * 0.48);
  const max = Math.max(FILES_PANEL_MIN_W, Math.min(FILES_PANEL_MAX_W, viewportCap));
  return Math.min(Math.max(Math.round(width), FILES_PANEL_MIN_W), max);
}

interface ComputerPanelProps {
  onClose: () => void;
}

export function ComputerPanel({ onClose }: ComputerPanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const [entered, setEntered] = useState(false);
  const [status, setStatus] = useState<VncStatus>("idle");
  const [statusDetail, setStatusDetail] = useState<string | undefined>(undefined);
  const [reconnectKey, setReconnectKey] = useState(0);

  const reconnect = useCallback(() => setReconnectKey((k) => k + 1), []);

  // Restore the remembered dock width (shared with Files) once per mount.
  useEffect(() => {
    const shell = panelRef.current?.closest(".app-shell");
    if (!(shell instanceof HTMLElement)) return;
    const stored = Number.parseInt(window.localStorage.getItem(AGENT_FILES_WIDTH_KEY) ?? "", 10);
    if (Number.isFinite(stored)) {
      shell.style.setProperty("--agent-files-w", `${clampFilesPanelWidth(stored)}px`);
    }
  }, []);

  // Drag-resize from the panel's left edge — identical to the Files panel.
  const startResize = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const shell = event.currentTarget.closest(".app-shell");
    const startWidth = panelRef.current?.offsetWidth;
    if (!(shell instanceof HTMLElement) || !startWidth) return;
    shell.setAttribute("data-files-resizing", "true");
    const startX = event.clientX;
    const onMove = (move: PointerEvent) => {
      const next = clampFilesPanelWidth(startWidth + (startX - move.clientX));
      shell.style.setProperty("--agent-files-w", `${next}px`);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      shell.removeAttribute("data-files-resizing");
      const finalWidth = panelRef.current?.offsetWidth;
      if (finalWidth) window.localStorage.setItem(AGENT_FILES_WIDTH_KEY, `${finalWidth}`);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  }, []);

  const onStatusChange = useCallback((s: VncStatus, detail?: string) => {
    setStatus(s);
    setStatusDetail(detail);
  }, []);

  return (
    <>
      <div
        className="agent-files-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize computer panel"
        onPointerDown={startResize}
      />
      <aside
        ref={panelRef}
        className="agent-artifact-panel"
        aria-label="Computer"
        data-entered={entered ? "true" : undefined}
        onAnimationEnd={(event) => {
          if (event.animationName === "agent-artifact-panel-in") setEntered(true);
        }}
      >
        <header className="agent-artifact-panel-bar">
          <div className="agent-computer-title">
            <IconComputerUse size={14} />
            <span>Computer</span>
            <ComputerStatusDot status={status} detail={statusDetail} />
          </div>
          <div className="agent-computer-actions">
            <button
              type="button"
              className="icon-button"
              title="Reconnect"
              aria-label="Reconnect"
              onClick={reconnect}
            >
              <IconRotate size={14} />
            </button>
            <button
              type="button"
              className="icon-button"
              title="Close"
              aria-label="Close computer panel"
              onClick={onClose}
            >
              <IconCrossMedium size={15} />
            </button>
          </div>
        </header>

        <div className="agent-computer-body">
          <VncViewer
            reconnectKey={reconnectKey}
            onStatusChange={onStatusChange}
            className="agent-computer-vnc"
          />
          {(status === "fetching-token" || status === "connecting") && (
            <ComputerOverlay
              label={status === "fetching-token" ? "Authorizing…" : "Connecting…"}
              spinner
            />
          )}
          {status === "error" && (
            <ComputerOverlay
              label={statusDetail ?? "Connection failed"}
              action={{ label: "Try again", onClick: reconnect }}
            />
          )}
          {status === "disconnected" && (
            <ComputerOverlay label="Disconnected" action={{ label: "Reconnect", onClick: reconnect }} />
          )}
        </div>
      </aside>
    </>
  );
}

function ComputerStatusDot({ status, detail }: { status: VncStatus; detail?: string }) {
  const label =
    status === "connected"
      ? "Connected"
      : status === "connecting"
        ? "Connecting…"
        : status === "fetching-token"
          ? "Authorizing…"
          : status === "disconnected"
            ? "Disconnected"
            : status === "error"
              ? (detail ?? "Error")
              : "Idle";
  return (
    <span className="agent-computer-status" data-status={status} title={label}>
      <span className="agent-computer-status-dot" aria-hidden />
      <span className="agent-computer-status-label">{label}</span>
    </span>
  );
}

function ComputerOverlay({
  label,
  spinner = false,
  action,
}: {
  label: string;
  spinner?: boolean;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className="agent-computer-overlay">
      {spinner ? <span className="agent-computer-spinner" aria-hidden /> : null}
      <span className="agent-computer-overlay-label">{label}</span>
      {action ? (
        <button type="button" className="agent-computer-overlay-action" onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

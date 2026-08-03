import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import { agentRuntimeBindings } from "../lib/tauri";
import { getCurrentDataPartitionName } from "../lib/data-partition";
import type { AgentSafetyMode } from "../lib/agent-runtime-contract";

// Must match `ROUTINE_DISPATCH_EVENT` in src-tauri/src/routines.rs and
// `AGENT_RUNTIME_EVENT` in the gateway bindings.
const ROUTINE_DISPATCH_EVENT = "june://routine-dispatch";
const AGENT_RUNTIME_EVENT = "june://agent-runtime-event";

type RoutineDispatch = {
  routineRunId: string;
  routineId: string;
  claimToken: string;
  name: string;
  prompt: string;
  model: string;
  safetyMode: string;
  enabledToolsets: string[];
};

type RoutineTracking = { routineRunId: string; claimToken: string };

async function reportRun(
  tracking: RoutineTracking,
  status: "completed" | "failed" | "cancelled",
  sessionId: string | undefined,
  error?: { code?: string; message?: string },
): Promise<void> {
  try {
    await invoke("routine_report_run", {
      request: {
        routineRunId: tracking.routineRunId,
        claimToken: tracking.claimToken,
        status,
        sessionId,
        errorCode: error?.code,
        errorMessage: error?.message,
      },
    });
  } catch {
    // Best-effort: a lost report leaves the claim for restart reconciliation to
    // clean up, rather than crashing the bridge.
  }
}

/** Bridges the Rust routine scheduler to the Hermes VM agent. The scheduler (a
 * local tokio loop) emits `june://routine-dispatch` when a routine is due; the
 * browser owns the Hermes gateway client, so here we run the routine as a Hermes
 * session on the user's VM — the SAME agent as interactive chat, instead of the
 * local `june-agent-runtime` sidecar — and report the terminal status back so
 * Rust finalizes the claim and advances the schedule. Mounted once at app root;
 * no UI. */
export function useRoutineDispatch(): void {
  useEffect(() => {
    // Hermes sessionId -> routine bookkeeping, so a terminal AGENT_RUNTIME_EVENT
    // for that session finalizes the right routine run.
    const active = new Map<string, RoutineTracking>();
    let disposed = false;

    const runDispatch = async (dispatch: RoutineDispatch) => {
      const safetyMode = (
        dispatch.safetyMode === "unrestricted" ? "unrestricted" : "sandboxed"
      ) as AgentSafetyMode;
      let sessionId: string | undefined;
      try {
        const session = await agentRuntimeBindings.createSession({
          title: dispatch.name,
          model: dispatch.model,
          safetyMode,
          source: "routine",
          profile: getCurrentDataPartitionName(),
        });
        sessionId = session.id;
        active.set(session.id, {
          routineRunId: dispatch.routineRunId,
          claimToken: dispatch.claimToken,
        });
        await agentRuntimeBindings.startRun({
          sessionId: session.id,
          prompt: dispatch.prompt,
          model: dispatch.model,
          reasoningEffort: "medium",
          safetyMode,
          workspacePath: "",
          enabledSkillIds: [],
          attachments: [],
        });
      } catch (error) {
        if (sessionId) active.delete(sessionId);
        await reportRun(
          { routineRunId: dispatch.routineRunId, claimToken: dispatch.claimToken },
          "failed",
          sessionId,
          {
            code: "routine_dispatch_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        );
      }
    };

    const dispatchUnlisten = listen<RoutineDispatch>(ROUTINE_DISPATCH_EVENT, (event) => {
      if (disposed) return;
      void runDispatch(event.payload);
    });

    const eventUnlisten = listen<{
      sessionId?: string;
      method?: string;
      data?: { message?: string };
    }>(AGENT_RUNTIME_EVENT, (event) => {
      const frame = event.payload;
      const sessionId = frame?.sessionId;
      const method = frame?.method;
      if (!sessionId || !method) return;
      const tracking = active.get(sessionId);
      if (!tracking) return;
      if (method === "run.completed") {
        active.delete(sessionId);
        void reportRun(tracking, "completed", sessionId);
      } else if (method === "run.cancelled") {
        active.delete(sessionId);
        void reportRun(tracking, "cancelled", sessionId);
      } else if (method === "run.failed") {
        active.delete(sessionId);
        void reportRun(tracking, "failed", sessionId, {
          code: "routine_run_failed",
          message: frame?.data?.message,
        });
      }
    });

    return () => {
      disposed = true;
      void dispatchUnlisten.then((un) => un());
      void eventUnlisten.then((un) => un());
    };
  }, []);
}

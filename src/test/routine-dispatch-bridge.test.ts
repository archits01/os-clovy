import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";

// End-to-end (headless) proof that routine RUNS execute on the Hermes VM agent
// instead of the local sidecar: the Rust scheduler emits `june://routine-dispatch`,
// this bridge creates a Hermes session + submits the routine prompt, and on the
// terminal AGENT_RUNTIME_EVENT it finalizes the claim via `routine_report_run`.

type TauriListener = (event: { payload: unknown }) => unknown;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  listeners: new Map<string, TauriListener>(),
  listen: vi.fn((event: string, listener: TauriListener) => {
    mocks.listeners.set(event, listener);
    return Promise.resolve(vi.fn());
  }),
  createSession: vi.fn(),
  startRun: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("../lib/data-partition", () => ({
  getCurrentDataPartitionName: () => "default",
}));
vi.mock("../lib/tauri", () => ({
  agentRuntimeBindings: { createSession: mocks.createSession, startRun: mocks.startRun },
}));

import { useRoutineDispatch } from "../app/use-routine-dispatch";

const ROUTINE_DISPATCH_EVENT = "june://routine-dispatch";
const AGENT_RUNTIME_EVENT = "june://agent-runtime-event";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const dispatch = {
  routineRunId: "rr-1",
  routineId: "routine-1",
  claimToken: "tok-1",
  name: "Morning brief",
  prompt: "Summarize my day.",
  model: "auto",
  safetyMode: "sandboxed",
  enabledToolsets: [],
};

describe("routine dispatch bridge — routines run on Hermes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listeners.clear();
    mocks.listen.mockImplementation((event: string, listener: TauriListener) => {
      mocks.listeners.set(event, listener);
      return Promise.resolve(vi.fn());
    });
    mocks.createSession.mockResolvedValue({ id: "hermes-1", title: "Morning brief" });
    mocks.startRun.mockResolvedValue({ id: "run-1" });
    mocks.invoke.mockResolvedValue(undefined);
  });

  it("subscribes to the dispatch + runtime event streams", () => {
    renderHook(() => useRoutineDispatch());
    expect(mocks.listeners.has(ROUTINE_DISPATCH_EVENT)).toBe(true);
    expect(mocks.listeners.has(AGENT_RUNTIME_EVENT)).toBe(true);
  });

  it("runs a due routine as a Hermes session, then finalizes on completion", async () => {
    renderHook(() => useRoutineDispatch());

    // The Rust scheduler fires a due routine.
    mocks.listeners.get(ROUTINE_DISPATCH_EVENT)!({ payload: dispatch });
    await flush();

    // It created a Hermes session (tagged as a routine) and submitted the prompt —
    // this is the whole point: execution on the VM agent, not the local sidecar.
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "routine",
        title: "Morning brief",
        model: "auto",
        safetyMode: "sandboxed",
      }),
    );
    expect(mocks.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "hermes-1",
        prompt: "Summarize my day.",
        safetyMode: "sandboxed",
      }),
    );
    // Still running — nothing reported back yet.
    expect(mocks.invoke).not.toHaveBeenCalled();

    // The Hermes run reaches a terminal state → the bridge finalizes the claim.
    mocks.listeners.get(AGENT_RUNTIME_EVENT)!({
      payload: { sessionId: "hermes-1", method: "run.completed" },
    });
    await flush();

    expect(mocks.invoke).toHaveBeenCalledWith("routine_report_run", {
      request: expect.objectContaining({
        routineRunId: "rr-1",
        claimToken: "tok-1",
        status: "completed",
        sessionId: "hermes-1",
      }),
    });
  });

  it("ignores runtime events for sessions it is not tracking", async () => {
    renderHook(() => useRoutineDispatch());
    mocks.listeners.get(AGENT_RUNTIME_EVENT)!({
      payload: { sessionId: "some-other-chat", method: "run.completed" },
    });
    await flush();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("reports failure when the Hermes run fails", async () => {
    renderHook(() => useRoutineDispatch());
    mocks.listeners.get(ROUTINE_DISPATCH_EVENT)!({ payload: dispatch });
    await flush();
    mocks.listeners.get(AGENT_RUNTIME_EVENT)!({
      payload: { sessionId: "hermes-1", method: "run.failed", data: { message: "boom" } },
    });
    await flush();
    expect(mocks.invoke).toHaveBeenCalledWith("routine_report_run", {
      request: expect.objectContaining({ status: "failed", routineRunId: "rr-1" }),
    });
  });

  it("reports failure (never silently drops the claim) if the session can't be created", async () => {
    mocks.createSession.mockRejectedValue(new Error("gateway down"));
    renderHook(() => useRoutineDispatch());
    mocks.listeners.get(ROUTINE_DISPATCH_EVENT)!({ payload: dispatch });
    await flush();
    expect(mocks.startRun).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith("routine_report_run", {
      request: expect.objectContaining({ status: "failed", routineRunId: "rr-1", claimToken: "tok-1" }),
    });
  });
});

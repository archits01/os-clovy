// Hermes-backed AgentRuntimeBindings — the ONE adapter (Step 3 core).
//
// Implements June's AgentRuntimeBindings (agent-runtime-contract.ts) on top of the
// ported JsonRpcGatewayClient, and translates Hermes GatewayEvents into June's
// AGENT_RUNTIME_EVENT frames — which AgentWorkspace already listens for. So June's
// entire chat UI drives a real Hermes agent (on the VM) with zero UI edits.
//
// Connection follows oc-workspace's way exactly: open `<gatewayUrl>` with the
// Supabase JWT as the `jwt.<token>` subprotocol; the relay resolves the user's VM
// and keeps the dashboard token server-side. NOTHING VM-specific is hardcoded here.

import { emit } from "@tauri-apps/api/event";
import {
  AGENT_RUNTIME_PROTOCOL_VERSION,
  type AgentItemDto,
  type AgentMessageItemDto,
  type AgentRunDto,
  type AgentRuntimeBindings,
  type AgentSessionDto,
  type StartAgentRunRequest,
} from "../agent-runtime-contract";
import type { GatewayEvent } from "./events";
import { JsonRpcGatewayClient } from "./json-rpc-client";

// Must match AgentWorkspace.tsx's AGENT_RUNTIME_EVENT constant.
const AGENT_RUNTIME_EVENT = "june://agent-runtime-event";

// The oc-workspace origin's gateway relay. Dev default = the local relay; override
// via VITE_OC_GATEWAY_URL. This is the product endpoint, not a per-VM hardcode.
const GATEWAY_URL =
  (import.meta.env.VITE_OC_GATEWAY_URL as string | undefined)?.trim() ||
  // NOTE: 127.0.0.1, not localhost — June's CSP connect-src allows ws://127.0.0.1:*
  // (localhost is a distinct host to CSP and would be blocked).
  "ws://127.0.0.1:3000/ws/gateway";

// --- token provider (wired by the auth layer) ---------------------------------
let tokenProvider: () => Promise<string> = async () => "";
export function setGatewayTokenProvider(fn: () => Promise<string>): void {
  tokenProvider = fn;
}

// --- helpers ------------------------------------------------------------------
function nowIso(): string {
  return new Date().toISOString();
}
function rid(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

// --- per-session translation state --------------------------------------------
interface SessionState {
  runId: string;
  seq: number;
  assistantItemId: string | null;
  reasoningItemId: string | null;
  assistantText: string;
  reasoningText: string;
}
const sessions = new Map<string, SessionState>();
const runToSession = new Map<string, string>();
const sessionCache = new Map<string, AgentSessionDto>();

// Transcript cache: June reloads items via listItems() after a turn; returning
// [] would wipe the just-streamed message. So we mirror the turn's messages here.
const items = new Map<string, AgentItemDto[]>();
function addUserItem(sessionId: string, text: string): void {
  const list = items.get(sessionId) ?? [];
  list.push({
    id: rid("item"),
    sessionId,
    sequence: list.length,
    createdAt: nowIso(),
    kind: "message",
    role: "user",
    text,
    status: "complete",
  } as AgentMessageItemDto);
  items.set(sessionId, list);
}
function upsertAssistantItem(
  sessionId: string,
  itemId: string,
  text: string,
  status: "streaming" | "complete",
): void {
  const list = items.get(sessionId) ?? [];
  const existing = list.find((i) => i.id === itemId);
  if (existing && existing.kind === "message") {
    existing.text = text;
    existing.status = status;
  } else {
    list.push({
      id: itemId,
      sessionId,
      sequence: list.length,
      createdAt: nowIso(),
      kind: "message",
      role: "assistant",
      text,
      status,
    } as AgentMessageItemDto);
  }
  items.set(sessionId, list);
}
function upsertReasoningItem(
  sessionId: string,
  itemId: string,
  text: string,
  status: "streaming" | "complete",
): void {
  const list = items.get(sessionId) ?? [];
  const existing = list.find((i) => i.id === itemId);
  if (existing && existing.kind === "reasoning") {
    existing.text = text;
    existing.status = status;
  } else {
    list.push({
      id: itemId,
      sessionId,
      sequence: list.length,
      createdAt: nowIso(),
      kind: "reasoning",
      text,
      status,
    } as AgentItemDto);
  }
  items.set(sessionId, list);
}
function markItemsComplete(sessionId: string): void {
  const list = items.get(sessionId);
  if (!list) return;
  for (const item of list) {
    if ((item.kind === "message" || item.kind === "reasoning") && item.status === "streaming") {
      item.status = "complete";
    }
  }
}

// Latest run per session, so June's hydrate() preserves live streaming state
// instead of resetting it (the cause of doubled text).
const latestRun = new Map<string, AgentRunDto>();
function finishRun(sessionId: string, status: "completed" | "failed"): void {
  markItemsComplete(sessionId);
  const lr = latestRun.get(sessionId);
  if (lr) latestRun.set(sessionId, { ...lr, status, completedAt: nowIso() });
  sessionDto(sessionId, { status });
}

/** Emit one AGENT_RUNTIME_EVENT frame for the session's active run. */
function push(sessionId: string, method: string, data: unknown): void {
  const st = sessions.get(sessionId);
  if (!st) return;
  void emit(AGENT_RUNTIME_EVENT, {
    protocolVersion: AGENT_RUNTIME_PROTOCOL_VERSION,
    sessionId,
    runId: st.runId,
    sequence: st.seq++,
    eventId: rid("ev"),
    method,
    data,
  });
}

function cleanup(sessionId: string): void {
  const st = sessions.get(sessionId);
  if (st) runToSession.delete(st.runId);
  sessions.delete(sessionId);
}

// --- Hermes GatewayEvent → June AGENT_RUNTIME_EVENT translation ----------------
function translate(ev: GatewayEvent): void {
  const sid = ev.session_id ?? "";
  const st = sessions.get(sid);
  if (!st) return; // no active run for this session
  const p = (ev.payload ?? {}) as Record<string, unknown>;
  const textOf = () =>
    String(p.text ?? p.delta ?? p.content ?? p.token ?? "");

  switch (ev.type) {
    case "message.start":
      st.assistantItemId = rid("item");
      st.assistantText = "";
      // Answer is starting → thinking is done; collapse the reasoning block.
      if (st.reasoningItemId) upsertReasoningItem(sid, st.reasoningItemId, st.reasoningText, "complete");
      break;

    case "message.delta": {
      if (!st.assistantItemId) st.assistantItemId = rid("item");
      const delta = textOf();
      st.assistantText += delta;
      push(sid, "message.delta", {
        itemId: st.assistantItemId,
        role: "assistant",
        delta,
        createdAt: nowIso(),
      });
      upsertAssistantItem(sid, st.assistantItemId, st.assistantText, "streaming");
      break;
    }

    case "thinking.delta":
    case "reasoning.delta": {
      if (!st.reasoningItemId) st.reasoningItemId = rid("item");
      const rdelta = textOf();
      st.reasoningText += rdelta;
      push(sid, "reasoning.delta", {
        itemId: st.reasoningItemId,
        delta: rdelta,
        createdAt: nowIso(),
      });
      upsertReasoningItem(sid, st.reasoningItemId, st.reasoningText, "streaming");
      break;
    }

    case "tool.start":
      push(sid, "tool.started", {
        itemId: rid("item"),
        callId: String(p.call_id ?? p.id ?? rid("call")),
        name: String(p.name ?? "tool"),
        arguments: p.arguments ?? p.args ?? {},
        createdAt: nowIso(),
      });
      break;

    case "tool.complete":
      push(sid, "tool.completed", {
        itemId: rid("item"),
        callId: String(p.call_id ?? p.id ?? ""),
        name: String(p.name ?? "tool"),
        output: p.output ?? p.result ?? null,
        createdAt: nowIso(),
      });
      break;

    case "message.complete": {
      const itemId = st.assistantItemId ?? rid("item");
      const text = String(p.text ?? p.content ?? st.assistantText);
      upsertAssistantItem(sid, itemId, text, "complete");
      push(sid, "message.completed", { itemId, role: "assistant", text, createdAt: nowIso() });
      push(sid, "run.completed", { completedAt: nowIso() });
      finishRun(sid, "completed");
      cleanup(sid);
      break;
    }

    case "background.complete":
      push(sid, "run.completed", { completedAt: nowIso() });
      finishRun(sid, "completed");
      cleanup(sid);
      break;

    case "error":
      push(sid, "run.failed", {
        completedAt: nowIso(),
        message: String(p.message ?? p.error ?? "Agent error"),
        retryable: true,
      });
      finishRun(sid, "failed");
      cleanup(sid);
      break;

    // gateway.ready, session.info, status.update, reasoning.available, tool.progress,
    // approval/clarify/sudo/secret.request, subagent.*, artifact.* → handled in later steps.
    default:
      break;
  }
}

// --- diagnostics --------------------------------------------------------------
function logErr(where: string, err: unknown): void {
  const msg = `${where}: ${err instanceof Error ? err.message : String(err)}`;
  // eslint-disable-next-line no-console
  console.error("[oc-adapter]", msg);
}

// --- single shared gateway client ---------------------------------------------
let clientPromise: Promise<JsonRpcGatewayClient> | null = null;
async function getClient(): Promise<JsonRpcGatewayClient> {
  if (!clientPromise) {
    clientPromise = (async () => {
      let token = "";
      try {
        token = await tokenProvider();
      } catch (e) {
        logErr("token", e);
        throw e;
      }
      const client = new JsonRpcGatewayClient({
        requestIdPrefix: "oc",
        socketFactory: (url) => new WebSocket(url, token ? [`jwt.${token}`] : []),
      });
      client.onEvent(translate);
      try {
        await client.connect(GATEWAY_URL);
      } catch (e) {
        logErr("connect", e);
        throw e;
      }
      return client;
    })().catch((e) => {
      // Don't poison the singleton — let the next attempt reconnect.
      clientPromise = null;
      throw e;
    });
  }
  return clientPromise;
}

// --- Home quick-chat over Hermes ----------------------------------------------
// June's Home thread is a separate lightweight conversation path (originally
// juneHomeChat → the native `june_home_chat` command → June's cloud model). We
// repoint the *conversational reply* to the same Hermes agent via a dedicated,
// persistent per-profile "home" session. The start_task auto-handoff (a
// June-cloud-model-specific trick) is intentionally deferred — the focused
// sessions it would spawn already run on Hermes via the agent-runtime bindings.

interface HermesHomeChatMessage {
  role: "user" | "assistant";
  content: string;
}
export interface HermesHomeChatOptions {
  profile?: string;
  historyContext?: string;
  onDelta?: (content: string) => void;
}

const HOME_SESSION_STORAGE_PREFIX = "oc:home:hermes-session:";
// Stream can outlive the submit ack; bound the wait so a dropped completion
// event surfaces as an error instead of a composer stuck "thinking" forever.
const HOME_CHAT_STREAM_TIMEOUT_MS = 180_000;
const homeSessionPromises = new Map<string, Promise<string>>();

function homeSessionStorageKey(profile: string): string {
  return `${HOME_SESSION_STORAGE_PREFIX}${profile}`;
}

/** Drop the cached/persisted home session id so the next ensureHomeSession recreates it. */
function invalidateHomeSession(profile: string): void {
  homeSessionPromises.delete(profile);
  try {
    window.localStorage.removeItem(homeSessionStorageKey(profile));
  } catch {
    /* ignore */
  }
}

/** A gateway error meaning the referenced session no longer exists on the VM. */
function isMissingSession(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("session not found") ||
    msg.includes("unknown session") ||
    msg.includes("no such session") ||
    msg.includes("session does not exist")
  );
}

/** One persistent Hermes session per profile, backing that profile's Home thread. */
async function ensureHomeSession(client: JsonRpcGatewayClient, profile: string): Promise<string> {
  const cached = homeSessionPromises.get(profile);
  if (cached) return cached;
  const create = (async () => {
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(homeSessionStorageKey(profile));
    } catch {
      stored = null;
    }
    if (stored) return stored;
    const res = await client.request<{ session_id?: string; id?: string }>("session.create", {
      cols: 96,
      source: "web",
      ...(profile !== "default" ? { profile } : {}),
    });
    const sid = res.session_id ?? res.id ?? rid("home");
    try {
      window.localStorage.setItem(homeSessionStorageKey(profile), sid);
    } catch {
      // Non-fatal: the mapping just won't persist across restarts.
    }
    return sid;
  })().catch((e) => {
    homeSessionPromises.delete(profile); // let the next attempt recreate
    throw e;
  });
  homeSessionPromises.set(profile, create);
  return create;
}

/** Submit one turn to a home session and resolve with the streamed reply text. */
function submitHomeTurn(
  client: JsonRpcGatewayClient,
  sessionId: string,
  text: string,
  onDelta?: (content: string) => void,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let content = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const mine = (ev: GatewayEvent) => (ev.session_id ?? "") === sessionId;
    const offDelta = client.on("message.delta", (ev) => {
      if (!mine(ev)) return;
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      const delta = String(p.text ?? p.delta ?? p.content ?? p.token ?? "");
      if (!delta) return;
      content += delta;
      onDelta?.(delta);
    });
    const offComplete = client.on("message.complete", (ev) => {
      if (!mine(ev)) return;
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      const full = String(p.text ?? p.content ?? "");
      if (full && !content) content = full; // fall back to the terminal payload
      finish();
      resolve(content);
    });
    const offError = client.on("error", (ev) => {
      if (!mine(ev)) return;
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      finish();
      reject(new Error(String(p.message ?? p.error ?? "Home chat failed")));
    });
    function finish() {
      if (timer) clearTimeout(timer);
      offDelta();
      offComplete();
      offError();
    }
    timer = setTimeout(() => {
      finish();
      reject(new Error("Home chat timed out"));
    }, HOME_CHAT_STREAM_TIMEOUT_MS);
    // The reply streams via events; the submit RPC only acks receipt.
    client.request("prompt.submit", { session_id: sessionId, text }).catch((e) => {
      finish();
      reject(e);
    });
  });
}

export async function hermesHomeChat(
  messages: HermesHomeChatMessage[],
  options: HermesHomeChatOptions = {},
): Promise<{ content?: string }> {
  const client = await getClient();
  const profile = (options.profile ?? "").trim() || "default";

  // Only the newest user message is submitted — the persistent Hermes session
  // carries its own history, so we don't replay the whole window each turn.
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const text = lastUser?.content?.trim() ?? "";
  if (!text) return { content: "" };

  const attempt = async () => {
    const sessionId = await ensureHomeSession(client, profile);
    return submitHomeTurn(client, sessionId, text, options.onDelta);
  };

  try {
    return { content: await attempt() };
  } catch (e) {
    if (!isMissingSession(e)) throw e;
    // The cached/persisted session id no longer exists on the VM (gateway or VM
    // restarted, or a fresh sign-in resolved a different VM). Recreate once and
    // retry — safe because a missing session fails at submit before any delta streams.
    invalidateHomeSession(profile);
    return { content: await attempt() };
  }
}

function sessionDto(id: string, over: Partial<AgentSessionDto> = {}): AgentSessionDto {
  const cached = sessionCache.get(id);
  const dto: AgentSessionDto = cached ?? {
    id,
    title: "New chat",
    status: "idle",
    model: "",
    safetyMode: "sandboxed",
    workspacePath: "",
    source: "user",
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  const merged = { ...dto, ...over, updatedAt: nowIso() };
  sessionCache.set(id, merged);
  return merged;
}

// --- the bindings -------------------------------------------------------------
export const hermesAgentRuntimeBindings: AgentRuntimeBindings = {
  async listSessions() {
    return Array.from(sessionCache.values());
  },
  async getSession(sessionId) {
    return sessionDto(sessionId);
  },
  async getLatestRun(sessionId) {
    return latestRun.get(sessionId) ?? null;
  },
  async createSession(input) {
    const client = await getClient();
    let res: { session_id?: string; id?: string };
    try {
      res = await client.request<{ session_id?: string; id?: string }>("session.create", {
        cols: 96,
        source: "web",
        ...(input.profile ? { profile: input.profile } : {}),
      });
    } catch (e) {
      logErr("session.create", e);
      throw e;
    }
    const id = res.session_id ?? res.id ?? rid("sess");
    return sessionDto(id, {
      title: input.title ?? "New chat",
      model: input.model,
      safetyMode: input.safetyMode,
      source: input.source ?? "user",
    });
  },
  async renameSession(sessionId, title) {
    return sessionDto(sessionId, { title });
  },
  async deleteSession(sessionId) {
    sessionCache.delete(sessionId);
    cleanup(sessionId);
  },
  async listItems(sessionId) {
    return items.get(sessionId) ?? [];
  },
  async startRun(input: StartAgentRunRequest): Promise<AgentRunDto> {
    const client = await getClient();
    const runId = rid("run");
    sessions.set(input.sessionId, {
      runId,
      seq: 0,
      assistantItemId: null,
      reasoningItemId: null,
      assistantText: "",
      reasoningText: "",
    });
    runToSession.set(runId, input.sessionId);
    latestRun.set(input.sessionId, {
      id: runId,
      sessionId: input.sessionId,
      status: "running",
      model: input.model,
      startedAt: nowIso(),
    });
    addUserItem(input.sessionId, input.prompt);
    // Mark the session running so June's session.status-based working-set
    // (publishSessions) stays in sync with the run.* status events — otherwise
    // the two disagree and the HUD's "running" indicator sticks.
    sessionDto(input.sessionId, { status: "running" });
    // run.started before the prompt so the UI opens the turn immediately.
    push(input.sessionId, "run.started", { startedAt: nowIso(), model: input.model });
    try {
      await client.request("prompt.submit", { session_id: input.sessionId, text: input.prompt });
    } catch (e) {
      logErr("prompt.submit", e);
      push(input.sessionId, "run.failed", {
        completedAt: nowIso(),
        message: e instanceof Error ? e.message : String(e),
        retryable: true,
      });
      cleanup(input.sessionId);
      throw e;
    }
    return {
      id: runId,
      sessionId: input.sessionId,
      status: "running",
      model: input.model,
      startedAt: nowIso(),
    };
  },
  async steerRun(runId, _messageId, text) {
    const sid = runToSession.get(runId);
    if (!sid) return { accepted: false, reason: "unknown run" };
    const client = await getClient();
    await client.request("session.steer", { session_id: sid, text });
    return { accepted: true };
  },
  async cancelRun(runId) {
    const sid = runToSession.get(runId);
    if (!sid) return;
    const client = await getClient();
    await client.request("session.interrupt", { session_id: sid });
  },
  async retryRun(runId) {
    const sid = runToSession.get(runId) ?? "";
    return { id: rid("run"), sessionId: sid, status: "running", model: "", startedAt: nowIso() };
  },
  async resolveInterruption(input) {
    // Approval/clarify wiring lands with the interruption events (later step).
    const sid = runToSession.get(input.runId) ?? "";
    return { id: input.runId, sessionId: sid, status: "running", model: "" };
  },
  async listArtifacts() {
    return [];
  },
  async listSkills() {
    return [];
  },
  async setSkillEnabled(skillId, enabled) {
    return {
      id: skillId,
      name: skillId,
      description: "",
      enabled,
      editable: true,
    } as Awaited<ReturnType<AgentRuntimeBindings["setSkillEnabled"]>>;
  },
};

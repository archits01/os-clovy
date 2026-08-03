/**
 * Client-owned chat message model.
 *
 * A lean, dependency-free reimplementation of the Hermes desktop message/parts
 * model (`apps/desktop/src/lib/chat-messages.ts`), whose `ChatMessagePart` is
 * tied to `@assistant-ui/react`'s `ThreadMessageLike` — a runtime we are NOT
 * adopting (see plan Phase 3 / validator 5). We keep the *shape* (one assistant
 * message per turn, an ordered list of interleaved text / reasoning / tool
 * parts) so the streamId-keyed streaming algorithm ports faithfully, but express
 * it as a plain discriminated union the Craft renderers can consume.
 */

export type ToolStatus =
  | "running"
  | "generating"
  | "completed"
  | "error"
  | "awaiting_approval";

export interface TextPart {
  type: "text";
  text: string;
}

export interface ReasoningPart {
  type: "reasoning";
  text: string;
}

export interface ToolPart {
  type: "tool";
  /** Stable id used to upsert progress/result onto the same part. */
  toolId: string;
  name: string;
  status: ToolStatus;
  args?: unknown;
  result?: unknown;
  /** Optional human label / inline diff carried by tool events. */
  label?: string;
  inlineDiff?: string;
}

export type ChatMessagePart = TextPart | ReasoningPart | ToolPart;

export type ChatRole = "user" | "assistant";

export interface ChatMessage {
  id: string;
  role: ChatRole;
  parts: ChatMessagePart[];
  /**
   * Append-only Onyx `Packet[]` for an assistant turn — the render input for
   * `AgentMessage`. Built incrementally per event (packet-builder) so the
   * incremental `usePacketProcessor` never sees content change in place.
   * Typed as `unknown[]` here to avoid a cross-import; the store owns the real
   * `Packet[]`.
   */
  packets?: unknown[];
  /** True while the assistant turn is still streaming. */
  pending?: boolean;
  /** Inline, persistent turn error (survives hydrate). */
  error?: string;
  createdAt?: number;
}

export function textPart(text: string): TextPart {
  return { type: "text", text };
}

export function reasoningPart(text: string): ReasoningPart {
  return { type: "reasoning", text };
}

/**
 * Append an assistant text delta, coalescing into the trailing text part when
 * the last part is already text (so streaming produces one growing block, not N
 * fragments).
 */
export function appendAssistantTextPart(
  parts: ChatMessagePart[],
  delta: string
): ChatMessagePart[] {
  const last = parts[parts.length - 1];
  if (last && last.type === "text") {
    return [
      ...parts.slice(0, -1),
      { type: "text", text: last.text + delta },
    ];
  }
  return [...parts, textPart(delta)];
}

/** Append a reasoning delta, coalescing into the trailing reasoning part. */
export function appendReasoningPart(
  parts: ChatMessagePart[],
  delta: string
): ChatMessagePart[] {
  const last = parts[parts.length - 1];
  if (last && last.type === "reasoning") {
    return [
      ...parts.slice(0, -1),
      { type: "reasoning", text: last.text + delta },
    ];
  }
  return [...parts, reasoningPart(delta)];
}

/**
 * Insert-or-update a tool part by `toolId`. A tool that was already seen keeps
 * its position (so tool steps never reorder), and later progress/result events
 * merge onto the existing part.
 */
export function upsertToolPart(
  parts: ChatMessagePart[],
  tool: Partial<ToolPart> & Pick<ToolPart, "toolId">
): ChatMessagePart[] {
  const idx = parts.findIndex(
    (p) => p.type === "tool" && p.toolId === tool.toolId
  );
  if (idx === -1) {
    return [
      ...parts,
      {
        type: "tool",
        name: tool.name ?? tool.toolId,
        status: tool.status ?? "running",
        ...tool,
      },
    ];
  }
  const existing = parts[idx] as ToolPart;
  const merged: ToolPart = { ...existing, ...tool };
  return [...parts.slice(0, idx), merged, ...parts.slice(idx + 1)];
}

/** Concatenated visible text of a message (all text parts joined). */
export function chatMessageText(message: ChatMessage): string {
  return message.parts
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("");
}

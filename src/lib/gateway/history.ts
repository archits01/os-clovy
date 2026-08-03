import {
  reasoningPart,
  textPart,
  type ChatMessage,
  type ChatMessagePart,
  type ToolPart,
} from "./messages";

/**
 * History adapter: raw Hermes session messages -> the client-owned ChatMessage
 * model. Used by layered resume + open-old-chat + shared chats (replaces the
 * Onyx `message-adapter`/`processHermesHistory` path). The raw shape mirrors
 * `HermesMessage` from the agent's `/api/sessions/{id}/messages`.
 *
 * v1 reconstructs user/assistant text + best-effort tool parts. Tool-call
 * fidelity (arguments/results) should be spot-checked against a live session;
 * text is the reliable part.
 */
export interface RawHermesMessage {
  id: number | string;
  role: string;
  content: string | null;
  tool_calls?: Array<Record<string, unknown>> | string | null;
  tool_name?: string | null;
  tool_call_id?: string | null;
  timestamp?: number;
  // Historical reasoning (verified present on real messages) — the old
  // message-adapter dropped this on reload; we restore it.
  reasoning?: string | null;
  reasoning_content?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function toolPartsFromCalls(
  calls: RawHermesMessage["tool_calls"]
): ToolPart[] {
  if (!Array.isArray(calls)) return [];
  return calls.map((raw, i) => {
    const call = asRecord(raw);
    const fn = asRecord(call.function);
    return {
      type: "tool",
      toolId: String(call.id ?? fn.name ?? call.name ?? i),
      name: String(fn.name ?? call.name ?? "tool"),
      status: "completed",
      args: fn.arguments ?? call.arguments,
    };
  });
}

export function hermesMessagesToChatMessages(
  messages: RawHermesMessage[]
): ChatMessage[] {
  const out: ChatMessage[] = [];

  for (const m of messages) {
    if (m.role === "user") {
      if (m.content) {
        out.push({ id: `hist-${m.id}`, role: "user", parts: [textPart(m.content)] });
      }
      continue;
    }

    if (m.role === "assistant") {
      const parts: ChatMessagePart[] = [];
      const reasoning = m.reasoning || m.reasoning_content;
      if (reasoning) parts.push(reasoningPart(reasoning));
      if (m.content) parts.push(textPart(m.content));
      parts.push(...toolPartsFromCalls(m.tool_calls));
      if (parts.length) {
        out.push({ id: `hist-${m.id}`, role: "assistant", parts, pending: false });
      }
      continue;
    }

    // Tool result row: attach its output to the matching tool part on the most
    // recent assistant message.
    if ((m.role === "tool" || m.tool_call_id) && m.tool_call_id) {
      const last = out[out.length - 1];
      if (last?.role === "assistant") {
        const tp = last.parts.find(
          (p) => p.type === "tool" && p.toolId === m.tool_call_id
        );
        if (tp && tp.type === "tool") tp.result = m.content;
      }
    }
  }

  return out;
}

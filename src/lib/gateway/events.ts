/**
 * Hermes gateway event model.
 *
 * Ported from the Hermes desktop app (`apps/shared/src/json-rpc-gateway.ts`).
 * The gateway multiplexes JSON-RPC replies and a streaming event channel over a
 * single WebSocket; every streaming frame arrives as `{ method: "event",
 * params: GatewayEvent }`. This is the single event vocabulary the client-owned
 * chat stack consumes — there is NO server-side translation to an intermediate
 * packet model.
 */

/**
 * Closed union of known event names, kept open with `(string & {})` so the
 * gateway can add event types without breaking the build. Narrow at the use
 * site (the event dispatcher) rather than here.
 */
export type GatewayEventName =
  | "gateway.ready"
  | "session.info"
  | "message.start"
  | "message.delta"
  | "message.complete"
  | "thinking.delta"
  | "reasoning.delta"
  | "reasoning.available"
  | "status.update"
  | "tool.start"
  | "tool.progress"
  | "tool.complete"
  | "tool.generating"
  | "clarify.request"
  | "approval.request"
  | "sudo.request"
  | "secret.request"
  | "background.complete"
  | "subagent.spawn_requested"
  | "subagent.start"
  | "subagent.thinking"
  | "subagent.tool"
  | "subagent.progress"
  | "subagent.complete"
  | "subagent.error"
  // Artifact events are NOT part of the upstream desktop union; we extend it
  // here (the union is open) so both the gateway passthrough and artifact
  // rendering can carry artifact metadata. See plan Phase 5.
  | "artifact.created"
  | "error"
  | "skin.changed"
  | (string & {});

export interface GatewayEvent<P = unknown> {
  payload?: P;
  /** Source tag added when an event is relayed from a specific profile socket. */
  profile?: string;
  session_id?: string;
  type: GatewayEventName;
}

export type ConnectionState = "idle" | "connecting" | "open" | "closed" | "error";

export type GatewayRequestId = number | string;

export interface JsonRpcFrame {
  error?: { message?: string };
  id?: GatewayRequestId | null;
  method?: string;
  params?: GatewayEvent;
  result?: unknown;
}

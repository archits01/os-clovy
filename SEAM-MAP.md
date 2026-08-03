# oc-desktop — Wiring Seam Map (Step 1 output)

This is a fork of **os-june**. Goal: keep the **entire June UI as-is** (onboarding + all) and
adapt only the minimal wiring to drive **OpenComputer/Hermes** (agent on the VM). This file pins
the *only* seams we touch, so every later step is a surgical swap behind an unchanged screen.

## Seam A — Auth / onboarding

**Command surface (JS wrappers):** `src/lib/tauri.ts`
- `osAccountsStatus()` → `invoke("os_accounts_status")` (l.1313)
- `osAccountsLogin()` → `invoke("os_accounts_login")` (l.1324)
- `osAccountsCancelLogin()` (l.1328), `osAccountsLogout()` (l.1336), plus avatar/plan/upgrade fns.

**Native impl:** `src-tauri/src/os_accounts.rs` — full OAuth (PKCE, system browser, loopback/deep-link
callback, `exchange_code`, Keychain via `keyring`), local-dev bypass (`OS_JUNE_LOCAL_DEV=1` →
`local_dev_account_status()`), `AccountStatus`/`AccountUser`/`AccountSubscription` types.

**UI consumers (DO NOT CHANGE):** `src/components/onboarding/steps/SignInStep.tsx`,
`src/components/account/AccountGate.tsx`, `src/components/onboarding/OnboardingFlow.tsx`,
`src/components/sidebar/Sidebar.tsx`, `AccountSettings.tsx`, `src/app/App.tsx`.

**Adapt point (Step 2):** re-implement the `os_accounts_*` commands (or their config) to do the
**OC native auth** — Supabase JWT (system browser + Keychain, per our spec) → `service-api
/api/instance` → resolve the user's VM host + dashboard token. The onboarding UI keeps calling
`osAccountsLogin()`/`osAccountsStatus()` unchanged; only what those commands *do* changes.

## Seam B — Chat / agent transport (the one that matters)

June already abstracts this behind a **contract**, explicitly designed to be swappable
("code never depends on native transport details"):

**Commands (interface):** `src/lib/agent-runtime-contract.ts:293` `type AgentRuntimeBindings`.
Tauri impl: `src/lib/tauri.ts:86` `agentRuntimeBindings` — `createSession`, `listSessions`,
`startRun` (`start_agent_run`), `steerRun` (`steer_agent_run`), `cancelRun`, `listItems`,
`listArtifacts`, `listSkills`, etc.

**Events (stream):** one Tauri event `AGENT_RUNTIME_EVENT = "june://agent-runtime-event"`
(defined `src/components/agent/AgentWorkspace.tsx:192`; emitted from
`src-tauri/src/agent_runtime/host.rs`). Frame shape + `method` vocabulary in
`agent-runtime-contract.ts` (protocol v1): `run.started`, `message.delta`, `message.completed`,
`reasoning.delta`, `tool.started`, `tool.completed`, `tool.failed`, `steering.consumed`,
`interruption.requested`, `usage.updated`, `run.completed|cancelled|failed`, plus `approval` /
`interruption` kinds.

**Today's brain (to be replaced):** `agentRuntimeBindings` → Rust `agent_runtime/host.rs`
(`AgentRuntimeHost`) → spawns local Node **`agent-runtime`** (OpenAI Agents SDK) → `june-api`→Venice.

**Adapt point (Step 3):** swap the brain for the **Hermes VM gateway** — provide a Hermes-backed
`AgentRuntimeBindings` + emit `AGENT_RUNTIME_EVENT` frames translated from Hermes `GatewayEvent`s.
The mapping is ~1:1:

| June contract | Hermes gateway (`/api/ws`) |
|---|---|
| `createSession` / `listSessions` | `session.create` / `session.list` |
| `startRun` | `prompt.submit` |
| `steerRun` | `session.steer` |
| `cancelRun` | `session.interrupt` |
| event `message.delta` / `message.completed` | `message.delta` / `message.complete` |
| event `tool.started/completed/failed` | `tool.start/complete` |
| event `reasoning.delta` | `reasoning.delta` |
| `approval`/`interruption` kinds | `approval.request` / `clarify.request` |

**UI consumer (DO NOT CHANGE):** `src/components/agent/AgentWorkspace.tsx` + the whole chat UI —
they only depend on the contract + the event, not the transport.

## The rule this enables

Both seams are already interface/contract boundaries. Every adaptation is: **provide a new
implementation behind the existing contract, emit the same events** — the UI (onboarding, chat,
everything) never changes. If a step ever seems to need a UI change, stop and reconsider.

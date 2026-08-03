# June — Original UI & Purpose (preservation reference)

> **Why this doc exists.** oc-desktop takes June's *entire* frontend as-is and swaps
> only the transport behind it (the brain becomes OpenComputer/Hermes on a per-user
> VM). To adapt faithfully we must know, for every UI element: **what it is, why June
> built it that way, what originally fed it, and what our status is.** This is the
> source of truth for that. **Rule: never remove or restyle a June UI element. Only
> ever repoint the transport behind it.** If a change seems to require touching a
> screen, stop and reconsider.
>
> Companion docs: `SEAM-MAP.md` (the wiring seams we adapt). Legend for **Status**:
> ✅ *repointed to Hermes* · ⏸️ *deferred* · 🟢 *unchanged (still native/local)*.

---

## 0. The two-lane architecture (read this first)

June has **two distinct chat surfaces**, and the split is a deliberate **cost/latency
optimization**, not an accident. This is stated in June's own code:

> *"Full June agent sessions intentionally carry the complete agent system prompt and
> enabled tool schemas. That context is valuable for focused work but adds substantial
> prefill latency to short personal-assistant turns. Home sends only its compact
> relationship prompt and one handoff tool; delegated work continues in the June-owned
> Agents runtime."* — `src-tauri/src/june_api.rs:2196-2202`

| | **Light lane (Home)** | **Heavy lane (Sessions)** |
|---|---|---|
| Surface | Home screen | Agent session view |
| Purpose | ambient, persistent "relationship" chat; instant, cheap | focused work: tools, research, files, background execution |
| Model (original) | `__june_auto_generation__:0`, `reasoning_effort: minimal`, temp 0.4 | user-selected agent model, full reasoning |
| Prompt weight | compact relationship prompt + **one** tool (`start_task`) | full agent system prompt + all enabled tool schemas (~20–30k tokens/turn) |
| Persistence | long-lived per-profile thread in `localStorage` | discrete sessions in the agent store |
| Reasoning UI | **none** (no "Thought" block, by construction) | collapsible "Thought ⌄" block |
| Bridge | detects real work → **spawns a focused session** (`start_task` → `createSession`/`startRun`) | — |

**The bridge:** the light lane is the *front door*. You chat casually; when June decides
a message needs real work, it emits a structured `start_task` `{title, prompt}` and
**spawns a heavy-lane session** for it, showing a handoff card. Home never does the heavy
work itself.

**Why this matters for us:** we have one brain (Hermes), and every Hermes turn is
expensive (full harness). So the light lane is *not* vestigial — routing "what's the
weather" through the full agent would burn ~20–30k tokens for a trivial reply. Preserving
a genuinely cheap Home lane is the open design problem (see §"Open design问题" at the end).

---

## 1. Original backend of the light lane (`june_home_chat`)

The native command `june_home_chat` (`src-tauri/src/june_api.rs:2204`) is June's cheap
Home brain. What it did, and why:

- **Cheap by design** — model `__june_auto_generation__:0`, `reasoning_effort: minimal`,
  `temperature: 0.4`, streamed (`stream: true`), capped at `JUNE_HOME_MAX_OUTPUT_TOKENS`.
  Purpose: instant, low-cost personal-assistant turns.
- **Compact system prompt** (`june_api.rs:1702`) — frames June as a warm, concise partner
  in a persistent thread; defines exactly when to escalate; forbids doing the focused work
  in Home; says greetings/acks are conversation, not new tasks.
- **On-device memory injection** — `june_home_memory_context` (`:2104`) folds the profile's
  stored memories into the prompt when memory is enabled. Purpose: the "June knows you" feel.
- **One tool only: `start_task`** (`:2274`) — schema `{title (req), prompt (req), summary?}`.
  Description: *"Create a focused June session for concrete work… required for news,
  weather, prices, scores, schedules, and other live facts."*
- **Escalation decision = model + heuristic:**
  - Heuristic `june_home_requires_current_information` (`:2016`) — pure keyword/phrase match
    (news, weather, prices, scores, schedules, "what's happening/going on now"…). No model.
  - When the heuristic fires → `tool_choice` **forces** `start_task`; otherwise `"auto"`
    (the model decides chat-vs-escalate).
  - Current-info path (`require_june_home_current_research`, `:2180`) **suppresses the chat
    reply entirely**, forces the handoff, sets `requires_current_research: true`, and uses
    the raw user message as the focused prompt. Rationale: Home has **no live external
    sources**, so anything needing fresh facts must go to a session that can fetch them.
- **Task parsing** — `june_home_chat_task` (`:2125`) pulls the `start_task` tool call out of
  the completion → `JuneHomeChatResponse.task {title, prompt, summary}`.
- **Failure string** — on non-2xx: *"June couldn't reply just now. Your message is still
  here, so you can try again."* (`:2334`). (This is the exact error we saw before rewiring.)
- **Precedent for cheap one-shot calls** — `classify_image_prompt_explicit` (`:2384`) is a
  separate one-shot YES/NO classification via `proxy_agent_chat_completions`. Evidence June
  leans on cheap one-shot model calls elsewhere too — relevant when we design our cheap lane.

**Our status:** ✅ conversational reply **repointed to Hermes** via `hermesHomeChat`
(`src/lib/gateway/hermes-bindings.ts`) through a dedicated persistent per-profile Hermes
"home" session. ⏸️ the model-driven `start_task` **auto-detection is deferred** (see §"Open
design"). The heuristic (`requires_current_information`) is **not yet ported** to the client.

---

## 2. Home surface (light lane) — UI element inventory

**Mount:** Home is not a separate view; it's `AgentWorkspace` in `homeMode`
(`src/app/app-workspace-view.tsx:225-246` → `<AgentWorkspaceRoute homeMode …>`).
Home-mode divergences: model forced to `AUTO_MODEL_ID`, thinking forced to `"instant"`,
safety `"sandboxed"`, submit handler swapped to `submitHomeMessage`, model picker + session
bar hidden, dedicated render branch (`AgentWorkspace.tsx:2280-2360`).

### 2.1 Empty-state greeting — "Good evening, {name}" + subtitle
- **Where:** `.agent-home-greeting`, `AgentWorkspace.tsx:2335-2341`; text from
  `juneHomeGreetingParts()` (`src/lib/june-home.ts:635-668`).
- **Purpose:** warm, personal check-in framing — Home is a relationship surface, not a task
  console.
- **Original data:** derived live from the clock (morning/afternoon/evening) + `displayName`;
  subtitle varies by whether the thread is returning vs first-time. Shown as a **daily
  check-in** — gated by `juneHomeDailyCheckIn` (localStorage `june:home:check-ins:v1`), once
  per calendar day, re-appearing above each new day.
- **Status:** 🟢 unchanged (pure client/clock).

### 2.2 Suggestion chips — "Review my day" / "Plan tomorrow" / "Think through a decision"
- **Where:** `.agent-home-nudges`, `AgentWorkspace.tsx:2344-2352`; strings from
  `juneHomeNudgePrompts()` (`june-home.ts:672-681`).
- **Purpose:** quiet first-step prompts that seed a conversation *without* implying June has
  loaded the user's real context.
- **Original data:** canned, time-of-day-dependent strings. Clicking fills the composer
  (`setComposerDraft`) — **does not auto-send.** Rendered **only** when the thread is empty.
- **Status:** 🟢 unchanged.

### 2.3 Brand mark — June Bloom
- **Where:** `JuneBloom` (`src/components/brand/JuneBloom.tsx`), in the greeting.
- **Purpose:** June's "face" / character on the relationship surface (distinct from the
  wordmark logo). Animated float + periodic wink; respects reduced-motion.
- **Status:** 🟢 unchanged (static SVG).

### 2.4 Composer — "Send a message" input, +/attach, mic, send
- **Where:** `AgentComposer` (`AgentWorkspace.tsx:2724+`), instance `:2171-2226`; editor
  `ComposerEditor`. Placeholder literally "Send a message" in Home.
- **Controls:** attach/"+" (files + "reference a note" `@`), attachment tiles, mic/dictation
  (`startDictation`), send (spinner while submitting; disabled until content). Model picker,
  sandbox trigger, and safety menu are **hidden** in Home.
- **Purpose:** the single input for the Home thread.
- **Original data / submit:** `onSubmit = submitHomeMessage` in Home
  (`AgentWorkspace.tsx:1607-1814`).
- **Status:** 🟢 UI unchanged; submit path ✅ now reaches Hermes via `hermesHomeChat`.

### 2.5 Direct chat turns — user bubble vs assistant text (NO reasoning block)
- **Where:** `AgentChatTurnRow` (`src/components/agent/chat-turns/AgentChatTurnRow.tsx`);
  Home timeline `.agent-timeline[data-home="true"]` (`AgentWorkspace.tsx:2288-2325`).
- **Renders:** user `article.agent-user-turn` (markdown + attachments); assistant
  `article.agent-assistant-turn` (`SmoothedStreamingMarkdown`); day-divider markers between
  calendar days.
- **Confirmed — Home shows NO "Thought"/reasoning block:** the reasoning disclosure only
  renders when `reasoningParts.length > 0` (`AgentChatTurnRow.tsx:437-444`), and Home
  assistant turns are built with only `text`/`tool` parts, never `reasoning`. Reinforced by
  `thinkingLevel="instant"`. **This is deliberate** — Home is intentionally lighter than
  sessions.
- **Original data:** `homeConversationTurns` memo merges agent-runtime turns +
  `homeDirectTurns` (localStorage) + the live streaming reply.
- **Status:** 🟢 rendering unchanged.

### 2.6 Streaming reply + typing indicator
- **Where:** `homeStreamingReply` state (live accumulating assistant bubble via
  `SmoothedStreamingMarkdown`); pre-delta pending shown by
  `AgentThinking variant="typing-bubble"` (`AgentThinking.tsx`).
- **Purpose:** show the reply is being produced — typing bubble before the first delta, live
  text bubble once deltas stream.
- **Original data:** deltas from `juneHomeChat(...).onDelta`.
- **Status:** ✅ deltas now come from Hermes `message.delta` (via `hermesHomeChat`); UI
  unchanged. Verified single + multi-turn.

### 2.7 Instant canned replies — greeting → "Hey! What can I help with?"; ack → "Got it."
- **Where decided:** `submitHomeMessage` (`AgentWorkspace.tsx:1643-1666`), **before any
  network call**. Greeting via `homeConversationGreetingReply` (`home-thread.ts:297-308`);
  acknowledgement via `isHomeTaskHandoffAcknowledgement` (`home-thread.ts:570-585`).
- **Purpose:** keep trivial social turns instant + local (no model spend), and prevent an
  "ok/thanks" after a handoff from being misread as a request to spawn *another* session.
- **Status:** 🟢 unchanged (pure client, no backend). Note: these never hit Hermes at all —
  a free, zero-latency path we get for free.

### 2.8 Task handoff cards — starting / running / failed
- **Where:** `AgentChatTurnRow.tsx:354-393` (`.agent-home-task-message[data-status]`); type
  `HomeTaskHandoff` (`home-thread.ts:21-29`).
- **Renders by status:** `starting` → "I'm creating a session for "{title}"…" + spinner;
  `running` → "I created a session for "{title}"." + **Open session** button; `failed` →
  "I couldn't create the session…" + **Try again**.
- **Purpose:** the visible seam where the light lane hands concrete/heavy work to a spawned
  focused session and reports its status.
- **Original data / lifecycle:** `startHomeTask` (`AgentWorkspace.tsx:1481-1579`) builds the
  handoff → `agentRuntimeBindings.createSession` + `startRun` → status `running`. Triggered by
  (a) attachments or `/`-command (deterministic), (b) a returned model `task`, or (c) retry.
  Stale-replay guard `isHomeTaskReplayWithoutNewIntent`. Persisted in
  `june:home:task-handoffs:v1`; interrupted "starting" cards recovered to "failed" on reload.
  "Open session" → `onOpenHomeTaskSession` switches to the agent view.
- **Status:** the spawn itself is ✅ **already on Hermes** (createSession/startRun go through
  our bindings). Trigger (b) — the model-returned `task` — is ⏸️ deferred (no auto-detection
  yet); triggers (a) and (c) work today.

### 2.9 Persistence — long-lived, per-profile Home thread
- **Keys (localStorage):** direct turns `june:home:direct-turns:v1`; handoffs
  `june:home:task-handoffs:v1`; profile→thread map `june:home:session-ids:v1`; daily check-in
  `june:home:check-ins:v1`. Legacy dot-notation keys auto-migrate.
- **Intent (explicit in code):** *"The relationship thread is intentionally long-lived. Keep
  all turns while storage permits it, then retain the deepest viable recent tail."*
  (`home-thread.ts:114-116`). Context *sent* is capped (~80 msgs / 48k chars + curated earlier
  excerpt) even though everything is *stored*.
- **Status:** 🟢 unchanged (client localStorage). Note: our Hermes home session id is a
  *separate* mapping (`oc:home:hermes-session:<profile>`) — June's thread stays the display
  source of truth; Hermes carries model-side history.

### 2.10 Demo seeding — `window.__homeDemo` (DEV only)
- **Where:** `home-thread.ts:835-887`. `__homeDemo()` seeds a rich demo thread;
  `("empty")` shows first-open; `(false)` restores the real thread from backup
  (`june:home:demo-backup:v3`).
- **Purpose:** local design/QA of Home without touching the user's real thread.
- **Status:** 🟢 unchanged (DEV-only, canned).

---

## 3. Session surface (heavy lane) — UI element inventory

**The spine (how everything below is fed).** The entire session UI is written against the
`AgentRuntimeBindings` interface (`src/lib/agent-runtime-contract.ts:293-324`). June's
original impl `tauriAgentRuntimeBindings` (`tauri.ts:86-116`) maps each method to a native
Tauri `invoke(...)`. **Our fork swaps the live export to Hermes:** `export const
agentRuntimeBindings = hermesAgentRuntimeBindings` (`tauri.ts:121`) — so behavior is
identical at the UI/contract layer while transport goes to the VM. Original command map:
`listSessions→list_agent_sessions`, `getSession→get_agent_session`,
`getLatestRun→get_latest_agent_run`, `createSession→create_agent_session`,
`listItems→list_agent_items`, `startRun→start_agent_run`, `steerRun→steer_agent_run`,
`cancelRun→cancel_agent_run`, `retryRun→retry_agent_run`,
`resolveInterruption→resolve_agent_interruption`, `listArtifacts→list_agent_artifacts`,
`listSkills→list_agent_skills`, etc. Streaming flows over the Tauri event
`june://agent-runtime-event` (`AGENT_RUNTIME_EVENT`). Reducer:
`src/lib/agent-runtime-adapter.ts` (`applyAgentRuntimeEvent`, `mergeAgentRuntimeSnapshot`,
`agentItemsToChatTurns`). Render model: `src/lib/agent-chat-runtime.ts` (`AgentChatTurn` +
`AgentChatPart` union). **Status for this whole section: 🟢 UI unchanged · ✅ transport
repointed to Hermes (`tauri.ts:121`).**

### 3.1 Session view container — `AgentWorkspace`
- **Where:** `AgentWorkspace.tsx:305-2722` (the 3239-line host). Three layouts: hero
  (new session), home (§2), normal session scroll.
- **Purpose:** single stateful host — hydrates a session, subscribes to the live event
  stream, maintains the projection, drives submit/steer/stop/retry/approve.
- **Original data:** `hydrate()` = `Promise.all([getSession, listItems, listArtifacts,
  getLatestRun])` (`:645-689`); listens on `june://agent-runtime-event` (`:817-891`);
  `refreshSessions→listSessions`.

### 3.2 Chat turn rendering — `AgentChatTurnRow`
- **Where:** `chat-turns/AgentChatTurnRow.tsx:52-590`.
- **Renders:** user `article.agent-user-turn` (markdown + attachment tiles); assistant
  `article.agent-assistant-turn` (Thought disclosure → tool stack → running media → text via
  `SmoothedStreamingMarkdown` → action cards → notices → generated media → artifacts). Empty
  in-flight turn = "Thinking…" shimmer. Per-turn hover: copy, branch-from-here, timestamp.
- **Purpose:** render one transcript turn of any role; also hosts CLI/Browser access request
  cards and the Home task-handoff receipt.

### 3.3 "Thought ⌄" collapsible reasoning — `AgentThinkingGroup`
- **Where:** `chat-turns/ThinkingAndTools.tsx:8-60` (from `AgentChatTurnRow.tsx:437-444`).
- **Renders:** native `<details class="agent-reasoning">`. Summary cross-fades **"Thinking"**
  (shimmer, while running) → **"Thought"** (complete) with a chevron; body is reasoning prose
  only.
- **Purpose:** collapse chain-of-thought to one quiet line; tool rows deliberately live
  *outside* it. (This is the block Home intentionally omits — see §2.5.)
- **Collapse logic:** collapsed by default; open-state carried across the running→done flip so
  an expanded live block stays expanded. Fed by `reasoning.delta` → `reasoning` items.

### 3.4 Tool call cards — `AgentToolStack` / `AgentToolDisclosure`
- **Where:** `chat-turns/ThinkingAndTools.tsx:62-186` (from `AgentChatTurnRow.tsx:445`).
- **Renders:** one quiet row per tool — glyph, name, `DotSpinner` (running) / "Failed" chip /
  nothing (complete); expandable `<details>` if the tool has body text. Beyond 3 settled calls,
  folds behind an "{n} actions" disclosure while running calls stay visible.
- **Purpose:** compact, non-noisy tool activity.
- **Original data:** `tool.started→tool_call`; `tool.completed`/`tool.failed`→flip +
  `tool_result`.

### 3.5 Artifact panel + generated media
- **`AgentArtifactPanel` / `AgentArtifactList`** (`chat-turns/AgentArtifactPanel.tsx`):
  inline generated-file cards + a resizable right-hand file browser (width persisted to
  `june:agent:files-panel-width`) with image/text preview, find-in-file, Preview/Source
  toggle. Data: `listArtifacts` (hydrate); previews `agentFilePreview`/`agentFileText`;
  download `downloadAgentArtifact`.
- **`GeneratedMedia`** (`chat-turns/GeneratedMedia.tsx`): `/image` & `/video` results. Running
  → animated dot-field placeholder carrying the June mark; complete → reveal animation to the
  real media; error → retry. Media parts extracted from tool_result output by the adapter.

### 3.6 Session bar / header — `AgentSessionBar`
- **Where:** `chat-turns/AgentSessionBar.tsx:24-310` (rendered only when `!heroMode &&
  !homeMode`).
- **Renders:** back + breadcrumb (Projects/Routines/Sessions origin), inline-editable title,
  share-link chip, `UnrestrictedBadge` (fullMode), files button + count, `PrivacyModeBadge`,
  overflow menu (Rename / Share / Usage / Compact / project / Delete). Steer/stop are **not**
  here — they're in the composer.
- **Original data:** `renameSession`, `deleteSession`, `compactSession`; Share from
  `projection.items`; Usage from `projection.run.usage`.

### 3.7 Working indicator — `AgentThinking`
- **Where:** `AgentThinking.tsx:12-58`. `label` variant = shimmering "Thinking…" at timeline
  bottom while running & last turn is user; `typing-bubble` variant = Home's three dots (§2.6).
- **Purpose:** the "is working" HUD. (Note: the sidebar's per-session working spinner is
  separate — see §3.12.)

### 3.8 Model picker — `ComposerModelPicker` / `ModelPickerPopover`
- **Where:** `composer/ModelPicker.tsx` (trigger pill + `ComposerModelPopover`);
  `settings/ModelPickerPopover.tsx` (the popover wired into the workspace composer,
  `AgentWorkspace.tsx:3129-3162`). Also `PrivacyModeBadge`, `UnrestrictedBadge`.
- **Purpose:** quick model + cost-quality (Auto) + reasoning-effort switching. **Hidden in
  Home** (`showModelPicker={!homeMode}`).
- **Original data:** catalog from `listVeniceModels("generation")`; defaults via
  `persistAgentDefaultModel`/`setProviderCostQuality`/`rememberSessionModel`; `AUTO_MODEL_ID`
  synthesized at `AgentWorkspace.tsx:193-203`.

### 3.9 Composer + steer / interrupt / stop — `AgentComposer`
- **Where:** `AgentWorkspace.tsx:2724-3196`; editor `composer/ComposerEditor.tsx`.
- **Renders:** attachment tiles, editor, toolbar (add-files/notes, hero-only sandbox toggle,
  model picker, mic, primary action). Primary action changes with run state: idle → **Send**;
  running → **Stop** + optional **Send/steer**; waiting → **Stop**.
- **Original data / logic:** `submit()` (`:1148-1440`) → `createSession` (if new) + `startRun`;
  if already running, submit **steers** via `steerRun(runId, messageId, prompt)` (queues on
  reject); Stop → `cancelRun`; retry → `retryRun`; interruptions → `resolveInterruption`.

### 3.10 Action cards (interruptions) — approval / clarify / secret / sudo
- **Where:** `chat-turns/AgentActionCards.tsx` (`ApprovalPart`, `ClarifyPart`, CLI/Browser
  access cards), `TurnPresentation.tsx` (`SecretPart`/`SudoPart`), `RunNotices.tsx` (context
  overflow / credits / upstream-failure / steering notices).
- **Purpose:** mid-run human-in-the-loop prompts.
- **Original data:** `interruption.requested`→`interruption` items; resolutions call
  `resolveInterruption`. States: pending → submitting → resolved/expired receipt.

### 3.11 New-session flow
- **Where:** sidebar "New session" + list button → `handleNewAgentSession` →
  `AGENT_NEW_SESSION_EVENT` → `startNewSession` (`:478-500`) = hero mode.
- **First turn:** hero submit optimistically renders the user turn, `createSession` →
  `startRun`, promotes the created session to selected. Hero UI = greeting + shortcut chips +
  privacy footnote (`:2361-2399`).

### 3.12 Sessions list (sidebar + full page)
- **Sidebar:** `sidebar/Sidebar.tsx` `.sidebar-agent-section` — rows from `listAgentSessions`
  + live `AGENT_SESSIONS_CHANGED_EVENT`. Indicators: `workingAgentSessionIds` (spinner),
  `waitingAgentSessionIds` (needs-you), `unreadAgentSessionIds` (terracotta dot). Capped at 12.
- **Full page:** `AgentSessionsList.tsx:75-462` (`activeView==="agent-sessions"`) — Active/
  Archived/All lens, search, bulk move/delete, per-row status ("Working"/"Needs you").

---

## 4. Left-nav surfaces

Nav lives in `sidebar/Sidebar.tsx` `.sidebar-nav` (`:1165-1247`); each button sets
`activeView`, mapped to a view in `app/app-workspace-view.tsx`. **Status note:** the agent
runtime is repointed to Hermes, but **Meeting notes / Projects / Dictation / Routines call
their own native June commands** (`list_notes`, `list_folders`, `list_dictation_history`,
`list_agent_routines`, …) that are **not** part of `agentRuntimeBindings` — so those surfaces
are still **🟢 native/local (not yet adapted to OC/Hermes)**. Preserve them as-is; adapting
them (if ever) is future work.

| Nav item | activeView | Component | Purpose | Original backend | Status |
|---|---|---|---|---|---|
| **Home** | `home` | `AgentWorkspace` (homeMode) | persistent relationship thread + handoffs (§2) | `juneHomeChat` (→ `hermesHomeChat`); `createSession`/`startRun`; localStorage thread | ✅ chat repointed; ⏸️ auto-handoff deferred |
| **New session** | `agent` (hero) | `AgentWorkspaceRoute` | hero/new-session composer (§3.11) | `createSession` + `startRun` | ✅ on Hermes |
| **Meeting notes** | `notes`/`all-notes` | `NotesList` | list/search/manage meeting notes; open into `NoteEditorRoute` | `listNotes→list_notes`; app reducer `state.notes` | 🟢 native/local |
| **Projects** | `folders` | `FoldersWorkspaceRoute` | folder browser (notes + sessions), project memory, start-session-in-project | `listFolders→list_folders`; `state.folders`/`sessionFolders` | 🟢 native/local |
| **Dictation** | `dictation` | `DictationHistoryView` | dictation history (search/copy/delete), settings | `list_dictation_history`, `delete_dictation_history_item`; `dictation-event` | 🟢 native/local |
| **Routines** | `routines` | `RoutinesView` | scheduled/triggered jobs: create/edit, pause/resume, run-now, history → opens agent session | `list/create/update/pause/resume/trigger/delete_agent_routine`; run history via `listRoutineRunSessions`; updates over `june://agent-runtime-event` | 🟢 native/local (spawned runs use the agent runtime = ✅ Hermes) |

Adjacent (reachable from the sidebar, not top-level nav): **Sessions** section → full
`AgentSessionsList` (§3.12); command palette (⌘K) "Go to"; **Settings** via the identity
footer.

---

## 5. Open design problem — the cheap lane (NOT yet built)

The one genuinely-unsolved piece. June's light lane was cheap because it hit a small cloud
model (`__june_auto_generation__`). We repointed Home's *conversation* to Hermes, which is
the **expensive** heavy agent (~20–30k tokens/turn). So today Home works but is **not cheap**.

To restore the cost benefit we need a real cheap lane. Leading option (no Hermes-core change):
a small model behind the `:3000` relay (reached server-side via the OC router), with the
`start_task` classify running in that cheap call; escalation still uses the existing
`createSession`/`startRun` (already Hermes). Key unknown to verify first: whether the OC
router exposes a cheap standalone completion path (vs. only the full agent route).

Deferred alongside it: the `start_task` **auto-detection** (model deciding chat-vs-escalate).
The heuristic pre-filter (`requires_current_information`) is portable client-side in ~20
lines if we want the obvious "needs live facts" cases to escalate for free.

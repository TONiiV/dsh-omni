# Agent Note: Session harness seam

Status: proposed

English | [中文](2026-08-18-session-harness-seam.zh.md)

## Problem

A user cannot run a dsh conversation on Codex or Claude Code. The two products are reachable only through [`ctx.subagents`](../../implemented/feature/2026-08-17-cli-product-provider-model-selection-and-probes.md) — a tool the model chooses to call, inside a child whose work the parent transcript records as one opaque result. What holaOS offers instead is a per-conversation switch: its own loop (`pi`) and the two CLI products are peer **harnesses**, and the composer picks which one runs the turn.

Neither existing seam reaches that. `ctx.llm` is an inference route, and the sibling note records why an adapter over these binaries fails: both run their own tool loop, so the adapter either drops tool calling or nests an agent the session log cannot reconstruct. Agent presets compose an agent's tools and prompt sections; `agent-loop` is host-plane and appears in no preset, so a preset cannot change who runs the turn. [`dsh-agent-loop`](../../../../packages/core/agent-loop/README.md) states the remaining position directly: it is the only package in the harness that contains concrete loop logic.

So the layer holaOS switches at does not exist here, and adding it is the whole of this proposal.

## Proposal

**A `SessionHarness` capability seam whose providers own one turn.** The Service Definition declares a registry of named harnesses; a provider is handed the open turn and the claimed user messages, drives its product, and appends the session events that turn produced. `agent-loop` is the Consumer, and its own react loop stays the default provider under the reserved name `dsh`. Codex is the first product provider and Claude Code the second, in that order because Codex answers a JSON-RPC protocol with a generated schema while Claude Code publishes only a stream of JSON lines.

**Selection rides `AgentOptions`, which is already merge-extensible.** A new `harness?: string` field sits beside `provider` and `model`. `ctx.agents.create()` resolves it once, and an agent's harness is then fixed for its lifetime. This follows from resuming the product's own thread rather than re-feeding history: the product holds the context for the turns it ran and knows nothing of a prefix dsh's own loop produced, so switching mid-session would hand it a conversation it cannot continue. A user picks the harness when starting a conversation, and the picker ships with the seam — a harness reachable only from `cordis.yml` does not answer the request that motivated it. `session.create` already carries `agentPreset` and carries `harness` the same way.

**Replace the turn body, not the `Agent`.** `ReactLoopAgent` already owns the inbox and its splice events, turn boundaries, the single cancellation signal, `agent/status`, and `turn/end` abort attribution. A second `Agent` implementation would reimplement all of it, and those are the parts whose failures surface only under cancellation and resume. The change to `agent-loop` is therefore one branch at the step boundary: with a non-default harness selected, the loop hands the turn to the provider and skips the `ctx.llm` request and the dsh tool pipeline. Because this changes the loop, `docs/architecture.md` is updated in the same change.

**The provider's obligation is the three surface events.** `SurfaceEventType` has exactly three members — `user/message`, `assistant/message`, `tool/result` ([persistence catalog](../../../../docs/persistence-catalog.md)) — and everything else in the log is non-surface. A harness turn is fully projected when the product's own transcript is expressed in those three, so derived history, compaction, and the browser transcript work on a harness turn without knowing a harness produced it.

**Provenance needs no new vocabulary.** `AssistantMessage.source` is `{ kind: 'model', provider, model }`. A Codex turn records `provider: 'codex'` and the resolved model id, which is what distinguishes it from a turn the deployment's own route produced. A reader that wants only dsh-executed work filters on that field; a foreign `tool/result` is identified by the assistant message that called it.

### What dsh sends the product

The deployment's own configuration reaches the product rather than being replaced by the product's defaults, which is what makes a harness turn a dsh turn:

| dsh has | reaches Codex as |
|---|---|
| assembled system prompt — run rules, permissions, `AGENTS.md`, skill index | `developerInstructions` on `thread/start`, with `baseInstructions: null` so the product keeps its own harness prompt underneath |
| `ctx.tools` and the deployment's MCP servers | `[mcp_servers.*]` tables in a managed `CODEX_HOME/config.toml`, one of them a new dsh MCP server |
| workspace and cwd | the thread's `cwd` |
| conversation history | the product's own thread, resumed — not re-sent |

**dsh gains an MCP server.** [`packages/mcp/`](../../../../packages/mcp/README.md) holds only `mcp-client` today: the harness consumes external servers and serves nothing. Giving a product provider access to `ctx.tools` means the reverse direction, so the group gains a server package whose lifetime is the harness turn. This is the piece that makes a Codex turn as capable as a dsh turn instead of a differently-equipped one.

**Sending the prompt and sending the tools are one decision, not two.** The assembled prompt describes dsh's tool catalog. Forwarding it without the tools would misdescribe the session to the model; forwarding the tools without it would leave the deployment's rules unapplied. Either both cross or neither does.

### The managed product home

Codex reads credentials and thread history from `$CODEX_HOME`, so a provider that writes its own `config.toml` must manage that directory rather than point at the user's. holaOS's implementation records what a bare home costs: the auth file must be linked back or the product runs unauthenticated, and the prior run's session files must still exist or `thread/resume` fails. The provider therefore builds a home holding its generated `config.toml` and links `auth.json` and `sessions/` back to the user's own, and starts threads with `persistExtendedHistory: true`.

### Resume is version-sensitive

`thread/resume` on the locally generated schema accepts `threadId` plus `cwd`, `model`, `sandbox`, `approvalPolicy`, `baseInstructions`, and `developerInstructions`. holaOS carries a scar from an earlier build that rejected the instruction fields on resume and silently dropped every resume to a fresh thread, losing cross-turn context. The provider therefore sends only what the schema generated from the installed binary declares, and a resume that falls back to a fresh thread is reported, never swallowed — a persistent resume failure means lost context on every turn, which is invisible unless it is logged.

### Codex item mapping

`codex app-server generate-json-schema` declares 18 `ThreadItem` variants. Every one is accounted for, because an unmapped variant that is silently dropped makes the log claim work did not happen:

| Codex item | dsh events |
|---|---|
| `agentMessage` | `assistant/message`, text block |
| `reasoning` | thinking block on the same `assistant/message` |
| `commandExecution` | `tool/call` + `tool/result` |
| `fileChange` | `tool/call` + `tool/result` |
| `mcpToolCall`, `dynamicToolCall` | `tool/call` + `tool/result`, name kept namespaced |
| `webSearch`, `imageView`, `imageGeneration`, `sleep` | `tool/call` + `tool/result` |
| `plan` | `tool/call` + `tool/result` |
| `userMessage` | dropped — the session appended it before the turn opened |
| `contextCompaction` | log-only; Codex compacted its own context, dsh did not |
| `hookPrompt`, `subAgentActivity`, `collabAgentToolCall`, `enteredReviewMode`, `exitedReviewMode` | log-only |

## Alternatives considered

**A second `Agent` implementation behind `ctx.agents.create()`.** Rejected. It duplicates inbox splices, cancellation convergence, status transitions, and turn attribution — the exact machinery whose defects appear only under cancel and resume.

**A plugin that short-circuits `agent/pre-step`.** Rejected despite needing no loop change. The loop appends exactly one `assistant/message` anchor per successful provider call and records its `sourceEventSeqs`; a plugin appending its own events beside that makes turn and step numbering the product of two writers, and the resulting defects surface only during compaction or resume.

**An `llm/stream` listener that owns the call.** Rejected. It replaces the inference call, after which the loop still dispatches tool calls through the dsh registry — the tools a Codex turn runs are not in it.

**An adapter on `ctx.llm`.** Rejected in the [sibling note](../../implemented/feature/2026-08-17-cli-product-provider-model-selection-and-probes.md) for the nested-loop reason, and this proposal does not revisit it. The harness seam is a different position: it does not claim these products are inference routes.

**Swapping the loop from an agent preset.** Rejected. Presets carry the agent plane; `agent-loop` is host-plane, and a preset row cannot reach it.

**Letting the product run on its own prompt and tools.** Rejected. It is the smaller change and it was this proposal's first draft, but it produces a session whose rules, skills, and tool catalog depend on which harness happens to be selected — the deployment's configuration would apply to some conversations and not others.

**Re-feeding dsh's own history to the product each turn instead of resuming a thread.** Rejected. It makes dsh's compaction authoritative, which is real value, but it re-bills the whole conversation every turn and defeats the product's prompt cache.

## Acceptance criteria

- A session created with `harness: 'codex'` runs a turn end to end and its transcript reconstructs from the session log alone, with no reference to the product's own storage.
- The deployment's assembled system prompt reaches the thread, verified by asking the model a question only that prompt answers.
- A dsh tool the product does not have natively is callable from a harness turn through the dsh MCP server, and its result lands as a `tool/result`.
- Every one of the 18 `ThreadItem` variants reaches either a surface event or a log-only event; a variant the mapping does not know fails loudly rather than being dropped.
- A second turn on the same session resumes the recorded thread rather than starting one, and a resume that falls back to a fresh thread is reported.
- The managed home leaves the user's own product home unmodified, and a turn runs authenticated without the user logging in again.
- Cancelling a harness turn closes it with `turn/end` carrying the `user` abort reason, and the product receives its interrupt.
- A product approval request reaches the deployment's approval capability and its answer reaches the product.
- `assistant/message.usage` carries the turn's disjoint token counts, subtracted as the sibling note established.
- A keyless snapshot replays an assembled harness session through a real runnable example.
- Sessions on the default harness produce byte-identical logs to those produced before this change.
- A new conversation started from the browser can select `codex` and a model it reports, and the resulting session runs on that harness.
- An existing conversation offers no harness switch, and `session.create` is the only place the field is accepted.

## Risks

**Two approval chains meet.** A product tool call is gated by the product's own approval protocol, bridged to `ctx.approvals`. A dsh tool called through the MCP server is gated by that protocol AND by `tools/pre-execute`, which the product cannot see. The provider must not answer the product's approval on the user's behalf to avoid a second prompt; a double prompt is the acceptable outcome and a silently auto-approved one is not.

**dsh's policy plane covers only half a harness turn.** Sandbox, `tools/pre-execute`, and plan mode gate the dsh tool pipeline, which the product's native tools do not enter. A harness turn is therefore constrained by the product's own sandbox for its own tools and by dsh's for the MCP ones. A deployment that relies on dsh's sandbox must not offer a harness it does not trust, and the README says so.

**Two context managers.** The product compacts its own thread and dsh compacts its session; neither sees the other. A long harness session can have the product-side context truncated while dsh's log still holds the full record, so the transcript and what the model actually saw diverge. The `contextCompaction` log-only event is what makes that divergence visible rather than silent.

**The product protocol is not versioned for us.** The mapping and the resume parameter list are generated from a known binary and will drift. The loud-failure rule on unknown variants and the reported resume fallback are what turn drift into visible errors instead of a quietly incomplete transcript.

**A foreign tool result looks like a native one.** Provenance is carried on the enclosing assistant message, not on the result. A consumer that reads `tool/result` alone cannot tell who executed it; if a consumer needs that, the field belongs on `tool/call` and this proposal should be amended before that consumer is built.

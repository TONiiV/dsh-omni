# Agent Note: Turn-runner seam

Status: implemented

English | [中文](2026-08-18-turn-runner-seam.zh.md)

## Problem

Nothing in the harness could answer "who runs this turn?". `ctx.llm` is an inference route; an agent preset composes an agent's prompt and tools but cannot reach the host-plane driver; and [`dsh-agent-loop`](../../../../packages/core/agent-loop/README.md) was the only package containing concrete loop logic, with its model request and tool pipeline welded into the driver. A conversation could therefore not run on a CLI agent product that drives its own tool loop, which is what the [session-harness proposal](../../proposed/architecture/2026-08-18-session-harness-seam.md) set out to make possible.

## Decision

`ctx.turnRunners` ([`packages/core/turn-runner`](../../../../packages/core/turn-runner/README.md)) is a named-runner registry. `AgentOptions.turnRunner` selects one, `AgentLoop` resolves it once at the create/resume funnel every path passes through, and the agent keeps it for its lifetime. `dsh-agent-loop` moves its own step body into `DshTurnRunner` and registers it under the reserved name `dsh`, so the driver's step boundary is one unconditional `runTurn()` call rather than a branch with a privileged default.

The driver keeps everything the proposal listed as too costly to reimplement: the inbox and its splice events, both boundaries, the single cancellation signal, `agent/status`, and `turn/end` abort attribution. A runner answers `completed`, `max-tokens`, or `continue`; every other way a turn ends stays with the driver.

The registry is an optional dependency read through `ctx.get('turnRunners')`. A deployment that offers only the harness loop never composes it and `AgentLoop` uses its built-in runner directly; composing it makes `dsh` a listed, resolvable name. Either way a selected name no provider registered throws at creation, so the default is never a silent fallback.

### One writer for turn and step numbers

This was the hard part. Every surface event a runner appends (`assistant/message`, `tool/result`) and the `tool/call` that pairs with a result carry `turn` and `step` in their data. A runner that appends them itself becomes a second writer of that numbering, and the resulting defects surface only during compaction or resume — the exact reason the proposal rejected a plugin short-circuiting `agent/pre-step`.

The answer is that the driver stays the sole allocator and a runner never types a number. `createTurnEventWriter(session, turn, step)` closes over the open position and exposes three appends whose argument types have the position removed (`Omit<SessionEventMap[...], 'turn' | 'step'>`). The writer also owns the two rules a foreign implementer would otherwise have to rediscover: every anchor and result carries `surfaceOp: 'append'`, and every result cites its call's seq in `sourceEventSeqs`. `dsh-agent-loop`'s tool scheduler was rewritten to take the writer instead of `session, turn, step`, so the harness runner and a foreign one append through the same capability.

`user/message` is deliberately absent from the writer. The driver appends the claimed batch before the step opens, so a product that echoes those prompts back has its echo dropped rather than logged twice — which is also what the proposal's Codex item mapping already prescribed for `userMessage`.

### Naming

The capability is `TurnRunner`, not `SessionHarness`. The product is itself called DeepSeek Harness, so `harness: 'codex'` inside the harness reads as the harness's harness, and [name the role that exists](../../../../docs/cookbook/adding-a-package.md#name-the-role-that-exists) asks for the stable current responsibility. The role is "the thing that runs one step", and the registry key is plural because it owns multiple named members.

## Alternatives considered

**A second `Agent` implementation behind `ctx.agents.create()`.** Rejected, as the proposal already argued: it duplicates inbox splices, cancellation convergence, status transitions, and turn attribution — the machinery whose defects appear only under cancel and resume.

**A plugin short-circuiting `agent/pre-step`.** Rejected. It needs no loop change, but a plugin appending its own events beside the driver's makes turn and step numbering the product of two writers.

**Leaving the harness loop out of the registry and branching on a `undefined` runner.** Rejected. It is a smaller diff, but it makes the default path a special case that no test of the seam exercises, and the picker then cannot list the runner most sessions use.

**Passing `turn` and `step` to runners without a writer.** Rejected. A runner would still be free to append the wrong pair or omit `surfaceOp`, and the citation rule linking a result to its call would live only in prose. Reusing the scheduler's existing private appenders as the writer deleted code rather than adding an abstraction.

**Putting the Service Definition in `dsh-agent`.** Rejected. `dsh-agent` is the agent-plane interface every plugin already depends on, and folding a second registry into it would make the driver's replaceable step body indistinguishable from the `Agent` contract itself. A separate package also gives provider packages one dependency that names exactly what they implement.

**Making the registry a hard injection of `AgentLoop`.** Rejected. Every existing composition and test context would have to load it before an agent could start, for a capability most deployments never select.

## Consequences

The step body is now replaceable per session, which is what a Codex or Claude Code provider needs, and those providers are ordinary registrations in sibling packages. The cost is one more package on the core spine and one more indirection between the driver and its own model request.

The harness policy plane covers only the part of a step the harness executes. Sandbox, `tools/pre-execute`, and plan mode gate the harness tool pipeline, which a runner driving its own product never enters, so a deployment relying on that confinement must not offer a runner it does not trust. A runner that compacts its own thread is likewise invisible to `ctx.compaction`. Both are recorded in the package's limitations.

Provenance rides `AssistantMessage.source`, which names the provider and model that produced the step. A consumer reading a `tool/result` alone still cannot tell which runner executed it; moving that fact onto `tool/call` waits for a consumer that needs it.

Selection is fixed at creation because a runner holding its own conversation thread cannot continue a prefix another runner produced. There is no mid-session switch and no design for one.

## Testing

`packages/core/turn-runner/tests/service.spec.ts` covers registration, duplicate refusal, fiber-scoped removal, resolution failure, and the writer's position stamping. `tests/invariant.spec.ts` covers the companion that rejects a surface event whose position is not the open step and exempts a replacement.

`packages/core/agent-loop/tests/turn-runner.spec.ts` covers selection refusal with and without a registry, a foreign runner receiving the open step and skipping both `ctx.llm` and the tool pipeline, a `continue` outcome opening a second step, and cancellation attribution. Its last case pins the whole durable log of a default tool-calling turn as an inline snapshot **recorded against the loop as it was before this change**, which is the byte-identity evidence: the seam moves no event, no field, and no seq on the default path.

## Related

The [session-harness proposal](../../proposed/architecture/2026-08-18-session-harness-seam.md) stays proposed. This note implements only its seam and default provider; the Codex and Claude Code providers, the dsh MCP server, the managed product home, and the browser picker remain unbuilt, and the proposal's `harness` field name is superseded by `turnRunner` for the reason recorded above.

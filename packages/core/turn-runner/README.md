# @deepseek-ai/dsh-turn-runner

English | [中文](README.zh.md)

The **`TurnRunnerRegistry`** (`ctx.turnRunners`) defines WHO runs one agent step. A runner receives the step the driver opened, produces its content, and appends the session events that step produced; it never decides when a turn opens, when it closes, or what its position numbers are.

This package owns the Service Definition role of the turn-runner capability seam:

| Package | Role |
|---|---|
| `@deepseek-ai/dsh-turn-runner` (this) | Service Definition: the named-runner registry, the request handed to a runner, and the position-bound event writer |
| `@deepseek-ai/dsh-agent-loop` | Service Provider `dsh`: one `ctx.llm` request plus the harness tool pipeline — and the Consumer, whose step boundary calls the selected runner |

A foreign runner (a CLI agent product that runs its own tool loop) is an ordinary registration in a sibling package. That is the position the seam exists for: `ctx.llm` is an inference route and cannot host a product that dispatches its own tools, while an agent preset composes an agent's prompt and tools without reaching the host-plane driver.

Like the compaction seam, this Service Definition names `Session`, `Agent`, and the prompt assembly: a runner's whole contract is "drive this agent's open step", which cannot be stated without them.

## Selection

`AgentOptions.turnRunner` names the runner, defaulting to the reserved `DEFAULT_TURN_RUNNER` (`'dsh'`). `ctx.agents.create()` and `ctx.agents.resume()` resolve it once and the agent keeps that runner for its lifetime, because a runner holding its own conversation thread cannot continue a prefix another runner produced. A name no provider registered is refused at creation rather than falling back to the default.

The registry is optional. A deployment that offers only the harness's own loop never composes this service, and `dsh-agent-loop` then runs its built-in runner directly; selecting any other name in that deployment fails loud with the same refusal.

## Service API (`ctx.turnRunners`)

| Member | Semantics |
|---|---|
| `register(name, runner)` | Register one runner under a unique name. Effect-scoped and HMR safe; a duplicate name throws, and removal blocks later selections without disturbing agents already bound to the runner. |
| `get(name)` | The runner, or `undefined`. |
| `names()` | Registered names in insertion order — what a picker offers before a session exists. |
| `resolve(name)` | The runner, or a throw naming the registered alternatives. This is the point a deployment's misconfiguration surfaces. |

## Running one step

`TurnRunner.runTurn(request)` receives the open `turn` and `step`, the `agent` whose session log is the durable record, the `messages` the driver claimed and already appended as `user/message`, the step's `assembly` (prompt sections plus visible tool schemas), the turn's cancellation `signal`, and a `write` capability bound to that position.

It returns one of three outcomes: `completed` (the model owes nothing further), `max-tokens` (the output cap ended the step), or `continue` (the step produced work whose results the model still has to see, so the driver opens another step). Every other reason a turn ends — rejection, steering, cancellation, plugin failure — stays with the driver.

One registration serves every agent, so per-agent state (a resumed product thread, a per-instance request anchor) belongs in the runner keyed by `request.agent`.

## Turn and step numbers have exactly one writer

The driver allocates `turn` and `step` and appends `turn/start`, `step/start`, `step/end`, and `turn/end`. A runner receives those numbers and must never invent them, because two writers of the same numbering desync compaction, resume, and the transcript in ways that only surface later.

`createTurnEventWriter(session, turn, step)` is how that stays true: the writer closes over the position and exposes the three appends a runner owes, each with the position removed from its argument type.

| Method | Appends |
|---|---|
| `assistantMessage(data, sourceEventSeqs?)` | The step's `assistant/message` completion anchor with `surfaceOp: 'append'`. Exactly one is owed per successful runner call, content-less finishes included. |
| `toolCall(data)` | One log-only `tool/call`, returning the seq its result must cite. |
| `toolResult(data, callSeq)` | The matching `tool/result` with `surfaceOp: 'append'` and `sourceEventSeqs: [callSeq]`. |

`user/message` is deliberately absent from the writer. The driver appends the claimed batch before the step opens, so a runner whose product echoes those prompts back drops the echo instead of logging the same prompt twice. A runner that needs other durable state appends its own log-only events directly; only the three surface events carry rules the writer must enforce.

## Invariant companion

`@deepseek-ai/dsh-turn-runner/invariant` registers the single-position check with `ctx.invariants`: every append-origin `assistant/message` and `tool/result`, and every `tool/call`, must carry the turn and step the log currently has open. A surface replacement is exempt — compaction and result pruning carry the coordinates of the node they shadow, with no step open.

## Model Experience

Indirectly, through the selected runner, which owns the request, the tools, and every token a step spends.

#### KV Cache effect

Independent of this package. Selection is fixed for an agent's lifetime, so no request prefix changes on the seam's account; a runner that drives a foreign product keeps its own cache, which the harness neither shares nor invalidates.

## Known Limitations and Deferred Work

- **The harness policy plane covers only the part of a step it executes** — sandbox, `tools/pre-execute`, and plan mode gate the harness tool pipeline. A runner that dispatches its own tools is constrained only by that product's confinement, so a deployment relying on the harness sandbox must not offer a runner it does not trust.
- **Two context managers, no shared view** — a runner that compacts its own thread does so invisibly to `ctx.compaction`, and the reverse. A long session on such a runner can have the transcript and what the model actually saw diverge.
- **Provenance rides the assistant message** — `AssistantMessage.source` names the provider and model that produced the step, so a consumer reading a `tool/result` alone cannot tell which runner executed it. Moving the fact onto `tool/call` waits for a consumer that needs it.
- **No mid-session switch** — selection is fixed at creation. Offering a switch means deciding how a runner adopts a prefix it did not produce, which no current provider can do.

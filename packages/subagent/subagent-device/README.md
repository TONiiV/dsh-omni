# @deepseek-ai/dsh-subagent-device

English | [中文](README.zh.md)

The model-facing way to send one task to another machine. This provider registers on `ctx.subagents`, so an ordinary [`dsh-tool-subagent`](../tool-subagent/README.md) deployment can delegate a turn to a tailnet worker device instead of a local child. It is the third out-of-process backend beside [`subagent-acp`](../subagent-acp/README.md) and [`subagent-dsh-sdk`](../subagent-dsh-sdk/README.md), differing in where the child lives: not another process, another computer, reached through the [device seam](../../device/device/README.md).

## Refusal before dispatch

Every refusal in the device contract happens before any work leaves this machine. There is no queue, no fallback device, and no task migration, so `start` adjudicates first and only then leases:

| Situation | Code | What the caller is told |
|---|---|---|
| No online device provides the harness | `E_NO_CAPABLE_DEVICE` | The required harness plus every known device, its state, and what it declares. |
| The named device is offline or draining | `E_DEVICE_OFFLINE` | Its state, its last sighting, and what it declares. |
| The named device did not declare the harness | `E_DEVICE_LACKS_HARNESS` | What it *did* declare. |
| The named device is quarantined or revoked | `E_DEVICE_UNAVAILABLE` | Its state, when it changed, and that an operator must clear it — retrying will not help. |
| The device is at its concurrency limit | `E_DEVICE_BUSY` | Raised by the owning device provider's `select`, which owns the live lease count. |

`refuseDispatch(devices, request)` is the exported pure function behind the first four rows. It returns the code, the harness ids the refusal is about, and the sentence — never just a code. A device that declares nothing says so; an empty fleet says so. A refusal reaches the model as a failed tool result, which the tool layer logs, so the model-visible and recorded views stay identical.

Reading a device's declared harnesses goes through `revealReported`: they are the device's own claim, usable for scheduling and diagnostics, never for authorization.

## Lease and settlement

After adjudication, `start` calls `ctx.devices.select` (which may still refuse) and then `startLease`, resolving only once the worker has accepted. The provider folds the worker's streamed events with the seam's canonical `AssistantOutputFold`, so the delegating turn's answer is selected by the same rule as every other backend, and partial output survives cancellation and failure.

The worker's terminal outcome maps into the seam vocabulary as `ok` → `completed`, `cancelled` → `aborted`, and `expired`/`failed` → `error`, so an unclean stop is never reported as success. Post-lease transport failures flatten to `stopReason: 'error'` through `ctx.logger.warn`; the seam contract forbids `result` rejecting.

`dispose()` cancels the lease and returns. Cancellation is fire-and-return by contract — the outcome still arrives through the lease — because a disposing parent must not wait on a machine that may already be gone. A worker that disappears mid-lease is a failure the model is told about; the skeleton never re-dispatches to another device.

### Session identity across the boundary

The worker is a complete runtime with its own sessions, so two id spaces meet at this seam. This package's rule:

- The **lease id is the identity**. It is the only correlation on the wire, and it is also the run id this provider publishes in the parent namespace (`SubagentRun.id`), so one delegation has one identity from the tool call to the worker's report.
- The worker child's own session id arrives inside each forwarded event and is treated as evidence, not identity. It is never adopted, mapped into the parent's id space, or used for routing; events whose lease id is not this lease's are dropped.
- Forwarded events are consumed for output extraction only. They are never appended to the parent session log, so a worker on a different `SESSION_FORMAT_VERSION` cannot break the parent's log — an event shape the parent cannot fold contributes nothing instead of corrupting it.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `providerName` | `device` | Registry name on `ctx.subagents`. |
| `harnessId` | required | Harness a leased device must provide. |
| `deviceId` | absent | Restrict every delegation to one device. |
| `deviceProvider` | absent | Restrict every delegation to one registered device provider. |
| `ttlMs` | `1800000` | Lease lifetime requested; the worker enforces the smaller of this and its own cap. |
| `cwd` | absent | Working directory ON THE WORKER; omitted means the worker's configured default. |

```yaml
- id: subagent-device
  name: '@deepseek-ai/dsh-subagent-device'
  config: { providerName: device, harnessId: dsh, ttlMs: 900000 }
- id: tool-subagent
  name: '@deepseek-ai/dsh-tool-subagent'
  config: { provider: device, toolName: delegate_to_device, maxDepth: 'provider-managed' }
```

Misconfiguration fails at load: an empty `harnessId`, or a `ttlMs` that is not a positive finite number.

The package has no default export. Cordis loader unwrapping would otherwise hide the named `inject` metadata; see [postmortem 0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md).

## Capabilities and context

The provider advertises no start-time capabilities (`outputSchema`/`depthLimit`/`toolFilter`/`persona` all false) and `inheritsParentContext: false`: the child is a fresh runtime on another machine, and the only thing that crosses is the task text. Deployments over this provider set `maxDepth: 'provider-managed'` — the worker owns its own recursion budget.

## Model Experience

### Delegation tool call

#### What the model sees

Through `dsh-tool-subagent`, the model writes one standalone task. It receives the worker's final assistant text, or a refusal that names the failure code, the device, and what that device declares.

#### Token effect

Parent input grows by the folded result or the refusal sentence, retained until compaction. A refusal is bounded by the fleet size, since it lists known devices.

#### KV Cache effect

Append-only; the result follows the reusable request prefix and does not invalidate existing entries.

### Worker-side request

#### What the model sees

The worker's model receives only the task string plus the worker runtime's own composition. No parent conversation crosses the tailnet.

#### Token effect

An independent full context, billed against the worker's own credentials.

#### KV Cache effect

Independent of the parent request cache.

## Known Limitations and Deferred Work

- **No queueing and no migration** — a busy or lost device fails the delegation; the model is told, and nothing is silently retried elsewhere.
- **Text tasks only** — a lease carries one prompt string, so non-text content blocks in the delegation are dropped and an all-non-text prompt fails loud. No file or workspace transfer exists.
- **`E_DEVICE_BUSY` is the device provider's call** — this package cannot pre-check concurrency, because the live lease count is the owning provider's own state.
- **Worker events stay out of the parent log** — the parent records the delegation tool call and result only, so a worker's intermediate steps are not replayable from the parent session.
- **No `cordis.yml`-level regression yet** — refusal and outcome mapping are covered by unit tests; the assembled transcript arrives with the integration round that composes the master and worker halves into a bundle.

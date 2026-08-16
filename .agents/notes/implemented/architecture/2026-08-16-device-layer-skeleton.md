# Agent Note: Devices layer skeleton

Status: implemented

English | [中文](2026-08-16-device-layer-skeleton.zh.md)

## Problem

The harness already runs a whole child runtime out of process: [the TypeScript SDK subagent backend](../feature/2026-07-27-typescript-sdk-and-sdk-subagent-backend.md) drives one over stdio JSON-RPC and folds its events back into the delegating turn. Every such child still runs on the machine that spawned it, so work that needs another operating system, another installed harness binary, or another machine's idle capacity has no path through the product.

Opening that path forces five decisions no existing seam answers: which repository owns the code, what proves a connecting machine is one of ours, which of a machine's self-reported facts may reach an authorization decision, what happens to in-flight work when the master disappears, and how a remote runtime's session identity relates to the parent session log.

## Decision

Cross-machine dispatch is one [capability seam](2026-06-13-capability-seams.md) over four packages, following the multi-provider registry precedent of [the subagent seam](../feature/2026-06-21-subagent-capability-seam.md).

| Package | Role |
|---|---|
| `packages/device/device` | Service Definition: `ctx.devices`, the wire message table, `PROTOCOL_VERSION`, the closed error-code list, the state machine |
| `packages/device/device-tailscale` | Master-side Provider: tailnet listener, whois verification, the registry, enrollment codes |
| `packages/device/device-agent` | Worker-side agent: dial-out, registration, harness probing, lease execution, TTL self-abort |
| `packages/subagent/subagent-device` | Consumer: a `ctx.subagents` provider that turns one delegation into one lease |

A worker dials out to a TCP port the master binds on its own tailnet address, and both ends frame with `JsonRpcLineTransport` from `packages/sdk/protocol/src/transport.ts`. `HarnessClient` is not reused: its spawn, stderr tail, exit-code, and EOF/SIGTERM/SIGKILL ladder (`packages/sdk/client/src/client.ts`) all describe a child process and mean nothing on a socket.

### Landing repository: dsh-omni, not hola-Omni

dsh already ships every piece except one hop. `subagent-dsh-sdk` is a working implementation of "the entire runtime lives elsewhere, driven by JSON-RPC, with events forwarded back into the parent turn". `JsonRpcLineTransport` (`packages/sdk/protocol/src/transport.ts:62`) is medium-agnostic — its constructor takes only a `Readable` and a `Writable` (`transport.ts:70-73`). The single gap is that `packages/sdk/client/src/client.ts:206` hardcodes `spawn`, which is one connection-establishing function, not a protocol.

hola-Omni has no seam to insert a network into. Claiming (`runtime/api-server/src/queue-worker.ts:239`) and the local `child_process.spawn` (`runtime/api-server/src/runner-worker.ts:990`) sit on one synchronous call chain with no serialization point between them, and its state store is process-local `better-sqlite3` with no remote-reachable layer above it.

### Tailscale is the cryptographic root; the allowlist is ours

Traffic can only arrive from a tailnet address after the peer completes the WireGuard/Noise handshake with the corresponding private key, and `StableID` plus the node public key are issued by the control plane. The protocol therefore carries **no nonce, no challenge-response, no mTLS, and no bearer token**: each would re-derive a guarantee the tunnel already provides. `tsStableID` is the sole allowlist key because it survives node-key rotation; `tsNodeKey` is stored as an audit trail and is never a comparison key.

Tailscale does not answer the second question — whether a given node is *our worker*. This tailnet carries no ACL tags and every device belongs to one user, so "same tailnet, same user" would admit the operator's phone and tablet. A StableID allowlist plus a single-use enrollment code closes that gap; the code appears only on the first-enrollment hop and is redeemed before the row is created, so two devices cannot race one code.

The hard evidence that self-reported facts cannot carry this weight is local: the iPhone and the iPad on this tailnet both report `Hostinfo.Hostname` as `localhost`. `displayName` is human-entered and never derived from a reported hostname, and `Hostinfo` is treated as forgeable in its entirety, `OS` included.

### The registry has two halves, isolated by type

`DeviceRecord` (`packages/device/device/src/types.ts`) splits into a master-written `verified` half and a worker-written `reported` half, and only the verified half may reach an authorization, routing, or de-duplication decision. The isolation is a compile-time one:

```ts ignore-check
declare const REPORTED: unique symbol
export type Reported<T> = { readonly [REPORTED]: T }
```

`Reported<T>` is an opaque wrapper, deliberately **not** an intersection: `T & { reported: true }` remains assignable to `T` and would isolate nothing. The stored value is `T` verbatim, so the durable record stays flat JSON, but reading one takes an explicit `revealReported()` call. Every use of an unverifiable value is therefore a greppable declaration rather than a property access nobody notices, which turns "a hostname can be forged" from something a developer must remember into something the compiler refuses.

### A master outage pauses dispatch; it never hands the queue to a worker

A worker claims no new work while the master is unreachable. A lease already running may finish, but its result waits for reconnection and is capped by `leaseTtlMs`: past the TTL the worker aborts the lease, kills the child, records the failure locally, and reports it after reconnecting.

Self-holding would need a cross-machine queue or distributed leases, and neither repository has shared authority to build one on. The cost of the alternative is also asymmetric: a persona worker's output is real side effects on a filesystem and the outside world, and nobody can stop a misbehaving agent during the outage. Letting an in-flight lease run to completion is the reciprocal concession — losing all in-flight work on every master restart is equally unacceptable, and the TTL caps the exposure of a single lease.

### A worker's session id is evidence, never identity

The worker's child runtime mints its own `sessionId` and it rides the wire verbatim inside `SessionEventNotification`, but the master neither adopts nor maps nor routes it. `leaseId` is the only correlation: `subagent-device` drops any event whose `leaseId` does not match, feeds `event.event` to `AssistantOutputFold` for output extraction only, and names the parent-namespace run `SessionId(lease.leaseId)`.

Nothing in these four packages appends to the parent session log. That confines `SESSION_FORMAT_VERSION` compatibility ([mechanism](2026-08-10-session-log-version-mechanism.md)) to each side of the wire separately: an event shape the parent cannot fold contributes nothing, instead of poisoning the parent's log with a record its build refuses to read.

## Contract defects the implementation exposed

These are properties of the contract draft, not implementation slips, and each recurs in any protocol written the same way.

**An adjudication order can make a branch unreachable.** The draft ordered the registration checks with `E_CAPABILITY_INVALID` last, after both the authorize and the enroll branches, under a "first match ends the decision" rule — and those two branches are exhaustive, so the capability check could never run. `decideRegistration` (`packages/device/device/src/state.ts`) validates the declaration before them instead. An ordered decision list needs its unreachability checked when it is written, not when a reviewer replays it.

**An error code needs a carrier declared with it.** `JsonRpcLineTransport` error frames carry a numeric `code` and a `message` and nothing else — `writeError` (`packages/sdk/protocol/src/transport.ts:255`) emits no `data` member. The contract named device error codes without saying how one crosses the wire, so the Provider invented a fixed `CODE: detail` message prefix (`registrationErrorMessage`), while the Service Definition's own module JSDoc still tells readers to route on `code` and never parse `message`. A cross-package wire format must be fixed in the Service Definition; left to a Provider to invent on the spot, the chain breaks at the far end, and here it did — the worker never parses the prefix (see Consequences).

**A session event needs a session to be appended to.** `device/state-changed` and `device/capability-retracted` are declared in `SessionEventMap` but never emitted, because a device's connection, timeout, and drain all happen outside any session and the Provider holds no `Session`. The repository's "model-visible ⟺ logged" rule is not violated — device state never enters a model request, and the refusal text that does reach the model is logged by the tool layer as a tool result — but the two declarations are speculative until a Consumer that owns a Session emits them.

## Alternatives considered

**Land the layer in hola-Omni.** hola owns the queue and the persona UI, so the work looks closer to home there. It has no boundary a network can be inserted at: claiming and local spawn share one call chain, the state store is process-local SQLite with nothing above it, no event stream flows back from a runner, and there is no device concept at all. The one thing worth taking from it — the `findOnPath()` probe semantics, including `PATHEXT` on Windows — is a function, and it is ported into `packages/device/device-agent/src/probe.ts`.

**Build a device authentication handshake.** A nonce challenge, mTLS, or a bearer token per device would make the protocol self-standing. Every one of them re-proves peer possession of a private key that the WireGuard handshake has already proven, and the ones that add secrets add rotation, revocation, and storage. Tailnet Lock is not enabled, so the residual risk is that the trust root is the Tailscale account itself; the allowlist keeps non-worker devices out and does not survive a compromised control plane, and that limit is documented rather than papered over.

**Use ACL tags for role trust.** `tag:worker` is the idiomatic Tailscale answer to "is this node a worker". Applying tags needs tailnet admin rights and this tailnet has none configured, so the allowlist is the lower-cost equivalent and does not depend on network state the deployment may not control.

**Model reported fields as an intersection.** `T & { readonly reported: true }` reads more naturally than an opaque wrapper and needs no reveal function. It is assignable to `T`, so a reported hostname would flow into a verified comparison silently — exactly the failure the split exists to prevent.

**Reuse `HarnessClient` for the socket.** It already owns a JSON-RPC session against a harness. Its `start()` also owns spawn, stderr tailing, exit codes, and a signal-escalation dispose ladder, none of which has a meaning on a socket; only `JsonRpcLineTransport` and the protocol message types are reused.

**Let a worker hold its own queue during an outage.** This is what keeps a fleet productive when the master restarts. It needs a shared authority that does not exist, and it lets an unsupervised agent keep claiming work with real side effects.

**Kill running leases the moment the connection drops.** Simplest to reason about, and it makes every master restart destroy all in-flight work. The TTL caps the risk of the opposite choice at one lease's lifetime.

**Re-dispatch a lost lease to another device.** Automatic failover is what a scheduler would do. It requires the task to be idempotent or rollback-able, and a persona worker's output is neither; the skeleton fails the delegation and says which device and lease were lost.

**Map the worker's session id into the parent session.** A single id space would let the parent replay the child's transcript. It would also bind the parent log's format to whatever event shapes the child runtime emits, and make every child runtime version a compatibility input to `SESSION_FORMAT_VERSION`.

## Testing

Eight spec files cover the pure functions and two in-memory classes: the protocol message table, the state table, `EnrollmentCodes`, `DeviceRegistry`, `LeaseTable`, `WhoisResolver`, the harness probe, and the Consumer's pre-dispatch refusal.

They do not cover the connection layer. `packages/device/device-tailscale/src/listener.ts`, both plugin entry points, and `DeviceSubagentProvider.start` have zero tests, so the two ends have never exchanged a message over a socket in CI, and the per-file 100% coverage gate fails on this tree. No `cordis.yml` anywhere in the repository names these four packages, so the Loader has never assembled them together.

## Consequences

- **The skeleton cannot complete one real cross-machine dispatch.** Three blockers are each sufficient on their own, and they are stated here so the next change starts from them rather than rediscovering them.
- **No product surface issues an enrollment code.** `issueEnrollmentCode()` (`packages/device/device-tailscale/src/listener.ts:287`) has zero production callers, `DeviceProvider` does not declare it, and `ctx.devices` does not expose it. An unenrolled node is refused with `E_DEVICE_NOT_ENROLLED` and no row is created, so no first worker can be admitted with the shipped code.
- **The four packages have never been assembled by the Loader.** `packages/examples/device-demo`, `examples/device-agent`, and `scripts/snapshots/device-dispatch` do not exist, so there is no runnable example bundle, no leaf configuration, and no keyless snapshot of a dispatch transcript.
- **The connection layer is untested**, as recorded above.
- **Quarantine is permanent, and rejection leaks an internal error.** `DEVICE_TRANSITIONS` (`packages/device/device/src/state.ts`) gives `quarantined` only `manual-clear` and `manual-revoke`; `register-accepted` and `handshake-rejected` are absent, so a quarantined device that reconnects makes `applyDeviceTransition` throw `E_ILLEGAL_TRANSITION` before the intended `E_CAPABILITY_INVALID` can be sent. `manual-clear`, `manual-revoke`, `manual-repair`, and `undrain` all have zero production callers, so nothing can lift a quarantine.
- **A worker redials a permanent refusal forever.** It never parses the `CODE: detail` prefix, so `E_DEVICE_NOT_ENROLLED`, `E_DEVICE_REVOKED`, `E_DEVICE_IDENTITY_CHANGED`, and `E_PROTOCOL_VERSION` are indistinguishable from a transient fault and the backoff loop never stops. The operator sees no instruction to enroll, and the master repeats whois lookup and adjudication on every attempt.
- **Lease failure detail does not reach the model.** The Consumer reads only `end.outcome`; `end.error.code` and `end.error.message` are dropped, so a model sees `stopReason: 'error'` and cannot tell whether to retry, choose another device, or ask a human.
- **`draining` is unreachable.** The worker only sends `goodbye{shutdown}`, and no master-side drain command exists, so three transitions and the master's drain branch cannot be entered.
- **The `device/` package group is undocumented.** It is absent from the hierarchy table in `packages/README.md` and from the repository layout in the root `AGENTS.md`.
- **What the split bought.** The verified/reported halves make an unverifiable value a visible call site; `leaseId`-only correlation keeps the parent log independent of the worker runtime's event vocabulary; and refusing to queue, migrate, or re-dispatch keeps every failure a named error the operator can act on rather than a silent retry on another machine.

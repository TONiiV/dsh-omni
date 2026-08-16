# dsh-device

English | [中文](README.zh.md)

Service Definition for the device capability seam (`ctx.devices`): a named-provider registry over worker machines, the wire protocol they speak, the device record, the lifecycle state machine, and every error code. Providers and consumers live in separate packages; this one contributes no transport, no persistence, and no tunables.

## The seam

```ts
import type { Context } from '@deepseek-ai/cordis'
import type { DeviceLeaseSpec, DeviceProvider } from '@deepseek-ai/dsh-device'

declare const ctx: Context
declare const provider: DeviceProvider
declare const spec: DeviceLeaseSpec

const disposer = ctx.devices.registerProvider(provider)   // effect-scoped, HMR safe
const selection = ctx.devices.select({ requiredHarness: 'claude-code' })
const lease = await ctx.devices.startLease(selection, spec)
```

Selection and dispatch are separate calls because every refusal in this design happens *before* work is sent. There is no queue, no fallback device, and no migration: a device that is offline, quarantined, revoked, at its concurrency limit, or without the required harness produces a typed failure the consumer relays to the model. Silently retrying elsewhere would duplicate real side effects on a second machine.

## Two-half device record

`DeviceRecord.verified` is written only by the master, from the Tailscale control plane or its own observations. `DeviceRecord.reported` is everything the worker claims about itself, and every field of it is typed `Reported<T>` — a wrapper that is erased at runtime (the durable row stays flat JSON) but is deliberately **not** assignable to `T`.

```ts ignore-check
decideRegistration({ identity: { tsStableID: reported.reportedAgentVersion, ... } })
//                                            ^ does not compile
```

Reading a claim takes an explicit `revealReported`, so every use of unverifiable data is a greppable call site rather than a property access nobody notices. Hostnames are the concrete reason: an iPhone and an iPad on the same tailnet both report `localhost`, so a match on hostname would silently pair the wrong device.

Busy/idle is not a field. It is a function of the active lease count and `concurrencyLimit`; storing it would only let it drift from the lease table.

## Lifecycle

`DEVICE_TRANSITIONS` is data, not branching code, because three packages read the same lifecycle and a transition that exists in one package's `if` chain but not another's is the failure this layer cannot afford. `applyDeviceTransition` is the only way to move a device, and it throws `E_ILLEGAL_TRANSITION` on any pair absent from the table.

There is no automatic path out of `quarantined` or `revoked`. Both states mean a human must look, and re-enrolling a revoked node needs a fresh pairing code.

## Registration adjudication

`decideRegistration` returns an admission or a refusal plus the lifecycle trigger it implies, so the master cannot apply a transition the table forbids. It takes the control-plane identity and the worker's payload as separate parameters: only the former may decide admission.

Capability validation runs *before* the two admitting branches. Ordered after them it would be unreachable, and an allowlisted device could then push a malformed declaration through unchecked. Declarations are validated whole — a bad entry fails the registration rather than being skipped.

## Protocol

`PROTOCOL_VERSION` is exact-match: a version difference ends the handshake. `DeviceRequestMap` and `DeviceNotificationMap` are closed object types rather than the SDK's merge-extensible interfaces, because a plugin adding a method would be a protocol change, not an extension; `DEVICE_MESSAGE_DIRECTIONS` is a total `Record` over the method union, so an added message fails compilation until its direction is stated.

Steps 0 and 1 of the handshake carry no message and must not gain one: the TCP connect must originate inside `TAILNET_IPV4_CIDR` or `TAILNET_IPV6_PREFIX`, and the master then resolves that peer address through `tailscale whois`. The whole trust model rests on the peer address being one WireGuard already authenticated, so no message may stand in for either step. `session.event` reuses the SDK's payload verbatim and adds only the lease correlation.

## Model Experience

### Refused or lost dispatch

#### What the model sees

This package registers no tool and contributes no prompt text, so its only model-visible vocabulary is the `DeviceErrorCode` a dispatch consumer relays as a failed tool result — `E_NO_CAPABLE_DEVICE`, `E_DEVICE_OFFLINE`, `E_DEVICE_LACKS_HARNESS`, `E_DEVICE_UNAVAILABLE`, or `E_DEVICE_BUSY`. The seam's records, states, wire methods, and its two session events (`device/state-changed`, `device/capability-retracted`) never enter a model request; the events are required-on-read log records because device state gates what may be delegated, so a replayed log must reproduce it.

#### Token effect

None on its own. A relayed code costs one short failure string per refused or lost dispatch, retained in the parent context until compaction.

#### KV Cache effect

Append-only; a failure result follows the reusable request prefix and invalidates no existing entries.

## Known Limitations and Deferred Work

- **`DeviceRuntime.select` is untested.** Its provider-fanout behaviour has no suite of its own yet; only the protocol and lifecycle modules are covered.
- **No lease queue, no re-dispatch, no capability re-probe timer.** `E_DEVICE_BUSY` fails immediately, a lost worker fails its lease outright, and capabilities refresh only on registration or an explicit request. Each needs real load data before a policy is worth choosing.

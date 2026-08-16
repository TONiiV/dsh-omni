# @deepseek-ai/dsh-device-tailscale

English | [中文](README.zh.md)

The master-side Service Provider for the [device seam](../device/README.md). It binds one TCP listener to a tailnet address, identifies every peer through the Tailscale control plane, admits it by a StableID allowlist or a one-time pairing code, and persists the result to an atomically replaced registry file. The worker-side agent and the model-facing dispatch consumer are separate packages.

## How trust is established

The protocol has no nonce, no challenge-response, no mTLS, and no bearer token, because each would re-derive something WireGuard already guarantees. Traffic can only reach the master from a tailnet address if the peer completed the WireGuard handshake with the private key behind that address, so the address *is* the cryptographic evidence.

Two steps therefore carry no message at all:

1. **The connect itself.** A peer outside `100.64.0.0/10` or `fd7a:115c:a1e0::/48` is destroyed before a byte is read. The ranges come from the Service Definition's `TAILNET_IPV4_CIDR` and `TAILNET_IPV6_PREFIX`, checked with Node's own `net.BlockList`.
2. **The whois lookup.** The master asks the local Tailscale daemon who owns that address and reads `Node.StableID`, `Node.Key`, `Node.Name`, and `UserProfile.LoginName`.

Nothing derived from `Node.Hostinfo` is read. `OS` and `Hostname` are device self-reports the control plane never checks — on the recorded tailnet an iPhone and an iPad both call themselves `localhost`. What Tailscale cannot answer is whether a node is *supposed* to be a worker: every device on that tailnet belongs to one user and carries no ACL tag, so a phone satisfies "same tailnet, same account" exactly as well as a worker does. That is what the StableID allowlist is for, and the pairing code exists only to put a StableID on it once.

## Whois caching

One `tailscale` child process per inbound socket is the wrong behavior precisely when it hurts most: a master restart makes every worker reconnect at once. Answers are therefore cached per peer address, and concurrent lookups of one address share a single call.

Entries expire on `whoisCacheTtlMs` and are otherwise kept. A tailnet address is assigned by the control plane and stays with its node for that node's lifetime, so the only way a cached answer goes stale is a node being deleted and its address later reassigned — an operator action, bounded by the TTL. Nothing a peer sends can refresh or extend an entry. A registration refused with `E_DEVICE_IDENTITY_CHANGED` evicts the entry immediately, so an operator who fixes a device's Tailscale account does not have to wait the TTL out.

## Framing

Each accepted socket is wrapped in the SDK's `JsonRpcLineTransport`, whose constructor takes only a `Readable` and a `Writable`. The SDK's `HarnessClient` is deliberately **not** reused: it fuses `spawn`, a stderr tail, an exit code, and an EOF→SIGTERM→SIGKILL dispose ladder onto the transport, and none of those exist for a socket whose peer is another machine.

Workers dial in; the master never dials out. Workers sit behind NAT, and the master needs exactly one listening port on its own Tailscale address — which is also the address `whois` can answer for.

The framing layer's error object carries a JSON-RPC numeric `code` and a `message`, with no `data`. A refused registration therefore returns its contract code inside the message under a fixed `CODE: detail` prefix (`registrationErrorMessage`), and the worker routes on that prefix.

## Registration

`adjudicateRegistration` is the decision, separated from the socket so it is reachable without one. It calls the Service Definition's `decideRegistration` — protocol version, revocation, account change, capability validity, then admission by allowlist or by code — and commits whatever the decision implies. Lifecycle moves go through `applyDeviceTransition` and the table, never through local branching.

An unknown node that is refused leaves **no** registry row, so a stranger cannot make the master remember it by connecting repeatedly. A refusal that quarantines an enrolled node commits that quarantine before the error is written, and only an operator clears it.

A worker that dials in again before the master noticed the old socket die has its stale connection retired first, so the lifecycle sees `offline → ready` rather than a second entry into `ready`. For the same reason, loading the registry brings rows left in `ready` or `draining` by a stopped master back to `offline`: a persisted state no connection backs would otherwise refuse every reconnect.

## Registry file

The file is `{ formatVersion, devices[] }`, replaced with `writeFileAtomic` at mode `0600` in a `0700` directory. A reader sees either the previous or the next complete allowlist. Loading is a durable boundary and is checked rather than cast: unreadable JSON, another `formatVersion`, a missing `devices` array, or a row without a usable `deviceId`, `tsStableID`, `tsUserLogin`, or `state` fails loud naming the row, because degrading to an empty allowlist would refuse every enrolled device.

Heartbeat arrival times are the exception. `lastSeenAt` changes far more often than anything else and decides no admission, so it is updated in memory and committed with the next state change rather than driving a file write per heartbeat; a master that stops abruptly loses only the last `lastSeenAt`, and the device is offline on the next boot regardless.

One master owns one registry file: this provider holds the whole allowlist in memory, so a second writer against the same path would overwrite rather than merge.

## Selection

`select` adjudicates before any wire message is sent, and never queues or re-dispatches. Refusals follow the seam's contract: `E_NO_CAPABLE_DEVICE` (with the full device inventory), `E_DEVICE_OFFLINE` (with `lastSeenAt` and the current state), `E_DEVICE_LACKS_HARNESS` (listing what the device does have), `E_DEVICE_UNAVAILABLE` (stating that an operator must act and that retrying will not help), and `E_DEVICE_BUSY` (with the lease count and the limit).

A worker that reports `E_HARNESS_MISSING` for a lease has that harness removed from its accepted set immediately; it comes back only at the next registration or capability refresh.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `providerName` | `tailscale` | Registry name on `ctx.devices`. |
| `listenAddress` | required | Tailnet address to bind. Rejected at load if outside Tailscale's ranges. |
| `listenPort` | required | Port to bind on that address. |
| `registryPath` | required | Registry file holding the allowlist and every device record. |
| `whoisTransport` | `cli` | `cli` shells out to `tailscale whois --json`; `local-api` speaks HTTP over the daemon's Unix socket. |
| `whoisCommand` | `tailscale` | The executable used by the `cli` transport. |
| `whoisLocalApiSocket` | — | The daemon socket; required by, and only used by, the `local-api` transport. |
| `whoisTimeoutMs` | `5000` | Bound on one whois lookup. |
| `whoisCacheTtlMs` | `300000` | How long one address-to-node answer stays cached. |
| `heartbeatIntervalMs` | `15000` | Interval required between worker heartbeats. |
| `missTolerance` | `3` | Missed heartbeats tolerated before the device is treated as offline. |
| `leaseTtlMs` | `1800000` | Master's cap on lease lifetime; the worker enforces the smaller of this and its own. |
| `enrollmentCodeTtlMs` | `900000` | How long an issued pairing code stays usable. |
| `defaultConcurrencyLimit` | `1` | Concurrent leases a freshly enrolled device is allowed. |
| `dispatchableHarnesses` | `[]` | Harness ids this master will dispatch; empty accepts everything a device declares. |

```yaml
- id: device-tailscale
  name: '@deepseek-ai/dsh-device-tailscale'
  config:
    listenAddress: 100.107.200.24
    listenPort: 7717
    registryPath: ./.dsh/devices/registry.json
    dispatchableHarnesses: [claude-code, codex]
```

`local-api` without `whoisLocalApiSocket`, and a `listenAddress` outside the tailnet, both fail at load. The second is not a mistake worth discovering at the first connection: this listener admits only tailnet peers, so binding it elsewhere would publish the port to whatever else can reach that interface.

The package has no default export. Cordis loader unwrapping would otherwise hide the named `inject` metadata; see [postmortem 0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md).

## Model Experience

### Refused selection

#### What the model sees

This package registers no tool and no prompt, so the model reaches devices only through the dispatch consumer over `ctx.devices`, which relays this provider's refusal message verbatim as a failed tool result — for example `No online device provides harness "claude-code". Known devices: win-box (offline, has: codex)`. The text names devices, states, and harness ids only; no address, socket, or registry-file vocabulary reaches the model.

#### Token effect

One short failure string per refused dispatch, retained in the parent context until compaction.

#### KV Cache effect

Append-only; a refusal follows the reusable request prefix and invalidates no existing entries.

## Known Limitations and Deferred Work

- **Pairing codes do not survive a restart** — they are held in memory. This fails in the safe direction (issue another), but an operator who restarts the master between issuing a code and the worker's first connection must reissue it.
- **A lost lease is reported as `failed`, not `lost`** — the seam's `DeviceLease.ended` resolves with `DeviceLeaseEndParams`, whose `outcome` union has no `lost` member even though the master's record vocabulary does. A worker that disconnects mid-lease settles as `failed` with `E_DEVICE_OFFLINE`.
- **State changes are not logged as session events here** — the seam defines `device/state-changed` and `device/capability-retracted` in `SessionEventMap`, but a device connects, times out, and drains outside any session, and this provider holds none. The retraction *action* happens here; logging both events needs a session-owning consumer.
- **`resumeLeases` is accepted and ignored** — a worker may report leases that finished while the master was unreachable, but redelivering their results needs the worker-side agent, which lands separately.
- **One registry file per master** — no shared or multi-writer store; a second master must use its own path.
- **No operator surface** — display names, concurrency overrides, revocation, quarantine clearing, and pairing-code issuance exist as code (`issueEnrollmentCode`, the registry's transitions) but have no command or UI yet.

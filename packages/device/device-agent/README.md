# @deepseek-ai/dsh-device-agent

English | [中文](README.zh.md)

The worker half of the [Devices layer](../device/README.md). Mounted in an ordinary DeepSeek Harness runtime, it turns that machine into a device a master can dispatch to: it dials OUT to the master's tailnet address, declares the harnesses it can actually find, heartbeats, and runs leases while streaming their session events back. The master-side Service Provider and the model-facing Consumer ([`subagent-device`](../../subagent/subagent-device/README.md)) are separate packages; this one is not a Cordis service and exposes nothing to the model.

The worker dials out because workers sit behind NAT and the master only has to listen on one tailnet port — which is also the address the master runs `whois` against. Trust is established there, not here: this package sends no token, nonce, or credential, because WireGuard already authenticated the connection.

## Connection lifecycle

`apply` owns exactly one outbound connection for the plugin's lifetime and reconnects with exponential backoff (`reconnectInitialDelayMs` doubling to `reconnectMaxDelayMs`, reset on a successful registration). The socket carries the SDK's newline-delimited JSON-RPC transport; the SDK's `HarnessClient` is deliberately NOT reused, since its spawn, stderr tail, exit code, and signal ladder mean nothing to a socket.

After connecting, the agent waits `handshakeTimeoutMs` for `device.hello`. A protocol-version mismatch is a deployment error, not a transient fault: the agent logs both versions, closes, and stops reconnecting instead of looping against a master that will refuse every registration. Otherwise it probes, sends `device.register` with `resumeLeases` naming every terminal report it is still holding, delivers those reports, and starts heartbeating every `min(heartbeatIntervalMs, master's interval)`.

Losing the master does not stop running leases. They keep going, bounded only by their TTL, and their terminal reports are held until the next registration delivers them. A worker never claims new work while the master is unreachable — there is no local queue.

Disposal stops every lease, sends `device.goodbye`, and closes.

## Capability probing

`probeHarnesses` walks the Config `harnesses` inventory with `which` semantics: split `PATH` on the platform separator, try each `PATHEXT` suffix on Windows, require a regular file, and additionally require the execute bit off Windows. A harness that is absent is simply not declared. `versionArgs`, when present, runs the found executable once under `probeTimeoutMs` and takes the first stdout line verbatim — no semver parsing, no compatibility judgement, and a failed read is `null`, not an error.

The inventory is Config data, never a table in this package. Probing runs before registration and again on `device.capabilities.refresh`; nothing runs on a timer.

## Leases

A lease launches the probed harness as a child harness runtime through the [SDK client](../../sdk/client/README.md) and forwards its `session.event` notifications to the master with the lease id attached. The lifetime it gets is `min(master's ttlMs, leaseTtlMs)`, enforced by this worker whether or not the master is reachable — an unsupervised agent with real side effects is the failure this bound exists for.

Every lease reports exactly one `device.lease.end`. A cancelled or expired lease keeps that outcome even if its executor also fails while unwinding. An executor rejection carrying a `code` keeps it (a harness that will not launch reports `E_HARNESS_MISSING`, which is what makes the master retract the declaration); anything else reports `E_LEASE_FAILED`.

### Session identity across the boundary

The worker is a complete runtime with its own sessions, so two id spaces meet here. This package's rule:

- The child runtime started for a lease mints its own session id. It is forwarded inside the `session.event` payload as evidence, and it is never adopted as an identity by anything on the master side.
- The **lease id is the only correlation on the wire**. Every forwarded event carries it, and the master's consumer routes, folds, and settles by it alone.
- The parent-side run id for a delegation is that same lease id (see [`subagent-device`](../../subagent/subagent-device/README.md)), so one delegation has one identity from the tool call to the worker's report.
- Nothing renumbers or rewrites the events themselves, so `SESSION_FORMAT_VERSION` compatibility stays a question between the worker runtime and its own log — the master consumes the events as opaque payloads and never appends them to the parent log.

## Credentials

The master sends a prompt, never a key. A lease child's environment is the [`dsh-subprocess`](../../subprocess/README.md) seam's `scrubbedParentEnv()` base with this worker's own per-harness `env` merged on top — the same shape as [`subagent-dsh-sdk`](../../subagent/subagent-dsh-sdk/README.md). This package reads no credential of its own and persists nothing.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `masterHost` | required | Master's tailnet address to dial. |
| `masterPort` | required | Master's listening port. |
| `agentVersion` | required | This agent's version string, reported at registration. |
| `enrollmentCode` | absent | One-time pairing code, needed only until this node is enrolled. |
| `suggestedConcurrency` | `1` | Concurrency hint; the master's own limit wins. |
| `harnesses` | `[]` | Inventory of `{ id, binary?, versionArgs?, args?, env? }` to probe and launch. |
| `probeTimeoutMs` | `5000` | Bound on one harness version read. |
| `handshakeTimeoutMs` | `10000` | Bound on `device.hello` after the socket opens. |
| `heartbeatIntervalMs` | `15000` | This worker's heartbeat period; the master's wins when shorter. |
| `reconnectInitialDelayMs` | `1000` | First reconnect delay. |
| `reconnectMaxDelayMs` | `60000` | Ceiling the delay doubles up to. |
| `leaseTtlMs` | `1800000` | This worker's maximum lease lifetime; the smaller of this and the master's wins. |
| `cwd` | required | Working directory for lease children. |
| `provider` | `deepseek-official` | Provider route a lease child initializes with. |
| `model` | `deepseek-v4-flash` | Model a lease child initializes with. |
| `shutdownTimeoutMs` | `1000` | Bound on a lease child's `shutdown` exchange. |
| `disposeEofGraceMs` | `6000` | Grace after stdin EOF before termination. |
| `disposeGraceMs` | `3000` | Exit-confirmation grace after termination. |

```yaml
- id: device-agent
  name: '@deepseek-ai/dsh-device-agent'
  config:
    masterHost: 100.64.0.1
    masterPort: 7777
    agentVersion: 0.1.0
    cwd: /Users/worker/projects
    harnesses:
      - id: dsh
        binary: dsh
        versionArgs: ['--version']
        env:
          DEEPSEEK_API_KEY: !!js process.env.DEEPSEEK_API_KEY
```

Misconfiguration fails at load: a duplicate or empty harness id, and any timing bound that is not a positive finite number.

The package has no default export. Cordis loader unwrapping would otherwise hide the named `inject` metadata; see [postmortem 0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md).

## Model Experience

### Worker-side model request

#### What the model sees

The leased child runtime's model receives the master's `task` string as its user message plus that runtime's own system prompt, tools, and fresh session. No parent conversation, no master state, and no other lease's content ever reaches it.

#### Token effect

The lease child pays for an independent full context. Those tokens are billed against the worker's own credentials and never enter the master's context.

#### KV Cache effect

Independent of the master. Each lease child can reuse only prefixes identical under its own provider, model, and composition.

### Master-side visibility

#### What the model sees

Nothing from this package directly. Forwarded events become model-visible only through the master's Consumer, which folds them into one tool result that the tool layer logs.

#### Token effect

None on the worker side; the master's growth is that single folded result.

#### KV Cache effect

None on the worker side.

## Known Limitations and Deferred Work

- **A lease child must speak the harness SDK protocol** — a plain CLI harness (`claude`, `codex`) can be probed and declared, but launching it as a lease child needs a wrapper that serves the SDK JSON-RPC runtime.
- **No local queue** — a device that is unreachable or at its limit refuses; leases are never buffered, retried, or migrated to another device.
- **A lease whose executor never unwinds after abort never reports** — the TTL fires and the child is torn down, but the terminal report waits for the executor to settle.
- **No scheduled re-probing** — capabilities refresh at registration and on the master's explicit request only.
- **No `cordis.yml`-level regression yet** — the connection is covered by unit tests over the lease table and probe; the assembled worker/master transcript arrives with the integration round that composes both halves into a bundle.

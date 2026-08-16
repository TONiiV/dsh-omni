# device/ — device capability family

English | [中文](README.zh.md)

This family lets one master harness delegate work to worker machines reachable on the same Tailscale tailnet. Cryptographic peer identity comes from Tailscale; which peers are *this* deployment's workers is an allowlist the master keeps itself.

| Package | Role | ctx key |
|---|---|---|
| [`device/`](device/README.md) | Defines the wire protocol, the device record, the lifecycle, and provider registration | `ctx.devices` |

Planned siblings, not yet written: a master-side provider (tailnet listener, `tailscale whois` verification, registry persistence, one-time pairing codes) and a worker-side agent (dial out, capability probe, lease execution) with a `ctx.subagents` provider that makes device delegation model-visible.

## Trust model

A tailnet peer has already completed a WireGuard handshake with its own private key before any byte reaches the master, so the protocol adds no nonce, challenge-response, mTLS, or bearer token: those would re-prove what the tunnel already proved. What Tailscale does **not** answer is whether a given node is a worker rather than the operator's phone, so the master keeps an allowlist keyed on the control-plane `StableID` — the one identifier that survives node-key rotation and that a node cannot choose for itself. A one-time pairing code appears exactly once, at first enrolment.

Everything a worker says about itself is held separately and typed so it cannot be mistaken for evidence. Reported hostnames really are worthless: an iPhone and an iPad on the same tailnet both report `localhost`.

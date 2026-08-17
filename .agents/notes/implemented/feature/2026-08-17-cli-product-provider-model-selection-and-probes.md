# Agent Note: CLI product provider model selection and probes

Status: implemented

English | [中文](2026-08-17-cli-product-provider-model-selection-and-probes.zh.md)

## Problem

`subagent-codex` and `subagent-claude-code` already delegate to the real Codex and Claude Code products, but a deployment could not choose which model a child ran, could not find out which models an installation offers, could not tell an unauthenticated CLI from a working one without starting a delegation, and never learned what a child spent. Both READMEs recorded these as Known Limitations: the plugins did "not install Codex, select a model, create `CODEX_HOME`, log in, or probe a version", and usage stayed "product-local". A configuration surface therefore had no way to offer these products the way it offers LLM routes, where `llm.discoverModels` has run end to end since the seam was built.

The obvious-looking alternative — wrapping the two CLIs as `ctx.llm` adapters so the existing LLM configuration path serves them — does not work: both binaries run their own tool loop, so an adapter would either lose tool calling entirely or nest a second agent whose work the session log cannot reconstruct, violating **model-visible ⟺ logged**.

## Decision

**The capability lives on the subagent seam, not the LLM seam.** These products own their loop; that is what makes them subagent providers rather than inference routes. `SubagentProvider` gains two optional methods, `listModels` and `checkConnection`, following the `prepareContinuable` precedent where **method presence IS the capability**. `SubagentRuntime` exposes `listProviderModels()` and `checkProviderConnection()`, and `packages/host/apiproxy` mirrors them as `subagent.discoverModels` and `subagent.testProvider` — the same Service Definition → RPC → client path `llm.discoverModels` already proved.

**A missing catalogue is an answer; an unverifiable provider is not.** `listProviderModels` returns empty for a registered provider without the capability, because "this product publishes no catalogue" is a normal state a surface renders as hand-entry. `checkProviderConnection` throws instead, because a surface that offers a check must never report health it did not measure. Both providers likewise report a turn that completed without output as a failure — that is exactly what an installed but unauthenticated CLI produces.

**Both RPC methods are loopback-pinned.** They are more privileged than `llm.discoverModels`: they make the host spawn a local product process under its own account, and every probe spends that account's tokens. An anonymous LAN caller holding them would have both a process-start primitive and a way to burn the operator's quota.

**Codex reads a real catalogue; Claude Code probes for one.** `codex app-server` answers `model/list` under the handshake this package already sends — no `experimentalApi` capability — and `ThreadStartParams.model` is the documented model lever, confirmed against `codex app-server generate-json-schema` rather than inferred: the app-server accepts an unrecognized model id silently, so "no error" was not evidence. Claude Code publishes no catalogue at all, so its `listModels` runs one minimal turn per configured candidate and reads the resolved id and capacities back from the SDK result's per-model accounting, keeping only what the account can actually serve. The configured list is therefore both the candidate set and the bound on what a refresh spends.

**Usage crosses the seam with disjoint counts.** `SubagentResult` gains an optional `usage`, and `settleRunResult` gains `collectUsage` so a cancelled or failed run still reports what it already spent. The two products disagree about nesting and the difference was measured, not assumed: two real Codex turns on 0.147.0 both satisfied `totalTokens === inputTokens + outputTokens` while `cachedInputTokens` was a large non-zero subset, so Codex's cache reads are subtracted out; Anthropic already separates uncached input from cache reads and creation, so those pass through unchanged.

## Alternatives considered

**Wrap the CLIs as `ctx.llm` adapters.** Rejected for the nested-loop reason above. It would have inherited `llm-retry`, `token-meter`, and any future base-failover list for free, which is a real loss, but only by making the child's tool calls unreconstructable from the session log.

**Add a new `dsh-harness-cli` package.** Rejected once the existing providers were read: they already do the work, and their own Known Limitations named exactly the gaps this note closes. Building beside them would have duplicated the lifecycle, teardown, and approval handling both packages already own.

**Reuse `model-discovery-failed` for the subagent path.** Rejected because that code's details name a settings namespace and an endpoint, neither of which a product provider has. Two provider-scoped codes were added instead.

**Read the models from each CLI's own config files.** Rejected on measurement: `~/.claude.json`'s `modelAccessCache` was empty on a working installation, and the Codex side exposes only a few unrelated keys. Both are private formats that would break without notice.

**Cache or rate-limit the probes in these packages.** Deferred. A refresh is operator-initiated, and a cache whose entries expire on account changes the harness cannot observe would report stale entitlements. Both READMEs record the cost under Known Limitations instead.

## Consequences

A deployment can now pin `model` on either provider, offer a Refresh that reports what the account can really serve, and offer a Test whose failing verdict distinguishes a missing product from an unauthenticated one. Parent sessions receive child token usage for the first time, on success, cancellation, and failure alike.

The probes are honest but not free: every Claude Code refresh costs one turn per configured candidate, run serially, and every connection check costs one turn on either provider. Nothing here caches, so a surface that polls would bill the operator repeatedly — the pinning of both methods to loopback limits who can do that, not how often.

Wiring these into `token-meter` and the OTel `gen_ai.*` conventions is deliberately not part of this change; the usage now crosses the seam, which is the prerequisite. Chunk-level throughput (TTFT, tokens per second) remains unavailable from either product without timestamping their event streams, though Claude Code's result message already carries a per-run `ttft_ms`.

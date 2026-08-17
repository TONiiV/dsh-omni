# @deepseek-ai/dsh-client-ui-settings-subagents

English | [中文](README.zh.md)

Subagents settings section: the products this deployment can delegate a task to, each with the two read-only probes the subagent domain exposes. One row per registered provider, showing whether the child inherits the parent conversation and offering only the actions that provider declares.

The section is **read-only**. A provider's model comes from its Host configuration (`subagent-codex` and `subagent-claude-code` each take a `model` field), so nothing here stages a draft, writes settings, or carries a revision — there is no conflict to resolve because there is no write.

## Loopback only

`subagent.providers` is ordinary metadata and is not pinned, but both probes are: they make the Host spawn a local product process under its own account, and each spends that account's tokens. A remote client could therefore list providers and act on none of them, so the nav row is registered only on a loopback connection rather than rendering buttons the Host will refuse.

## The two actions

**Refresh models** calls `subagent.discoverModels`. What that costs depends on the product: one whose app-server publishes a catalogue answers for free, while one that publishes none can only answer by **running a real task for each candidate its Host configuration lists**. The section cannot tell which it is — the roster reports whether a provider can be asked, not how it will answer — so both go behind the same confirmation, whose copy names the unit of cost rather than inventing a task count.

**Test connection** calls `subagent.testProvider` and always costs one real task. Its verdict renders the provider's own text verbatim, because that text is what distinguishes a missing product from an unauthenticated one; re-wording it would discard the only diagnostic the operator has. A product that ran and failed is a verdict and lands as one; only an unprobeable or unknown provider produces an error, which is reported as a failure rather than as health.

A row offers no control its provider did not declare, and says why instead of showing a disabled button with no explanation.

## What a result means

An empty model list is not the same as an unread one. A row that has never been refreshed shows nothing; a row whose refresh returned zero models says so, because on a probing provider that is the meaningful answer — this account can serve none of the configured candidates. Capacities appear only when the provider disclosed them.

Per-row results are discarded on every roster reload. A roster that changed because a provider was mounted or unmounted invalidates the verdicts describing the old one, and a stale green check is worse than none.

## Model Experience

None, as the section renders a browser configuration UI; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **Roster changes are not pushed** — there is no forwarded event for a provider being mounted or unmounted at run time, so the list refreshes on reconnect or reload rather than live. Acceptable while providers are composition facts; polling was rejected because it would repeatedly re-read a roster that almost never changes.
- **No result caching** — every Refresh and Test re-runs the probe and re-bills. Caching was deferred deliberately: entitlement changes on the product account are invisible to the harness, so a cache would report stale results as current ([Agent Note](../../../.agents/notes/implemented/feature/2026-08-17-cli-product-provider-model-selection-and-probes.md)).
- **The confirmation states no task count** — a refresh on a probing provider runs one task per configured candidate, but the roster does not carry how many that is, so the copy names the unit of cost instead of a number.
- **Reading only** — the model a provider uses is set in its Host configuration. Editing it from this page needs those packages to install a settings namespace and support live re-registration, neither of which exists yet.

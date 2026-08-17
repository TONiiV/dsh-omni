# Agent Note: Subagent provider settings section

Status: implemented

English | [中文](2026-08-17-subagent-provider-settings-section.zh.md)

## Problem

The [CLI product provider probes](2026-08-17-cli-product-provider-model-selection-and-probes.md) reached the RPC layer and stopped there. `subagent.discoverModels` and `subagent.testProvider` existed, and nothing in the browser called either, so an operator could not see which products this deployment can delegate to, whether any of them actually runs, or what models one serves.

Two things blocked a page from being written at all. `ctx.subagents.list()` had no RPC — `subagent.list` is the child catalog, not the provider roster — so a surface could not enumerate what to render. And neither provider package installs a settings namespace, so nothing on a page could write a provider's model even if it displayed one.

## Decision

**Add the roster, not the settings plane.** `subagent.providers` returns each registered provider with its capability flags. That is the whole Host addition: making the two provider packages settings-aware would need a namespace, live re-registration, and conflict handling on each, which is a larger change than the surface it would unblock. The section is therefore read-only, and a provider's model stays in its Host configuration — which the sibling change already made configurable.

**The roster is unprivileged; the section is loopback-only.** `subagent.providers` carries names and capability flags, spawns nothing, and discloses no endpoint or credential state, so it stays unpinned for the same reason `llm.providers` does. Both probes remain pinned, which is why the nav row registers only on a loopback connection: a remote client could list providers and act on none of them, and a page of buttons the Host will refuse is worse than no page.

**Capability flags drive the controls.** A row renders only the actions its provider declares and says why the others are missing, rather than showing a disabled control with no explanation. The service already distinguishes these cases — discovery answers empty for a provider without the capability while a check throws — and the flags let the surface make the same distinction before it acts.

**A billed action confirms; a free one does not.** This started as "confirm both probes", which the running UI immediately showed to be wrong: the Codex refresh warned that it would run a task per candidate when Codex publishes a real catalogue and the read costs nothing. So `SubagentProvider` gained `modelDiscovery?: 'catalogue' | 'probe'`, surfaced on the roster, and only a `probe` refresh opens the dialog. Warning about a cost that does not exist is not the safe default — it teaches the user to dismiss the warning that does. An absent declaration still reads as `probe`, because over-warning once is better than silently billing.

## Alternatives considered

**Extend `ui-settings-models` instead of adding a package.** Rejected: that page joins three wire domains to configure inference routes and is already large. Delegation targets are a different concept with a different plane, and folding them in would have made one page own two unrelated configuration models.

**Report discovery cost as a boolean (`billed`).** Rejected in favour of naming the mechanism. `catalogue` and `probe` say why the cost differs, which the copy needs anyway, and leave room for a third answer without re-meaning a flag.

**State the task count in the refresh confirmation.** Rejected because the roster does not carry how many candidates a provider's Host configuration lists, and inventing a number is worse than naming the unit of cost.

**Poll the roster.** Rejected. There is no forwarded event for a provider mounting at run time, and providers are composition facts that change on restart; a reconnect-scoped reload is enough and a poll would re-read a roster that almost never changes.

## Consequences

Settings gains a Subagents row between Models and Plugins. On a loopback client it lists every registered provider, reads Codex's real catalogue for free, and runs a real connection check whose verdict shows the product's own text — which is what distinguishes a missing product from an unauthenticated one.

Nothing here caches, so each Refresh and Test re-bills. That was deliberate in the sibling note (entitlement changes on the product account are invisible to the harness, so a cache would report stale results as current) and it means a surface that polled would charge the operator repeatedly. The confirmation and the loopback pin limit who can do that and whether it happens by accident, not how often a determined user can.

A provider mounted at run time appears only after a reconnect or reload. Editing a provider's model from this page remains out of reach until the two packages install settings namespaces and support live re-registration.

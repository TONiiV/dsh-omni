/**
 * Subagents settings surface, browser half — one section listing the products
 * this deployment can delegate to, with the two read-only probes the subagent
 * domain exposes.
 *
 * The section is loopback-only. `subagent.providers` is ordinary metadata, but
 * both probes are pinned at the Host because they spawn a local product process
 * and spend its account, so a remote client that could list providers still
 * could not act on any of them. Registering the nav row only where the actions
 * work keeps the page from offering buttons the Host will refuse.
 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the settings shell's SlotMap merge (the 'settings.section' entry).
// Cross-plugin collaboration goes through the service, never a value import
// (client bundle purity gate).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
// Type-only: the ctx.remote Context merge and the forwarded-event key face.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { SubagentsSection } from './SubagentsSection.tsx'
import type { SubagentsSectionInjected } from './SubagentsSection.tsx'
import { refreshSubagentsIfLoaded, SubagentsStore } from './subagents-store.ts'
import { en, zh, type SubagentsKey } from './locales.ts'

export type { SubagentsSectionInjected, SubagentsSectionProps } from './SubagentsSection.tsx'
export type {
  SubagentCheckResult, SubagentModelRow, SubagentProviderRow, SubagentsState,
} from './subagents-store.ts'
export { refreshSubagentsIfLoaded, SubagentsStore } from './subagents-store.ts'
export type { SubagentsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Subagents section copy. */
    'settings.subagents': SubagentsKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'settings.subagents'

/** Required services (cordis fiber inject). */
export const inject = ['slots', 'locale', 'connection', 'remote']

/**
 * Mount the Subagents settings section on a loopback client.
 * @param ctx - the browser plugin context.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-settings-subagents: section dictionaries')

  const connection = ctx.get('connection') as ConnectionHandle
  if (!connection.isLoopback) return

  const controller = new SubagentsStore(connection.api)
  const useSnapshot = bindSnapshotSelector(controller.store)
  const injected = (): SubagentsSectionInjected => ({ controller, useSnapshot, t })

  // A reconnect may have reached a different Host, which invalidates every
  // verdict on the page; `load()` discards them rather than carrying them
  // forward. There is no forwarded event for a roster change, so a provider
  // mounted at run time is picked up on the next reconnect or reload rather
  // than pushed — acceptable while providers are composition facts, and
  // recorded as a limitation rather than papered over with polling.
  ctx.effect(
    () => ctx.on('connection/reset', () => { refreshSubagentsIfLoaded(controller) }),
    'ui-settings-subagents: roster invalidations',
  )

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'subagents',
    // Between Models (10) and Plugins (15): configuring what the agent can
    // delegate to sits beside configuring what it can think with.
    order: 12,
    label: () => t('nav'),
    locale: NS,
    inject: injected,
  }, SubagentsSection))
}

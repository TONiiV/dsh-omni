/**
 * Browser-safe subagent domain contract. Persisted transcript reads never
 * activate an Agent, while continuable prompts route through the exact live
 * direct parent into the child's Agent inbox.
 */

import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DiscoveredModelView } from './llm.ts'
import type { RpcRequest, RpcResponse } from './rpc.ts'
import type { HistoryEntry, SessionProjectionsBlock } from './sessions.ts'

/** Complete durable direct-child catalog row. */
export type SubagentListEntry =
  | {
    kind: 'child'
    id: SessionId
    /** Whether the child Agent driver is running at the Host sampling boundary. */
    activity: 'running' | 'inactive'
    /** Whether a direct descendant has durable `origin: 'subagent'`. */
    hasChildren: boolean
  } & (
    | {
      mode: 'one-shot'
      label?: string
    }
    | {
      mode: 'continuable'
      label: string
    }
  )
  | {
    kind: 'diagnostic'
    id: SessionId
    reason: 'corrupt' | 'unsupported' | 'unavailable'
  }

/** Inbox identity returned once the continuation accepts one human message. */
export interface SubagentPromptReceipt {
  messageId: MessageId
}

/** Uniform acknowledgement that one interrupt request was admitted. */
export interface SubagentInterruptReceipt {
  accepted: true
}

/** Durable parent/child address that selects subagent transport in the client. */
export type SubagentAddress =
  & {
    parentSessionId: SessionId
    childSessionId: SessionId
  }
  & (
    | { mode: 'one-shot' }
    | { mode: 'continuable' }
  )

/** Complete direct-child catalog plus the delivery-time parent availability hint. */
export interface SubagentCatalog {
  entries: SubagentListEntry[]
  parentAvailable: boolean
}

/** Subagent-domain unary methods. */
export interface SubagentsApi {
  /**
   * Lists direct session-backed children without loading either side. Parent
   * availability is a hint; continuable prompt performs the authoritative
   * check.
   */
  list(
    request: RpcRequest<{ parentSessionId: SessionId }>,
    signal?: AbortSignal,
  ): Promise<RpcResponse<SubagentCatalog>>

  /**
   * Reads one healthy catalog child's transcript — the in-memory snapshot of
   * a live child, the persisted log of a cold one — with ordinary
   * message-aligned pagination and render intents, without Agent activation.
   */
  history(
    request: RpcRequest<SubagentAddress & { beforeSeq?: number; maxMessages?: number }>,
    signal?: AbortSignal,
  ): Promise<RpcResponse<{
    events: HistoryEntry[]
    hasMore: boolean
    projections?: SessionProjectionsBlock
  }>>

  /**
   * Delivers human content to a continuable child through the exact live
   * parent's continuation owner. Success identifies the message accepted by
   * the child's FIFO inbox; later execution is independent of this request.
   * Optional browser-zone provenance is validated and logged on that message.
   */
  prompt(
    request: RpcRequest<
      Extract<SubagentAddress, { mode: 'continuable' }> & {
        content: ContentBlock[]
        /** Optional browser zone sampled for this exact human prompt. */
        clientTimeZone?: string
      }
    >,
    signal: AbortSignal,
  ): Promise<RpcResponse<SubagentPromptReceipt>>

  /**
   * Interrupts a live continuable child's current turn under the address's
   * durable direct-parent authority, without requiring a live parent Agent,
   * consulting the catalog, or resuming anything. Fire-and-return: `accepted`
   * acknowledges the admitted cancel signal, not target quiescence, so the
   * child may remain visibly running briefly. Unclaimed queued follow-ups are
   * kept and parked; an absent, idle, or already-completed target is likewise
   * `accepted`.
   */
  interrupt(
    request: RpcRequest<Extract<SubagentAddress, { mode: 'continuable' }>>,
  ): Promise<RpcResponse<SubagentInterruptReceipt>>

  /**
   * Lists the registered subagent providers in registration order.
   *
   * This is the provider roster, not {@link list}'s child catalog: it answers
   * "what can this deployment delegate to", which a configuration surface needs
   * before it can offer either action below. Carrying only names and capability
   * flags, it spawns nothing and discloses no endpoint or credential state, so
   * it stays unprivileged for the same reason `llm.providers` does.
   */
  providers(
    request: RpcRequest<Record<string, never>>,
  ): Promise<RpcResponse<{ providers: SubagentProviderView[] }>>

  /**
   * Reads the models one registered subagent provider can currently serve.
   *
   * Unlike the child-scoped methods above, this addresses the provider itself
   * and starts no delegation. A provider whose product publishes no catalogue
   * answers empty, which a configuration surface renders as hand-entry rather
   * than an error. Nothing is written: the reply is candidates, and only a
   * later `settings.mutate` decides what a provider uses.
   *
   * Reading a catalogue may cost the provider's account real tokens — a
   * product without a listing endpoint can only answer by probing — so this is
   * an operator-initiated refresh, not something to poll.
   */
  discoverModels(
    request: RpcRequest<{ provider: string }>,
    signal?: AbortSignal,
  ): Promise<RpcResponse<{ models: DiscoveredModelView[] }>>

  /**
   * Proves one registered subagent provider can run a real turn right now.
   *
   * The check runs a throwaway task in a scratch workspace with no tools or
   * MCP servers wired in, so a verdict separates "this product runs and is
   * authenticated" from workspace integration. A product failure is reported
   * as `ok: false` with detail rather than as an RPC error; only an unknown
   * provider, or one that cannot be probed at all, fails the call — reporting
   * an unverifiable provider as healthy is the one answer a surface must never
   * show. Costs one small turn against the provider's account.
   */
  testProvider(
    request: RpcRequest<{ provider: string }>,
    signal?: AbortSignal,
  ): Promise<RpcResponse<SubagentProviderCheckView>>
}

/** Wire view of one registered subagent provider. */
export interface SubagentProviderView {
  /** Registry name passed to the two provider-scoped methods. */
  provider: string
  /** Whether the child sees the parent's completed-turn prefix. */
  inheritsParentContext: boolean
  /**
   * Whether this provider implements model discovery. False means its product
   * publishes no catalogue, so a surface offers hand-entry instead of a
   * refresh — not that discovery failed.
   */
  canListModels: boolean
  /**
   * Whether this provider can be probed. False means a surface must offer no
   * check at all rather than one that cannot produce a verdict.
   */
  canCheckConnection: boolean
  /**
   * How a model read answers: `catalogue` costs nothing, `probe` runs one real
   * task per configured candidate. `none` when the provider cannot list at all.
   *
   * A surface needs this to warn honestly — a free catalogue read and a billed
   * one are indistinguishable from {@link canListModels} alone, and warning
   * about a cost that does not exist trains the user to dismiss the warning.
   */
  modelDiscovery: 'catalogue' | 'probe' | 'none'
}

/** Wire view of one {@link SubagentsApi.testProvider} verdict. */
export interface SubagentProviderCheckView {
  /** Whether the child ran and produced output. */
  ok: boolean
  /** Operator-facing outcome: an output excerpt when `ok`, the failure otherwise. */
  detail: string
  /** Wall-clock duration of the probe. */
  durationMs: number
}

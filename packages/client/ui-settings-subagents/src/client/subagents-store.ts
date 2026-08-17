/**
 * State owner for the Subagents settings section.
 *
 * Three read-only operations over the subagent domain: the provider roster, a
 * per-provider catalogue read, and a per-provider connection check. Nothing
 * here writes — a provider's model still comes from its Host configuration —
 * so the section holds no draft and needs no revision or conflict handling.
 *
 * Both per-provider operations can cost the deployment's own account real
 * tokens, so each runs only on an explicit gesture and at most once at a time
 * per provider.
 */

import type { IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'

/** One discovered model as the section renders it. */
export interface SubagentModelRow {
  /** Model id the provider accepts. */
  id: string
  /** Display name when the provider supplied one. */
  name?: string
  /** Maximum combined request and response context, when disclosed. */
  contextWindow?: number
  /** Maximum output tokens, when disclosed. */
  maxTokens?: number
}

/** The last connection check for one provider. */
export interface SubagentCheckResult {
  /** Whether the child ran and produced output. */
  ok: boolean
  /** The provider's own outcome text; rendered verbatim, never re-worded. */
  detail: string
  /** Wall-clock duration of the probe. */
  durationMs: number
}

/** Everything the section shows for one provider row. */
export interface SubagentProviderRow {
  /** Registry name, and the row's stable React key. */
  provider: string
  /** Whether the child sees the parent's completed-turn prefix. */
  inheritsParentContext: boolean
  /** Whether a refresh action may be offered at all. */
  canListModels: boolean
  /** Whether a check action may be offered at all. */
  canCheckConnection: boolean
  /**
   * How a refresh answers. `catalogue` is free and needs no confirmation;
   * `probe` bills one task per configured candidate and does.
   */
  modelDiscovery: 'catalogue' | 'probe' | 'none'
  /** True while this row's catalogue read is in flight. */
  refreshing: boolean
  /** True while this row's connection check is in flight. */
  checking: boolean
  /**
   * The last catalogue read, or null when none has run. An empty ARRAY is a
   * different answer from null: it means the provider was asked and reported
   * nothing, which the section says out loud rather than rendering as blank.
   */
  models: SubagentModelRow[] | null
  /** The last check verdict, or null when none has run. */
  check: SubagentCheckResult | null
  /** Last operation failure for this row; cleared when its next one starts. */
  error: string | null
}

/** Browser state of the Subagents section. */
export interface SubagentsState {
  /** Roster-loading phase; `unavailable` means the roster read itself failed. */
  status: 'idle' | 'loading' | 'ready' | 'unavailable'
  /** One row per registered provider, in registration order. */
  rows: SubagentProviderRow[]
  /** Roster-level diagnostic; per-row failures live on their own row. */
  error: string | null
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Reads the subagent provider roster and runs its two per-provider probes. */
export class SubagentsStore {
  /** uSES-safe state source shared by the section. */
  readonly store: SnapshotStore<SubagentsState> = createSnapshotStore<SubagentsState>({
    status: 'idle', rows: [], error: null,
  })

  private generation = 0

  /**
   * @param api - the subagent wire face that lists providers and probes them.
   */
  constructor(private readonly api: Pick<IApiClient, 'subagents'>) {}

  /**
   * Load the provider roster, discarding whatever the previous load reported.
   *
   * Per-row results are NOT carried across a reload: a roster that changed
   * because a provider was mounted or unmounted invalidates the verdicts that
   * described the old one, and a stale green check is worse than none.
   * @returns after the latest roster response updates the store.
   */
  async load(): Promise<void> {
    const generation = ++this.generation
    this.store.update((state) => {
      state.status = 'loading'
      state.error = null
    })
    try {
      const { result } = await this.api.subagents.providers({})
      if (generation !== this.generation) return
      if (!result.ok) {
        this.store.update((state) => {
          state.status = 'unavailable'
          state.rows = []
          state.error = result.error.message
        })
        return
      }
      const rows = result.value.providers.map((entry): SubagentProviderRow => ({
        provider: entry.provider,
        inheritsParentContext: entry.inheritsParentContext,
        canListModels: entry.canListModels,
        canCheckConnection: entry.canCheckConnection,
        modelDiscovery: entry.modelDiscovery,
        refreshing: false,
        checking: false,
        models: null,
        check: null,
        error: null,
      }))
      this.store.update((state) => {
        state.status = 'ready'
        state.rows = rows
        state.error = null
      })
    } catch (error) {
      if (generation !== this.generation) return
      this.store.update((state) => {
        state.status = 'unavailable'
        state.rows = []
        state.error = messageOf(error)
      })
    }
  }

  /**
   * Read one provider's model catalogue.
   *
   * A provider whose product has no listing endpoint answers by RUNNING one
   * turn per configured candidate, so this is billed work behind an explicit
   * gesture. Concurrent gestures on the same row collapse behind the in-flight
   * read rather than queueing a second charge.
   * @param provider - the row to refresh.
   * @returns after the read settles, or immediately when the row cannot be refreshed.
   */
  async refresh(provider: string): Promise<void> {
    const row = this.rowOf(provider)
    if (row === undefined || !row.canListModels || row.refreshing) return
    this.patch(provider, (target) => {
      target.refreshing = true
      target.error = null
    })
    try {
      const { result } = await this.api.subagents.discoverModels({ provider })
      this.patch(provider, (target) => {
        if (result.ok) target.models = result.value.models.map(model => ({ ...model }))
        else target.error = result.error.message
      })
    } catch (error) {
      this.patch(provider, (target) => { target.error = messageOf(error) })
    } finally {
      this.patch(provider, (target) => { target.refreshing = false })
    }
  }

  /**
   * Probe one provider's connection.
   *
   * A product that ran and failed is a verdict (`ok: false`) and lands on the
   * row as one; only an unprobeable or unknown provider produces an RPC error,
   * which is reported as a failure rather than as a verdict, because a surface
   * must never show health it did not measure.
   * @param provider - the row to check.
   * @returns after the probe settles, or immediately when the row cannot be checked.
   */
  async check(provider: string): Promise<void> {
    const row = this.rowOf(provider)
    if (row === undefined || !row.canCheckConnection || row.checking) return
    this.patch(provider, (target) => {
      target.checking = true
      target.error = null
      target.check = null
    })
    try {
      const { result } = await this.api.subagents.testProvider({ provider })
      this.patch(provider, (target) => {
        if (result.ok) target.check = { ...result.value }
        else target.error = result.error.message
      })
    } catch (error) {
      this.patch(provider, (target) => { target.error = messageOf(error) })
    } finally {
      this.patch(provider, (target) => { target.checking = false })
    }
  }

  private rowOf(provider: string): SubagentProviderRow | undefined {
    return this.store.getSnapshot().rows.find(row => row.provider === provider)
  }

  /**
   * Apply one change to a single row. A row the latest roster no longer carries
   * is skipped, so a response that outlived its provider cannot resurrect it.
   */
  private patch(provider: string, mutate: (row: SubagentProviderRow) => void): void {
    this.store.update((state) => {
      const current = state.rows.find(row => row.provider === provider)
      if (current === undefined) return
      const next = { ...current }
      mutate(next)
      state.rows = state.rows.map(row => (row.provider === provider ? next : row))
    })
  }
}

/**
 * Reload the roster after reconnect only when a surface has already requested it.
 * @param controller - the section's state owner.
 */
export function refreshSubagentsIfLoaded(controller: SubagentsStore | undefined): void {
  if (controller === undefined || controller.store.getSnapshot().status === 'idle') return
  void controller.load()
}

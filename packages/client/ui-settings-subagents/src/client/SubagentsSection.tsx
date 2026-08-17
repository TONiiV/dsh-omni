/**
 * The Subagents settings section: one row per registered subagent provider,
 * each offering only the actions its provider declares.
 *
 * The section is read-only. A provider's model comes from its Host
 * configuration, so nothing here stages a draft or writes settings; the two
 * actions read, and both are gated behind a confirmation because each spends
 * the deployment's own product account.
 */

import { useCallback, useState, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-web-react'
import type {
  SubagentProviderRow, SubagentsState, SubagentsStore,
} from './subagents-store.ts'
import type { en } from './locales.ts'
import styles from './SubagentsSection.module.css'

/**
 * Injected dependencies of {@link SubagentsSection} (slot `inject`).
 *
 * The controller is required, not optional: both actions this section exists
 * for are loopback-pinned at the Host, so the section is registered only where
 * they can actually run. A remote client gets no Subagents nav row rather than
 * one whose every button is refused.
 */
export interface SubagentsSectionInjected {
  /** The section's state owner. */
  controller: SubagentsStore
  /** uSES subscription hook bound to the store. */
  useSnapshot: SnapshotSelectorHook<SubagentsState>
  /** Section copy. */
  t: (key: keyof typeof en, params?: Record<string, unknown>) => string
}

/**
 * Props delivered by the slot outlet: the inject face spread flat (the
 * renderer erases the share boundary at the render call).
 */
export type SubagentsSectionProps = Partial<SubagentsSectionInjected>

/** An action the user asked for, and whether it must be confirmed first. */
interface PendingAction {
  readonly kind: 'refresh' | 'check'
  readonly provider: string
  /**
   * Whether running it spends the product account. Only a billed action opens
   * the dialog: confirming a free catalogue read would state a cost that does
   * not exist, which teaches the user to dismiss the warning that does.
   */
  readonly billed: boolean
}

/** A capacity rendered only when the provider disclosed one. */
function Capacity({ label, value }: { label: string; value: number | undefined }): ReactNode {
  if (value === undefined) return null
  return <span className={styles['capacity']}>{`${label} ${value.toLocaleString()}`}</span>
}

/** One provider row: identity, its declared actions, and whatever they last reported. */
function ProviderRow({ row, t, onAct }: {
  row: SubagentProviderRow
  t: SubagentsSectionInjected['t']
  onAct: (action: PendingAction) => void
}): ReactNode {
  return (
    <li className={styles['row']}>
      <div className={styles['rowHead']}>
        <span className={styles['provider']}>{row.provider}</span>
        <span className={styles['context']}>
          {row.inheritsParentContext ? t('inheritsContext') : t('isolatedContext')}
        </span>
      </div>

      <div className={styles['actions']}>
        {row.canListModels
          ? (
            <Button
              variant="outline"
              disabled={row.refreshing}
              onClick={() => { onAct({ kind: 'refresh', provider: row.provider, billed: row.modelDiscovery === 'probe' }) }}
            >
              {row.refreshing ? t('refreshing') : t('refresh')}
            </Button>
          )
          : <span className={styles['unsupported']}>{t('refreshUnsupported')}</span>}
        {row.canCheckConnection
          ? (
            <Button
              variant="outline"
              disabled={row.checking}
              onClick={() => { onAct({ kind: 'check', provider: row.provider, billed: true }) }}
            >
              {row.checking ? t('testing') : t('test')}
            </Button>
          )
          : <span className={styles['unsupported']}>{t('testUnsupported')}</span>}
      </div>

      {row.check !== null
        ? (
          <p className={row.check.ok ? styles['verdictOk'] : styles['verdictFail']}>
            <strong>{row.check.ok ? t('testPassed') : t('testFailed')}</strong>
            {' — '}
            {/* The provider's own text, verbatim: it is what distinguishes a
                  missing product from an unauthenticated one. */}
            {row.check.detail}
            {' '}
            <span className={styles['duration']}>{t('testDuration', { ms: row.check.durationMs })}</span>
          </p>
        )
        : null}

      {row.models !== null
        ? (
          row.models.length === 0
          // Asked and told nothing — a different state from never asked,
          // and the one that means "this account can serve none of them".
            ? <p className={styles['note']}>{t('modelsEmpty')}</p>
            : (
              <div className={styles['models']}>
                <h4 className={styles['modelsHeading']}>{t('modelsHeading')}</h4>
                <ul className={styles['modelList']}>
                  {row.models.map(model => (
                    <li key={model.id} className={styles['model']}>
                      <code className={styles['modelId']}>{model.id}</code>
                      {model.name !== undefined ? <span className={styles['modelName']}>{model.name}</span> : null}
                      <Capacity label={t('contextWindow')} value={model.contextWindow} />
                      <Capacity label={t('maxTokens')} value={model.maxTokens} />
                    </li>
                  ))}
                </ul>
              </div>
            )
        )
        : null}

      {row.error !== null ? <p className={styles['error']}>{row.error}</p> : null}
    </li>
  )
}

/**
 * Render the Subagents settings section.
 * @param props - the inject face, spread flat by the slot outlet.
 * @returns the section element, or null before injection is complete.
 */
export function SubagentsSection(props: SubagentsSectionProps): ReactNode {
  const { controller, useSnapshot, t } = props
  if (controller === undefined || useSnapshot === undefined || t === undefined) return null
  return <Loaded injected={{ controller, useSnapshot, t }} />
}

function Loaded({ injected }: { injected: SubagentsSectionInjected }): ReactNode {
  const { controller, t } = injected
  const state = injected.useSnapshot(snapshot => snapshot)
  const [pending, setPending] = useState<PendingAction | null>(null)

  // First paint requests the roster; `load()` moves off `idle` before it
  // awaits, so a re-render during the request does not start a second one.
  if (state.status === 'idle') void controller.load()

  const run = useCallback((action: PendingAction) => {
    void (action.kind === 'refresh'
      ? controller.refresh(action.provider)
      : controller.check(action.provider))
  }, [controller])

  const request = useCallback((action: PendingAction) => {
    if (action.billed) setPending(action)
    else run(action)
  }, [run])

  const confirm = useCallback(() => {
    if (pending === null) return
    setPending(null)
    run(pending)
  }, [pending, run])

  const close = useCallback(() => { setPending(null) }, [])

  return (
    <section className={styles['section']}>
      <p className={styles['intro']}>{t('intro')}</p>

      {state.status === 'loading' ? <p className={styles['note']}>{t('loading')}</p> : null}
      {state.status === 'unavailable'
        ? (
          <p className={styles['error']}>
            {t('unavailable')}
            {state.error !== null ? ` ${state.error}` : ''}
          </p>
        )
        : null}
      {state.status === 'ready' && state.rows.length === 0
        ? <p className={styles['note']}>{t('empty')}</p>
        : null}

      <ul className={styles['rows']}>
        {state.rows.map(row => (
          <ProviderRow key={row.provider} row={row} t={t} onAct={request} />
        ))}
      </ul>

      <Modal
        open={pending !== null}
        onClose={close}
        title={pending === null
          ? ''
          : t(pending.kind === 'refresh' ? 'confirmRefreshTitle' : 'confirmTestTitle', { provider: pending.provider })}
        closeLabel={t('confirmClose')}
        description={pending === null
          ? ''
          : t(pending.kind === 'refresh' ? 'confirmRefreshBody' : 'confirmTestBody', { provider: pending.provider })}
        footer={(
          <>
            <Button variant="outline" onClick={close}>{t('confirmCancel')}</Button>
            <Button variant="outline" onClick={confirm}>{t('confirmRun')}</Button>
          </>
        )}
      >
        {null}
      </Modal>
    </section>
  )
}

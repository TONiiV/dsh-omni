/**
 * Package-owned single-position invariant for runner-appended step events.
 * @module @deepseek-ai/dsh-turn-runner/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantFailure, InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

const PACKAGE_NAME = '@deepseek-ai/dsh-turn-runner'

/** Cordis companion plugin name. */
export const name = 'turn-runner-invariant'
/** Services required before the companion can register. */
export const inject = ['invariants']

/** The step position a driver opened and has not yet closed. */
interface OpenStep {
  turn: number
  step: number
}

/** Install the step-position contribution into its child registration fiber. */
const install: InvariantInstaller = (ctx: Context, fail: InvariantFailure) => {
  const openStep = new WeakMap<Session, OpenStep>()
  const check = (
    session: Session,
    event: SessionEvent<'assistant/message' | 'tool/call' | 'tool/result'>,
  ): void => {
    const open = openStep.get(session)
    if (open === undefined) {
      fail(`"${event.type}" appended outside an open step in session "${String(session.id)}"`)
      return
    }
    if (event.data.turn !== open.turn || event.data.step !== open.step) {
      fail(
        `"${event.type}" carries turn ${event.data.turn} step ${event.data.step}`
        + ` while turn ${open.turn} step ${open.step} is open in session "${String(session.id)}"`,
      )
    }
  }
  // Checked before the log accepts the candidate, so a mismatched position is
  // refused instead of being reported after it became durable.
  ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    switch (event.type) {
      case 'tool/call':
        check(session, event)
        return
      case 'assistant/message':
      case 'tool/result':
        // A replacement carries the coordinates of the node it shadows, which
        // a later compaction or pruning pass writes with no step open.
        if (event.surfaceOp !== 'append') return
        check(session, event)
        return
      default:
        // Merge-extensible union: every other event type is unrelated to the
        // position a runner writes.
        return
    }
  }, { global: true })

  // Advanced only after the append commits, so an append a later dispatch
  // listener vetoes cannot move the open position.
  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.type === 'step/start') openStep.set(session, { turn: event.data.turn, step: event.data.step })
    else if (event.type === 'step/end') openStep.delete(session)
  }, { global: true })
}

/**
 * Register the turn-runner invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))

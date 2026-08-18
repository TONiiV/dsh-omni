/**
 * Service Definition for the turn-runner capability seam (`ctx.turnRunners`):
 * a named-provider registry whose members drive one agent turn. The agent
 * driver keeps the inbox, turn and step boundaries, cancellation, and
 * `turn/end` attribution; a runner only produces the content of one step and
 * appends the session events that step produced.
 *
 * This package owns the Service Definition role. `dsh-agent-loop` owns both the
 * Consumer role and the reserved `dsh` provider; a foreign product provider
 * (a CLI agent driving its own tool loop) is an ordinary registration.
 *
 * @module @deepseek-ai/dsh-turn-runner
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEventMap, UserMessage } from '@deepseek-ai/dsh-session'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'

/**
 * Reserved name of the harness's own react loop. `AgentOptions.turnRunner`
 * defaults to it, and `dsh-agent-loop` registers it.
 */
export const DEFAULT_TURN_RUNNER = 'dsh'

/**
 * The three surface events a runner may append, with turn and step removed:
 * the driver allocated those numbers and stamps them itself, so a runner can
 * neither choose nor mismatch them.
 *
 * `user/message` is deliberately absent. The driver appends the claimed batch
 * before the step opens, so a runner whose product echoes those prompts back
 * drops the echo instead of logging it twice.
 */
export interface TurnEventWriter {
  /**
   * Append the step's `assistant/message` completion anchor. Exactly one is
   * owed per successful runner call, content-less finishes included.
   * @param data - the assembled message and the adapter's token accounting.
   * @param sourceEventSeqs - seqs of the earlier events that produced the message; a present empty array records a known empty stream.
   * @returns the appended event's seq.
   */
  assistantMessage(
    data: Omit<SessionEventMap['assistant/message'], 'turn' | 'step'>,
    sourceEventSeqs?: number[],
  ): number

  /**
   * Append one started tool call. The call is log-only; its result carries the
   * pair onto the surface.
   * @param data - the call identity, tool name, and raw argument JSON.
   * @returns the appended event's seq, which the matching result must cite.
   */
  toolCall(data: Omit<SessionEventMap['tool/call'], 'turn' | 'step'>): number

  /**
   * Append one completed call's model-facing result.
   * @param data - the result message plus optional failure identity and tool-private presentation payload.
   * @param callSeq - seq returned by the matching {@link toolCall}.
   * @returns the appended event's seq.
   */
  toolResult(
    data: Omit<SessionEventMap['tool/result'], 'turn' | 'step'>,
    callSeq: number,
  ): number
}

/**
 * Bind a writer to one open step. The driver owns the position; the returned
 * writer stamps it onto every event it appends.
 * @param session - the agent's live session, the durable record of the turn.
 * @param turn - the open turn the driver started.
 * @param step - the open step the driver started.
 * @returns the writer handed to the runner for that step.
 */
export function createTurnEventWriter(session: Session, turn: number, step: number): TurnEventWriter {
  return {
    assistantMessage: (data, sourceEventSeqs) => session.append(
      'assistant/message',
      { turn, step, ...data },
      {
        surfaceOp: 'append',
        ...sourceEventSeqs === undefined ? {} : { sourceEventSeqs },
      },
    ).seq,
    toolCall: data => session.append('tool/call', { turn, step, ...data }).seq,
    toolResult: (data, callSeq) => session.append(
      'tool/result',
      { turn, step, ...data },
      { surfaceOp: 'append', sourceEventSeqs: [callSeq] },
    ).seq,
  }
}

/** One open step handed to a runner. */
export interface TurnRunnerRequest {
  /** The agent whose turn is open; its session log is the durable record. */
  agent: Agent
  /** The turn the driver opened. */
  turn: number
  /** The step the driver opened inside that turn. */
  step: number
  /**
   * The messages the driver claimed from the inbox and already appended as
   * `user/message`. A runner that re-feeds history to a foreign product reads
   * them here instead of re-deriving the tail of the log.
   */
  messages: readonly UserMessage[]
  /** The per-agent prompt sections and visible tool schemas assembled for this step. */
  assembly: PromptAssembly
  /** The driver's cancellation signal for the open turn. */
  signal: AbortSignal
  /** Position-bound appender for the step's surface events. */
  write: TurnEventWriter
}

/**
 * What a runner owes the driver after one step. `continue` is the only outcome
 * that keeps the turn open on the runner's own account: the step produced work
 * whose results the model still has to see.
 */
export type TurnRunnerOutcome =
  | { kind: 'completed' }
  | { kind: 'max-tokens' }
  | { kind: 'continue' }

/**
 * One named way to run a step. Registrations are shared across every agent, so
 * per-agent state (a resumed product thread, a per-instance request header)
 * belongs in the runner keyed by `request.agent`.
 */
export interface TurnRunner {
  /**
   * Produce one step's content and append its session events.
   * @param request - the open step, its claimed input, and the position-bound writer.
   * @returns whether the turn is finished, capped, or owes another step.
   */
  runTurn(request: TurnRunnerRequest): Promise<TurnRunnerOutcome>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    turnRunners: TurnRunnerRegistry
  }
}

/**
 * The named-runner registry. A deployment loads this service to make more than
 * the built-in react loop selectable; `dsh-agent-loop` runs its own runner
 * directly when no registry is loaded, so composing one is optional.
 */
export class TurnRunnerRegistry extends Service {
  private readonly runners = new Map<string, TurnRunner>()

  constructor(ctx: Context) {
    super(ctx, 'turnRunners')
  }

  /**
   * Register one runner under its name. Registration is effect-scoped and HMR
   * safe; removal blocks later selections without disturbing agents already
   * bound to the runner.
   * @param name - the selectable name, unique across registrations.
   * @param runner - the trusted same-process implementation.
   * @returns the exact Cordis effect disposer.
   */
  register(name: string, runner: TurnRunner): () => void {
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup; direct return preserves disposer identity
    return this.ctx.effect(function* (this: TurnRunnerRegistry) {
      if (this.runners.has(name)) {
        throw new Error(`a turn runner named "${name}" is already registered`)
      }
      this.runners.set(name, runner)
      yield () => {
        this.runners.delete(name)
      }
    }.bind(this), 'turnRunners.register()')
  }

  /**
   * Look up a runner without requiring one.
   * @param name - the selected name.
   * @returns the runner, or undefined when nothing is registered under that name.
   */
  get(name: string): TurnRunner | undefined {
    return this.runners.get(name)
  }

  /**
   * List registered names in insertion order, for a picker that offers the
   * deployment's runners before a session exists.
   * @returns the registered names.
   */
  names(): string[] {
    return [...this.runners.keys()]
  }

  /**
   * Resolve a selection, refusing a name no provider registered. Selection is
   * fixed for an agent's lifetime, so this is the point where a deployment's
   * misconfiguration must surface.
   * @param name - the selected name.
   * @throws when no runner is registered under `name`.
   * @returns the registered runner.
   */
  resolve(name: string): TurnRunner {
    const runner = this.runners.get(name)
    if (runner === undefined) {
      const available = this.names()
      throw new Error(
        `no turn runner registered for "${name}"`
        + (available.length === 0 ? '' : ` (registered: ${available.join(', ')})`),
      )
    }
    return runner
  }
}

export default TurnRunnerRegistry

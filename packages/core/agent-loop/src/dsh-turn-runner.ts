/**
 * The harness's own turn runner: one `ctx.llm` request plus the dsh tool
 * pipeline, registered under the reserved `dsh` name. It is an ordinary
 * {@link TurnRunner}, so the driver's step boundary treats it exactly like a
 * foreign product runner.
 * @module dsh-agent-loop/dsh-turn-runner
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentEventDispatch, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, LlmCallConfig, Message, PreparedLlmCall } from '@deepseek-ai/dsh-llm'
import {
  BlockAssembler,
  LlmError,
  createAssistantMessage,
  deepFreeze,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import type { EpochHeader, RequestContext, Session } from '@deepseek-ai/dsh-session'
import { canonicalHeader, headerEquals } from '@deepseek-ai/dsh-session'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { TurnRunner, TurnRunnerOutcome, TurnRunnerRequest } from '@deepseek-ai/dsh-turn-runner'
import { executeToolCalls } from './tool-calls.ts'

/** Remove adapter-derived values before plugins propose the next request config. */
function requestProposal(header: EpochHeader): LlmCallConfig {
  if (header.adapterDefaults === undefined) return header.config
  const proposal = { ...header.config }
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens
  return proposal
}

/**
 * Per-agent runner state. One registration serves every agent, while the fused
 * dispatcher and the request-anchor flag belong to one agent's run of steps.
 */
interface AgentRunState {
  dispatch: AgentEventDispatch
  /** Whether this agent has appended its initial/resume request anchor. */
  requestHeaderLogged: boolean
}

/** Runs one step against the deployment's own model route and tool registry. */
export class DshTurnRunner implements TurnRunner {
  private readonly agents = new WeakMap<Agent, AgentRunState>()

  /**
   * @param loopCtx - the AgentLoop provider's dependency context, which owns
   *   `llm`, the tool registry, and the scheduler cap the steps use.
   */
  constructor(private readonly loopCtx: Context) {}

  /** Recover, or start, the state this agent's steps share. */
  private stateFor(agent: Agent): AgentRunState {
    let state = this.agents.get(agent)
    if (state === undefined) {
      state = { dispatch: agentEvents(this.loopCtx, agent), requestHeaderLogged: false }
      this.agents.set(agent, state)
    }
    return state
  }

  async runTurn(request: TurnRunnerRequest): Promise<TurnRunnerOutcome> {
    const { agent, turn, step, assembly, signal, write } = request
    const { session } = agent
    const state = this.stateFor(agent)
    const system = renderPrompt(assembly)

    while (true) {
      const { request: call, preparedCall } = await this.buildRequest(
        state, agent, turn, step, assembly.tools, system, session.deriveMessages(), signal,
      )
      const assembler = new BlockAssembler()
      const chunkSeqs: number[] = []
      const stream = preparedCall?.stream(call) ?? this.loopCtx.llm.stream(call)
      signal.throwIfAborted()
      for await (const chunk of stream) {
        signal.throwIfAborted()
        chunkSeqs.push(session.append('assistant/chunk', { turn, step, chunk }).seq)
        assembler.push(chunk)
      }
      signal.throwIfAborted()
      const finish = assembler.finish
      if (finish.kind === 'error' || finish.kind === 'aborted') {
        const action = await state.dispatch.waterfall(
          'agent/request-error', {
            turn,
            step,
            provider: call.provider,
            failure: finish.failure,
            retryPolicy: preparedCall?.retryPolicy,
            signal,
          },
          () => Promise.resolve<RequestErrorAction>(undefined),
        )
        signal.throwIfAborted()
        if (action?.kind !== 'retry') {
          throw new LlmError(finish.failure.message, finish.failure.code, finish.failure)
        }
        continue
      }

      const message = createAssistantMessage({
        content: assembler.blocks(),
        source: {
          provider: call.provider,
          model: call.model,
          ...assembler.replayState !== undefined ? { replayState: assembler.replayState } : {},
        },
      })
      write.assistantMessage(
        { message, ...assembler.usage === undefined ? {} : { usage: assembler.usage } },
        chunkSeqs,
      )
      if (finish.kind === 'max-tokens') return { kind: 'max-tokens' }

      const toolCalls = message.content.filter(block => block.type === 'tool-call')
      if (toolCalls.length === 0) return { kind: 'completed' }
      const { concluded } = await executeToolCalls(
        this.loopCtx, write, toolCalls, signal,
        context => agent.inbox.splice('next-step', agent.inbox.nextStep.length, 0, [context]),
      )
      return concluded ? { kind: 'completed' } : { kind: 'continue' }
    }
  }

  /**
   * Compose one frozen request and bind it to the adapter registration that
   * resolved its exact-model defaults.
   */
  private async buildRequest(
    state: AgentRunState,
    agent: Agent,
    turn: number,
    step: number,
    tools: GenerateOptions['tools'] & object,
    system: string,
    boundaryMessages: Message[],
    signal: AbortSignal,
  ): Promise<{ request: GenerateOptions; preparedCall?: PreparedLlmCall }> {
    const session: Session = agent.session

    // An agent starts from its declared route, restoring only an explicit
    // effort owned by that exact model. Later steps re-resolve marked defaults.
    const persistedHeader = session.requestHeader()
    const persistedConfig = persistedHeader?.config
    const route = { provider: agent.options.provider ?? '', model: agent.options.model ?? '' }
    const reasoningEffort = persistedConfig?.provider === route.provider
      && persistedConfig.model === route.model
      && persistedHeader?.adapterDefaults?.reasoningEffort !== true
      ? persistedConfig.reasoningEffort
      : undefined
    const maxTokens = agent.options.maxTokens
    const seedConfig = deepFreeze(structuredClone(
      state.requestHeaderLogged
        // oxlint-disable-next-line typescript/no-non-null-assertion -- the agent logged the header it now folds
        ? requestProposal(persistedHeader!)
        : {
          ...route,
          ...reasoningEffort === undefined ? {} : { reasoningEffort },
          ...maxTokens === undefined ? {} : { maxTokens },
        },
    ))
    const proposedConfig = await state.dispatch.waterfall(
      'agent/request', { turn, step, signal },
      () => Promise.resolve(seedConfig),
    )
    signal.throwIfAborted()
    if (!proposedConfig.provider || !proposedConfig.model) {
      throw new Error(`agent "${agent.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or supply both via the agent/request waterfall`)
    }
    let config: LlmCallConfig
    let preparedCall: PreparedLlmCall | undefined
    try {
      preparedCall = await this.loopCtx.llm.prepareCall(proposedConfig, signal)
      config = preparedCall.config
    } catch (error: unknown) {
      // Middleware may serve an unregistered route; terminal dispatch still requires an adapter.
      if (!(error instanceof LlmError) || error.code !== 'NO_ADAPTER') throw error
      config = proposedConfig
    }
    signal.throwIfAborted()

    const header = canonicalHeader({
      config,
      ...preparedCall === undefined ? {} : { adapterDefaults: preparedCall.adapterDefaults },
      ...system ? { system } : {},
      ...tools.length > 0 ? { tools } : {},
    })
    const baseline = session.requestHeader()
    if (!state.requestHeaderLogged) {
      session.append('request/header', { header, reason: baseline === undefined ? 'initial' : 'resume' })
      state.requestHeaderLogged = true
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
      session.append('request/header', { header, reason: 'change' })
    }

    const contextWindow = preparedCall?.context?.contextWindow
    const requestContext: RequestContext = {
      provider: config.provider,
      model: config.model,
      ...contextWindow === undefined ? {} : { contextWindow },
    }
    const previousContext = session.requestContext()
    if (previousContext?.provider !== requestContext.provider
      || previousContext.model !== requestContext.model
      || previousContext.contextWindow !== requestContext.contextWindow) {
      session.append('request/context', requestContext)
    }
    signal.throwIfAborted()

    const request = markAgentLoopRequest(deepFreeze({
      ...header.config,
      messages: boundaryMessages,
      ...header.system !== undefined ? { system: header.system } : {},
      ...header.tools !== undefined ? { tools: header.tools } : {},
      sessionId: session.id,
      signal,
    }))
    return { request, ...preparedCall === undefined ? {} : { preparedCall } }
  }
}

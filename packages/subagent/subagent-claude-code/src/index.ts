/**
 * Fixed Claude Code one-shot subagent provider. Every accepted run invokes
 * the official Agent SDK in the delegating Session's workspace and places
 * the SDK-spawned real CLI under the shared subprocess owner.
 *
 * @module @deepseek-ai/dsh-subagent-claude-code
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-llm'
import {
  assertPositiveFinite,
  NO_START_CAPABILITIES,
  resolveChildCwd,
  type ResolvedSubagentStartRequest,
  type SubagentCapabilities,
  type SubagentConnectionCheck,
  type SubagentProvider,
} from '@deepseek-ai/dsh-subagent'
import {
  DEFAULT_DISPOSE_GRACE_MS,
  startClaudeCodeRun,
  type ClaudeCodeRunSpec,
} from './run.ts'
import {
  checkClaudeConnection,
  listClaudeModels,
  type ClaudeProbeSpec,
} from './probe.ts'

export const name = 'subagent-claude-code'
export const inject = ['subagents', 'subprocess']

/** Deployment-owned environment, model, and process-release bound. */
export interface Config {
  /**
   * Explicit environment entries layered over the subprocess seam's
   * credential-scrubbed parent environment.
   */
  env?: Record<string, string>
  /**
   * Model every child requests: an alias (`opus`, `sonnet`, `fable`) or a full
   * id (`claude-fable-5`). Omitted leaves the choice to the host's own Claude
   * Code configuration.
   */
  model?: string
  /**
   * Model ids a configuration surface may offer, in the order to present them.
   *
   * Claude Code publishes no catalogue, so this list is the only thing
   * discovery has to work from: `listModels()` runs one real turn per entry and
   * keeps the ones this account can actually serve. Leaving it empty disables
   * discovery rather than guessing a list, because a guessed alias that the
   * account cannot use would put a failing choice in front of the operator.
   */
  models?: string[]
  /** Grace in milliseconds for Claude Code process-tree termination. */
  disposeGraceMs?: number
}

export const Config: z<Config> = z.object({
  env: z.dict(z.string()).default({}),
  model: z.string(),
  models: z.array(z.string()).default([]),
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
})

type ResolvedConfig = Required<Omit<Config, 'model'>> & Pick<Config, 'model'>

/* jscpd:ignore-start -- Cordis registration and shared-seam plumbing mirror
 * the Codex sibling; each product's lifecycle remains package-private. */
class ClaudeCodeProvider implements SubagentProvider {
  readonly name = 'claude-code'
  readonly capabilities: SubagentCapabilities = NO_START_CAPABILITIES
  readonly inheritsParentContext = false
  // Claude Code publishes no catalogue; discovery runs one real turn
  // per configured candidate.
  readonly modelDiscovery = 'probe' as const

  constructor(
    private readonly ctx: Context,
    private readonly config: ResolvedConfig,
  ) {}

  async start(request: ResolvedSubagentStartRequest) {
    const parentCwd = request.parent.session.header.cwd
    if (parentCwd === undefined) {
      throw new Error(
        'subagent-claude-code: no working directory for the child — delegate from a parent session that has one',
      )
    }
    const spec: ClaudeCodeRunSpec = {
      cwd: resolveChildCwd(
        'subagent-claude-code',
        undefined,
        parentCwd,
      ),
      ...await this.probeSpec(request.signal),
      ...this.config.model === undefined ? {} : { model: this.config.model },
      onError: (error, stopReason) => {
        this.ctx.logger.warn(
          `subagent-claude-code: child run failed (${stopReason}): ${error.message}`,
        )
      },
    }
    return startClaudeCodeRun(request, spec)
  }

  async listModels(signal?: AbortSignal): Promise<readonly LlmDiscoveredModel[]> {
    if (this.config.models.length === 0) return []
    return await listClaudeModels(await this.probeSpec(signal), this.config.models, signal)
  }

  async checkConnection(signal?: AbortSignal): Promise<SubagentConnectionCheck> {
    return await checkClaudeConnection(await this.probeSpec(signal), this.config.model, signal)
  }

  /**
   * The process inputs a delegation and an out-of-band interrogation share.
   * Resolving the executable here rather than per call site keeps a probe on
   * the same installation real runs use, so a passing check means something.
   */
  private async probeSpec(signal?: AbortSignal): Promise<ClaudeProbeSpec> {
    return {
      executable: await this.ctx.subprocess.resolveExecutable(
        'claude',
        this.config.env,
        signal,
      ),
      env: this.config.env,
      disposeGraceMs: this.config.disposeGraceMs,
      spawn: spawnSpec => this.ctx.subprocess.spawn(spawnSpec),
    }
  }
}

/**
 * Register the fixed `claude-code` provider.
 * @param ctx - context carrying shared subagent and subprocess services.
 * @param config - explicit child environment and disposal grace.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = config as ResolvedConfig
  assertPositiveFinite(
    'subagent-claude-code',
    'disposeGraceMs',
    resolved.disposeGraceMs,
  )
  if (resolved.disposeGraceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `subagent-claude-code: disposeGraceMs must be no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  ctx.subagents.registerProvider(new ClaudeCodeProvider(ctx, resolved))
}
/* jscpd:ignore-end */

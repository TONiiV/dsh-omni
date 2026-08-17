/**
 * Out-of-band Claude Code interrogations: find out which configured models this
 * installation can actually serve, and prove it can run a turn at all.
 *
 * Claude Code publishes no model catalogue — there is no list-models command
 * and no SDK query for one — so discovery here is empirical: run the smallest
 * possible turn against each configured candidate and read back what the
 * product says it used. A candidate the account cannot serve fails its probe
 * and is left out, which makes the result an entitlement answer rather than a
 * restatement of the configured list.
 *
 * @module @deepseek-ai/dsh-subagent-claude-code/probe
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { query as officialQuery, type Options } from '@anthropic-ai/claude-agent-sdk'
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-llm'
import type { SubagentConnectionCheck } from '@deepseek-ai/dsh-subagent'
import { scrubbedParentEnv, type SubprocessHandle, type SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { claudeSpawnSpec, ManagedClaudeCodeProcess } from './process.ts'
import { successfulResult } from './run.ts'

/**
 * The task every probe submits. Kept to a few tokens because discovery runs
 * one of these per configured candidate, and each is a real billed turn.
 */
const PROBE_TASK = 'Connection test. Reply with the single word OK and nothing else.'

/** Characters of child output retained in a passing verdict's detail. */
const DETAIL_LIMIT = 160

/** Shared inputs for one out-of-band Claude Code process. */
export interface ClaudeProbeSpec {
  /** Exact native Claude Code executable resolved from the host PATH. */
  readonly executable: string
  /** Explicit deployment/test environment layered after shared scrubbing. */
  readonly env: Record<string, string>
  /** Subprocess termination grace passed to the shared process-tree owner. */
  readonly disposeGraceMs: number
  /** Shared subprocess service spawn operation. */
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
}

/** What one probed model reported about itself, plus its answer. */
interface ProbeOutcome {
  /** Exact final text, already validated as a strict SDK success. */
  readonly answer: string
  /** Models the turn actually billed, keyed as the product reported them. */
  readonly discovered: readonly LlmDiscoveredModel[]
}

/**
 * Run one throwaway turn in a scratch workspace.
 *
 * Tools are denied outright so the probe measures the product and its
 * authentication rather than workspace integration, and `persistSession`
 * stays off so a probe never appears in the user's own history.
 * @param spec - executable, environment, disposal grace, and spawn operation.
 * @param model - model to request, or undefined for the host's configured default.
 * @param signal - caller cancellation.
 * @returns the answer and whatever model metadata the result disclosed.
 */
async function probeOnce(
  spec: ClaudeProbeSpec,
  model: string | undefined,
  signal: AbortSignal | undefined,
): Promise<ProbeOutcome> {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-claude-probe-'))
  const controller = new AbortController()
  const onAbort = (): void => { controller.abort(new Error('subagent-claude-code: probe cancelled')) }
  signal?.addEventListener('abort', onAbort, { once: true })
  let child: SubprocessHandle | undefined
  const options: Options = {
    abortController: controller,
    cwd,
    pathToClaudeCodeExecutable: spec.executable,
    env: { ...scrubbedParentEnv(), ...spec.env },
    persistSession: false,
    allowedTools: [],
    ...model === undefined ? {} : { model },
    spawnClaudeCodeProcess: (spawnOptions) => {
      const handle = spec.spawn(claudeSpawnSpec(spawnOptions, spec.disposeGraceMs))
      child = handle
      return new ManagedClaudeCodeProcess(handle)
    },
  }

  const session = officialQuery({ prompt: PROBE_TASK, options })
  try {
    let outcome: ProbeOutcome | undefined
    for await (const message of session) {
      if (message.type !== 'result') continue
      const discovered: LlmDiscoveredModel[] = Object.entries(message.modelUsage)
        .map(([key, usage]) => ({
          id: usage.canonicalModel ?? key,
          // The alias the deployment configured is what an operator recognizes;
          // the id above is what the product resolved it to.
          ...model === undefined ? {} : { name: model },
          contextWindow: usage.contextWindow,
          maxTokens: usage.maxOutputTokens,
        }))
      outcome = { answer: successfulResult(message), discovered }
    }
    if (outcome === undefined) {
      throw new Error('subagent-claude-code: Claude Code ended without a result')
    }
    return outcome
  } finally {
    signal?.removeEventListener('abort', onAbort)
    try {
      session.close()
    } catch {
      // Closing an already-finished query is cleanup, not a probe outcome.
    }
    if (child !== undefined && child.pid > 0) {
      child.terminate()
      await child.waitForExit().catch(() => {
        // The shared process-tree owner escalates on its own; a probe result
        // must not depend on how promptly the child agreed to exit.
      })
    }
    await rm(cwd, { recursive: true, force: true }).catch(() => {
      // Best effort: the probe workspace is empty and in the OS temp tree.
    })
  }
}

/**
 * Resolve which of the configured candidate models this installation serves.
 *
 * Every candidate costs one real turn, so the configured list is the bound on
 * what discovery spends. A candidate whose probe fails is omitted rather than
 * reported as broken: from a selector's point of view "not available to this
 * account" and "rejected the request" are the same unusable outcome.
 * @param spec - executable, environment, disposal grace, and spawn operation.
 * @param candidates - model aliases or ids the deployment wants offered.
 * @param signal - caller cancellation.
 * @returns one entry per candidate that answered, in configured order.
 */
export async function listClaudeModels(
  spec: ClaudeProbeSpec,
  candidates: readonly string[],
  signal?: AbortSignal,
): Promise<readonly LlmDiscoveredModel[]> {
  const models: LlmDiscoveredModel[] = []
  for (const candidate of candidates) {
    if (signal?.aborted === true) break
    try {
      const outcome = await probeOnce(spec, candidate, signal)
      models.push(...outcome.discovered)
    } catch {
      // An unusable candidate is absence, not failure: reporting it would put
      // a model in the selector that the next real run would reject.
    }
  }
  return models
}

/**
 * Prove this Claude Code installation can run a real turn.
 *
 * Reports a turn that completed without an answer as a failure: an installed
 * but unauthenticated CLI ends its turn empty, and calling that healthy is the
 * one outcome an operator must not be told.
 * @param spec - executable, environment, disposal grace, and spawn operation.
 * @param model - model to exercise, or undefined for the host's configured default.
 * @param signal - caller cancellation.
 * @returns the probe verdict; product failures become `ok: false`, not a rejection.
 */
export async function checkClaudeConnection(
  spec: ClaudeProbeSpec,
  model: string | undefined,
  signal?: AbortSignal,
): Promise<SubagentConnectionCheck> {
  const startedAt = Date.now()
  const verdict = (ok: boolean, detail: string): SubagentConnectionCheck =>
    ({ ok, detail, durationMs: Date.now() - startedAt })
  try {
    const answer = (await probeOnce(spec, model, signal)).answer.trim()
    return answer.length === 0
      ? verdict(false, 'Claude Code completed the turn without an answer — it may not be authenticated.')
      : verdict(true, `Responded: "${answer.slice(0, DETAIL_LIMIT)}"`)
  } catch (error: unknown) {
    return verdict(false, error instanceof Error ? error.message : String(error))
  }
}

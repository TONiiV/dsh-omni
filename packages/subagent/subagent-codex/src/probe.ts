/**
 * Out-of-band Codex interrogations: read the installation's model catalogue and
 * prove it can run a turn. Neither belongs to a delegation, so each owns the
 * whole lifetime of its own app-server process and leaves no run state behind.
 *
 * @module @deepseek-ai/dsh-subagent-codex/probe
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LlmDiscoveredModel } from '@deepseek-ai/dsh-llm'
import type { SubagentConnectionCheck } from '@deepseek-ai/dsh-subagent'
import { disposeCodexChild, spawnCodexAppServer } from './run.ts'
import type { CodexAppServer, CodexProcessSpec } from './run.ts'

/**
 * The task one connection check submits. Deliberately trivial and
 * tool-free: the check answers "can this installation run and authenticate",
 * so anything that could fail for a workspace reason would blur the verdict.
 */
const PROBE_TASK = 'Connection test. Reply with the single word OK and nothing else.'

/** Characters of child output retained in a passing verdict's detail. */
const DETAIL_LIMIT = 160

/** Shared inputs for one out-of-band app-server process. */
export interface CodexProbeSpec extends CodexProcessSpec {
  /** Model id to exercise, or undefined to use the host's configured default. */
  readonly model?: string
}

/** Spawn one app-server in `cwd` and complete its handshake. */
async function openSession(
  spec: CodexProbeSpec,
  cwd: string,
  signal: AbortSignal,
): Promise<CodexAppServer> {
  const { child, wire } = spawnCodexAppServer(spec, cwd)
  try {
    wire.start()
    await wire.initialize(signal)
  } catch (error: unknown) {
    await disposeCodexChild(wire, child).catch(() => {
      // The handshake failure below is the operator-actionable one; a cleanup
      // fault on a process that never initialized adds nothing to it.
    })
    throw error
  }
  return { wire, child }
}

/**
 * Read the model catalogue this Codex installation advertises.
 *
 * The catalogue belongs to the installation and its account, not to any
 * workspace, so the process runs in the OS temp directory rather than a
 * project. No thread is created and no turn is submitted, so this costs
 * nothing beyond process startup.
 * @param spec - environment, disposal grace, and the shared spawn operation.
 * @param signal - caller cancellation.
 * @returns every advertised model, in app-server order.
 */
export async function listCodexModels(
  spec: CodexProbeSpec,
  signal?: AbortSignal,
): Promise<readonly LlmDiscoveredModel[]> {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-codex-models-'))
  const scope = signal ?? new AbortController().signal
  let session: CodexAppServer | undefined
  try {
    session = await openSession(spec, cwd, scope)
    return await session.wire.listModels(scope)
  } finally {
    if (session !== undefined) {
      await disposeCodexChild(session.wire, session.child).catch(() => {
        // Teardown of a catalogue read owns no result; a stuck child is already
        // escalated by the shared process-tree owner.
      })
    }
    await rm(cwd, { recursive: true, force: true }).catch(() => {
      // A leftover empty temp directory is not worth failing a read over.
    })
  }
}

/**
 * Prove this Codex installation can run a real turn.
 *
 * Runs in a throwaway workspace so the probe never touches a project, and
 * reports a turn that completed without an answer as a failure: an installed
 * but unauthenticated CLI ends its turn empty, and calling that healthy is the
 * one outcome an operator must not be told.
 * @param spec - environment, disposal grace, model, and the shared spawn operation.
 * @param signal - caller cancellation.
 * @returns the probe verdict; product failures become `ok: false`, not a rejection.
 */
export async function checkCodexConnection(
  spec: CodexProbeSpec,
  signal?: AbortSignal,
): Promise<SubagentConnectionCheck> {
  const startedAt = Date.now()
  const verdict = (ok: boolean, detail: string): SubagentConnectionCheck =>
    ({ ok, detail, durationMs: Date.now() - startedAt })
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-codex-check-'))
  const scope = signal ?? new AbortController().signal
  let session: CodexAppServer | undefined
  try {
    session = await openSession(spec, cwd, scope)
    await session.wire.startThread(cwd, spec.model, scope)
    const result = await session.wire.runTurn([PROBE_TASK], scope)
    const answer = result.output
      .map(block => (block.type === 'text' ? block.text : ''))
      .join('')
      .trim()
    return answer.length === 0
      ? verdict(false, 'Codex completed the turn without an answer — it may not be authenticated.')
      : verdict(true, `Responded: "${answer.slice(0, DETAIL_LIMIT)}"`)
  } catch (error: unknown) {
    return verdict(false, error instanceof Error ? error.message : String(error))
  } finally {
    if (session !== undefined) {
      await disposeCodexChild(session.wire, session.child).catch(() => {
        // The verdict is already decided; teardown cannot change it.
      })
    }
    await rm(cwd, { recursive: true, force: true }).catch(() => {
      // Best effort: the probe workspace is empty and in the OS temp tree.
    })
  }
}

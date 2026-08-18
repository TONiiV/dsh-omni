import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createToolResultMessage, CallId } from '@deepseek-ai/dsh-llm'
import * as TurnRunnerInvariant from '@deepseek-ai/dsh-turn-runner/invariant'

/** A store-attached session, so appends publish through `session/event`. */
async function watchedSession(): Promise<{ ctx: Context; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(InvariantRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(TurnRunnerInvariant)
  const session = ctx.sessions.create(SessionId('positions'))
  return { ctx, session }
}

function anchor(text: string) {
  return createAssistantMessage({
    content: [{ type: 'text', text }],
    source: { provider: 'mock', model: 'mock' },
  })
}

describe('turn-runner position invariant', () => {
  it('accepts events carrying the open step', async () => {
    const { session } = await watchedSession()
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const call = session.append('tool/call', { turn: 1, step: 1, callId: CallId('c1'), name: 'echo', arguments: '{}' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: CallId('c1'), content: [{ type: 'text', text: 'ok' }], isError: false }),
    }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
    expect(() => session.append('assistant/message', { turn: 1, step: 1, message: anchor('fine') }, { surfaceOp: 'append' }))
      .not.toThrow()
  })

  it('rejects an anchor whose position is not the open step', async () => {
    const { session } = await watchedSession()
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    expect(() => session.append('assistant/message', { turn: 1, step: 2, message: anchor('wrong') }, { surfaceOp: 'append' }))
      .toThrow('carries turn 1 step 2 while turn 1 step 1 is open')
  })

  it('rejects an anchor appended with no step open', async () => {
    const { session } = await watchedSession()
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('step/end', { turn: 1, step: 1 })
    expect(() => session.append('assistant/message', { turn: 1, step: 1, message: anchor('late') }, { surfaceOp: 'append' }))
      .toThrow('appended outside an open step')
  })

  it('exempts a surface replacement, which carries the shadowed node position', async () => {
    const { session } = await watchedSession()
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const call = session.append('tool/call', { turn: 1, step: 1, callId: CallId('c1'), name: 'echo', arguments: '{}' })
    const result = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: CallId('c1'), content: [{ type: 'text', text: 'long' }], isError: false }),
    }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Only the result content may change on a replacement, so the shadowed
    // message is reused verbatim; the position it carries is the old step's.
    expect(() => session.append('tool/result', {
      ...result.data,
    }, { surfaceOp: { op: 'replace', start: result.seq, end: result.seq }, sourceEventSeqs: [result.seq] })).not.toThrow()
  })
})

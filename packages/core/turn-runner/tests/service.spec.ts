import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createToolResultMessage, CallId } from '@deepseek-ai/dsh-llm'
import TurnRunnerRegistry, {
  DEFAULT_TURN_RUNNER,
  createTurnEventWriter,
  type TurnRunner,
} from '@deepseek-ai/dsh-turn-runner'

const runner: TurnRunner = { runTurn: () => Promise.resolve({ kind: 'completed' }) }

async function registryContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(TurnRunnerRegistry)
  return ctx
}

/** A session already inside one open step, the position a writer is bound to. */
function openStep(turn: number, step: number): Session {
  const session = Session.create(SessionId('writer'))
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step })
  return session
}

describe('turn-runner registry', () => {
  it('resolves a registered name and lists names in insertion order', async () => {
    const ctx = await registryContext()
    ctx.turnRunners.register(DEFAULT_TURN_RUNNER, runner)
    const codex: TurnRunner = { runTurn: () => Promise.resolve({ kind: 'continue' }) }
    ctx.turnRunners.register('codex', codex)

    expect(ctx.turnRunners.names()).toEqual(['dsh', 'codex'])
    expect(ctx.turnRunners.get('codex')).toBe(codex)
    expect(ctx.turnRunners.resolve('dsh')).toBe(runner)
  })

  it('refuses a name no provider registered and names the alternatives', async () => {
    const ctx = await registryContext()
    expect(() => ctx.turnRunners.resolve('codex')).toThrow('no turn runner registered for "codex"')
    ctx.turnRunners.register('dsh', runner)
    expect(() => ctx.turnRunners.resolve('codex')).toThrow('(registered: dsh)')
    expect(ctx.turnRunners.get('codex')).toBeUndefined()
  })

  it('refuses a duplicate name', async () => {
    const ctx = await registryContext()
    ctx.turnRunners.register('codex', runner)
    expect(() => ctx.turnRunners.register('codex', runner))
      .toThrow('a turn runner named "codex" is already registered')
  })

  it('removes a registration with the fiber that made it', async () => {
    const ctx = await registryContext()
    const fiber = await ctx.plugin({
      inject: ['turnRunners'],
      apply: (child: Context) => {
        child.turnRunners.register('codex', runner)
      },
    })
    expect(ctx.turnRunners.names()).toEqual(['codex'])
    await fiber.dispose()
    expect(ctx.turnRunners.names()).toEqual([])
  })
})

describe('turn event writer', () => {
  it('stamps the bound position onto every surface event it appends', () => {
    const session = openStep(3, 2)
    const write = createTurnEventWriter(session, 3, 2)

    const anchorSeq = write.assistantMessage({
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'hi' }],
        source: { provider: 'mock', model: 'mock' },
      }),
    }, [])
    const callSeq = write.toolCall({ callId: CallId('c1'), name: 'echo', arguments: '{}' })
    const resultSeq = write.toolResult({
      message: createToolResultMessage({ callId: CallId('c1'), content: [{ type: 'text', text: 'ok' }], isError: false }),
    }, callSeq)

    const anchor = session.events.find(event => event.type === 'assistant/message')
    expect(anchor?.seq).toBe(anchorSeq)
    expect(anchor?.data).toMatchObject({ turn: 3, step: 2 })
    expect(anchor?.surfaceOp).toBe('append')
    expect(anchor?.sourceEventSeqs).toEqual([])

    const call = session.events.find(event => event.type === 'tool/call')
    expect(call?.seq).toBe(callSeq)
    expect(call?.data).toMatchObject({ turn: 3, step: 2, name: 'echo' })

    const result = session.events.find(event => event.type === 'tool/result')
    expect(result?.seq).toBe(resultSeq)
    expect(result?.data).toMatchObject({ turn: 3, step: 2 })
    expect(result?.surfaceOp).toBe('append')
    expect(result?.sourceEventSeqs).toEqual([callSeq])
  })

  it('records usage on the anchor and omits the citation when the runner has none', () => {
    const session = openStep(1, 1)
    const write = createTurnEventWriter(session, 1, 1)
    const seq = write.assistantMessage({
      message: createAssistantMessage({ content: [], source: { provider: 'mock', model: 'mock' } }),
      usage: { inputTokens: 7, outputTokens: 3 },
    })
    const anchor = session.events.find(event => event.type === 'assistant/message')
    expect(anchor?.seq).toBe(seq)
    expect(anchor?.data.usage).toEqual({ inputTokens: 7, outputTokens: 3 })
    expect(anchor?.sourceEventSeqs).toBeUndefined()
  })
})

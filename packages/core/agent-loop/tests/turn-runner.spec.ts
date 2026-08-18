import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, createAssistantMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import TurnRunnerRegistry, { type TurnRunner, type TurnRunnerRequest } from '@deepseek-ai/dsh-turn-runner'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

/**
 * The mock adapter answers every request, so a session that runs on a foreign
 * runner is recognizable by the adapter never being reached.
 */
async function harness(options: { registry?: boolean } = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  if (options.registry === true) await ctx.plugin(TurnRunnerRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('from the harness loop')]))
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

function typesOf(events: readonly SessionEvent[]): string[] {
  return events.map(event => event.type)
}

/** The durable log with wall-clock and minted identities normalized away. */
function transcript(events: readonly SessionEvent[]): string {
  return JSON.stringify(events.map(({ time: _time, ...rest }) => rest), null, 2)
    .replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
}

describe('turn-runner selection', () => {
  it('registers the harness loop under the reserved name when a registry is loaded', async () => {
    const ctx = await harness({ registry: true })
    expect(ctx.turnRunners.names()).toEqual(['dsh'])
  })

  it('runs the harness loop when no registry is composed', async () => {
    const ctx = await harness()
    expect(ctx.get('turnRunners')).toBeUndefined()
    const agent = ctx.agentLoop.create(SessionId('default'), { provider: 'mock', model: 'mock' })
    send(agent, 'go')
    await waitForIdle(ctx, agent)
    expect(typesOf(agent.session.events)).toContain('assistant/message')
  })

  it('refuses an unregistered name at creation instead of falling back', async () => {
    const ctx = await harness({ registry: true })
    expect(() => ctx.agentLoop.create(SessionId('missing'), { provider: 'mock', model: 'mock', turnRunner: 'codex' }))
      .toThrow('no turn runner registered for "codex"')
    expect(ctx.agents.get(SessionId('missing'))).toBeUndefined()
  })

  it('refuses a non-default name when no registry is composed', async () => {
    const ctx = await harness()
    expect(() => ctx.agentLoop.create(SessionId('no-registry'), { provider: 'mock', model: 'mock', turnRunner: 'codex' }))
      .toThrow('no turn runner registered for "codex"')
  })

  it('hands the open step to the selected runner and skips the model request', async () => {
    const ctx = await harness({ registry: true })
    const seen: TurnRunnerRequest[] = []
    const foreign: TurnRunner = {
      runTurn: (request) => {
        seen.push(request)
        request.write.assistantMessage({
          message: createAssistantMessage({
            content: [{ type: 'text', text: 'from the product' }],
            source: { provider: 'codex', model: 'gpt-x' },
          }),
        }, [])
        return Promise.resolve({ kind: 'completed' })
      },
    }
    ctx.turnRunners.register('codex', foreign)

    const agent = ctx.agentLoop.create(SessionId('foreign'), { provider: 'mock', model: 'mock', turnRunner: 'codex' })
    send(agent, 'run it')
    await waitForIdle(ctx, agent)

    expect(seen).toHaveLength(1)
    expect(seen[0]?.turn).toBe(1)
    expect(seen[0]?.step).toBe(1)
    expect(seen[0]?.messages.map(message => message.content)).toEqual([[{ type: 'text', text: 'run it' }]])

    // No request/header, no assistant/chunk: the harness loop never ran.
    expect(typesOf(agent.session.events)).toEqual([
      'agent/inbox/spliced',
      'turn/start',
      'agent/inbox/spliced',
      'step/start',
      'user/message',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    const anchor = agent.session.events.find(event => event.type === 'assistant/message')
    expect(anchor?.type === 'assistant/message' && anchor.data.message.source)
      .toEqual({ kind: 'model', provider: 'codex', model: 'gpt-x' })
  })

  it('opens another step when the runner reports continued work', async () => {
    const ctx = await harness({ registry: true })
    let calls = 0
    ctx.turnRunners.register('codex', {
      runTurn: (request) => {
        calls++
        request.write.assistantMessage({
          message: createAssistantMessage({
            content: [{ type: 'text', text: `step ${request.step}` }],
            source: { provider: 'codex', model: 'gpt-x' },
          }),
        }, [])
        return Promise.resolve(calls === 1 ? { kind: 'continue' } : { kind: 'completed' })
      },
    })

    const agent = ctx.agentLoop.create(SessionId('two-steps'), { provider: 'mock', model: 'mock', turnRunner: 'codex' })
    send(agent, 'run it')
    await waitForIdle(ctx, agent)

    expect(calls).toBe(2)
    const starts = agent.session.events.filter(event => event.type === 'step/start')
    expect(starts.map(event => event.type === 'step/start' && event.data.step)).toEqual([1, 2])
    const ending = agent.session.events.findLast(event => event.type === 'turn/end')
    expect(ending?.type === 'turn/end' && ending.data.reason).toEqual({ kind: 'completed' })
  })

  it('closes a cancelled runner turn with the user abort reason', async () => {
    const ctx = await harness({ registry: true })
    ctx.turnRunners.register('codex', {
      runTurn: async (request) => {
        request.agent.cancel({ kind: 'user' })
        request.signal.throwIfAborted()
        return { kind: 'completed' }
      },
    })

    const agent = ctx.agentLoop.create(SessionId('cancelled'), { provider: 'mock', model: 'mock', turnRunner: 'codex' })
    send(agent, 'run it')
    await waitForIdle(ctx, agent)

    const ending = agent.session.events.findLast(event => event.type === 'turn/end')
    expect(ending?.type === 'turn/end' && ending.data.reason)
      .toEqual({ kind: 'aborted', reason: { kind: 'user' } })
  })
})

describe('the harness runner keeps its own transcript', () => {
  it('produces the same log a tool-calling turn always produced', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.tools.register(defineContentToolFixture({
      name: 'echo',
      description: 'echo the input',
      parameters: {},
      execute: () => Promise.resolve([{ type: 'text', text: 'echoed' }]),
    }))
    ctx.llm.registerAdapter(['mock'], new MockAdapter([
      toolCallResponse('c1', 'echo', {}),
      textResponse('done'),
    ]))

    const agent = ctx.agentLoop.create(SessionId('shape'), { provider: 'mock', model: 'mock' })
    send(agent, 'use the tool')
    await waitForIdle(ctx, agent)

    expect(typesOf(agent.session.events)).toEqual([
      'agent/inbox/spliced',
      'turn/start',
      'agent/inbox/spliced',
      'step/start',
      'user/message',
      'request/header',
      'request/context',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/message',
      'tool/call',
      'tool/result',
      'step/end',
      'step/start',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/chunk',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    const call = agent.session.events.find(event => event.type === 'tool/call')
    const result = agent.session.events.find(event => event.type === 'tool/result')
    expect(result?.sourceEventSeqs).toEqual([call?.seq])
    expect(result?.type === 'tool/result' && result.data).toMatchObject({ turn: 1, step: 1 })
    const anchors = agent.session.events.filter(event => event.type === 'assistant/message')
    expect(anchors.map(event => event.sourceEventSeqs)).toEqual([[7, 8, 9, 10, 11, 12], [18, 19, 20, 21, 22, 23, 24, 25]])
    // Recorded against the loop as it was before the turn-runner seam landed:
    // routing a default step through the `dsh` runner must not move one byte.
    expect(transcript(agent.session.events)).toMatchInlineSnapshot(`
      "[
        {
          "type": "agent/inbox/spliced",
          "seq": 0,
          "data": {
            "target": "next-turn",
            "start": 0,
            "inserted": [
              {
                "content": [
                  {
                    "type": "text",
                    "text": "use the tool"
                  }
                ],
                "source": {
                  "kind": "user"
                },
                "role": "user",
                "id": "<uuid>"
              }
            ]
          }
        },
        {
          "type": "turn/start",
          "seq": 1,
          "data": {
            "turn": 1
          }
        },
        {
          "type": "agent/inbox/spliced",
          "seq": 2,
          "data": {
            "target": "next-turn",
            "start": 0,
            "removedCount": 1,
            "inserted": []
          }
        },
        {
          "type": "step/start",
          "seq": 3,
          "data": {
            "turn": 1,
            "step": 1
          }
        },
        {
          "type": "user/message",
          "seq": 4,
          "data": {
            "content": [
              {
                "type": "text",
                "text": "use the tool"
              }
            ],
            "source": {
              "kind": "user"
            },
            "role": "user",
            "id": "<uuid>"
          },
          "surfaceOp": "append"
        },
        {
          "type": "request/header",
          "seq": 5,
          "data": {
            "header": {
              "config": {
                "provider": "mock",
                "model": "mock"
              },
              "system": "You are an AI agent powered by DeepSeek Harness.",
              "tools": [
                {
                  "name": "echo",
                  "description": "echo the input",
                  "parameters": {
                    "type": "object",
                    "properties": {}
                  }
                }
              ]
            },
            "reason": "initial"
          }
        },
        {
          "type": "request/context",
          "seq": 6,
          "data": {
            "provider": "mock",
            "model": "mock"
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 7,
          "data": {
            "turn": 1,
            "step": 1,
            "chunk": {
              "type": "block-start",
              "index": 0,
              "blockType": "tool-call"
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 8,
          "data": {
            "turn": 1,
            "step": 1,
            "chunk": {
              "type": "tool-call-delta",
              "index": 0,
              "id": "c1",
              "name": "echo",
              "argumentsDelta": "{}"
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 9,
          "data": {
            "turn": 1,
            "step": 1,
            "chunk": {
              "type": "tool-call-delta",
              "index": 0,
              "id": "c1",
              "argumentsDelta": ""
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 10,
          "data": {
            "turn": 1,
            "step": 1,
            "chunk": {
              "type": "block-end",
              "index": 0,
              "block": {
                "type": "tool-call",
                "id": "c1",
                "name": "echo",
                "arguments": "{}"
              }
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 11,
          "data": {
            "turn": 1,
            "step": 1,
            "chunk": {
              "type": "usage",
              "usage": {
                "inputTokens": 10,
                "outputTokens": 5
              }
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 12,
          "data": {
            "turn": 1,
            "step": 1,
            "chunk": {
              "type": "finish",
              "reason": {
                "kind": "tool-calls"
              }
            }
          }
        },
        {
          "type": "assistant/message",
          "seq": 13,
          "data": {
            "turn": 1,
            "step": 1,
            "message": {
              "role": "assistant",
              "content": [
                {
                  "type": "tool-call",
                  "id": "c1",
                  "name": "echo",
                  "arguments": "{}"
                }
              ],
              "source": {
                "kind": "model",
                "provider": "mock",
                "model": "mock"
              },
              "id": "<uuid>"
            },
            "usage": {
              "inputTokens": 10,
              "outputTokens": 5
            }
          },
          "sourceEventSeqs": [
            7,
            8,
            9,
            10,
            11,
            12
          ],
          "surfaceOp": "append"
        },
        {
          "type": "tool/call",
          "seq": 14,
          "data": {
            "turn": 1,
            "step": 1,
            "callId": "c1",
            "name": "echo",
            "arguments": "{}"
          }
        },
        {
          "type": "tool/result",
          "seq": 15,
          "data": {
            "turn": 1,
            "step": 1,
            "message": {
              "source": {
                "kind": "tool",
                "callId": "c1"
              },
              "content": [
                {
                  "type": "tool-result",
                  "toolCallId": "c1",
                  "content": [
                    {
                      "type": "text",
                      "text": "echoed"
                    }
                  ],
                  "isError": false
                }
              ],
              "role": "user",
              "id": "<uuid>"
            }
          },
          "sourceEventSeqs": [
            14
          ],
          "surfaceOp": "append"
        },
        {
          "type": "step/end",
          "seq": 16,
          "data": {
            "turn": 1,
            "step": 1
          }
        },
        {
          "type": "step/start",
          "seq": 17,
          "data": {
            "turn": 1,
            "step": 2
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 18,
          "data": {
            "turn": 1,
            "step": 2,
            "chunk": {
              "type": "block-start",
              "index": 0,
              "blockType": "text"
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 19,
          "data": {
            "turn": 1,
            "step": 2,
            "chunk": {
              "type": "text-delta",
              "index": 0,
              "text": "d"
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 20,
          "data": {
            "turn": 1,
            "step": 2,
            "chunk": {
              "type": "text-delta",
              "index": 0,
              "text": "o"
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 21,
          "data": {
            "turn": 1,
            "step": 2,
            "chunk": {
              "type": "text-delta",
              "index": 0,
              "text": "n"
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 22,
          "data": {
            "turn": 1,
            "step": 2,
            "chunk": {
              "type": "text-delta",
              "index": 0,
              "text": "e"
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 23,
          "data": {
            "turn": 1,
            "step": 2,
            "chunk": {
              "type": "block-end",
              "index": 0,
              "block": {
                "type": "text",
                "text": "done"
              }
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 24,
          "data": {
            "turn": 1,
            "step": 2,
            "chunk": {
              "type": "usage",
              "usage": {
                "inputTokens": 10,
                "outputTokens": 4
              }
            }
          }
        },
        {
          "type": "assistant/chunk",
          "seq": 25,
          "data": {
            "turn": 1,
            "step": 2,
            "chunk": {
              "type": "finish",
              "reason": {
                "kind": "stop"
              }
            }
          }
        },
        {
          "type": "assistant/message",
          "seq": 26,
          "data": {
            "turn": 1,
            "step": 2,
            "message": {
              "role": "assistant",
              "content": [
                {
                  "type": "text",
                  "text": "done"
                }
              ],
              "source": {
                "kind": "model",
                "provider": "mock",
                "model": "mock"
              },
              "id": "<uuid>"
            },
            "usage": {
              "inputTokens": 10,
              "outputTokens": 4
            }
          },
          "sourceEventSeqs": [
            18,
            19,
            20,
            21,
            22,
            23,
            24,
            25
          ],
          "surfaceOp": "append"
        },
        {
          "type": "step/end",
          "seq": 27,
          "data": {
            "turn": 1,
            "step": 2
          }
        },
        {
          "type": "turn/end",
          "seq": 28,
          "data": {
            "turn": 1,
            "reason": {
              "kind": "completed"
            }
          }
        }
      ]"
    `)
  })
})

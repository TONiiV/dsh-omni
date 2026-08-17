/** The section's state owner: roster loads, and the two billed per-row probes. */

import { describe, expect, it, vi } from 'vitest'
import { SubagentsStore, refreshSubagentsIfLoaded } from '@deepseek-ai/dsh-client-ui-settings-subagents/client'

type Response<T> = { rpcId: string; result: { ok: true; value: T } | { ok: false; error: { message: string } } }

const ok = <T>(value: T): Response<T> => ({ rpcId: 'r', result: { ok: true, value } })
const err = <T>(message: string): Response<T> => ({ rpcId: 'r', result: { ok: false, error: { message } } })

const ROSTER = {
  providers: [
    { provider: 'codex', inheritsParentContext: false, canListModels: true, canCheckConnection: true, modelDiscovery: 'catalogue' },
    { provider: 'quiet', inheritsParentContext: true, canListModels: false, canCheckConnection: false, modelDiscovery: 'none' },
  ],
}

function bench(overrides: Record<string, unknown> = {}) {
  const api = {
    subagents: {
      providers: vi.fn((): Promise<Response<{ providers: typeof ROSTER.providers }>> =>
        Promise.resolve(ok(ROSTER))),
      discoverModels: vi.fn(() => Promise.resolve(ok({ models: [{ id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol' }] }))),
      testProvider: vi.fn(() => Promise.resolve(ok({ ok: true, detail: 'Responded: "OK"', durationMs: 12 }))),
      ...overrides,
    },
  }
  return { api, store: new SubagentsStore(api as never) }
}

const rowOf = (store: SubagentsStore, provider: string) =>
  store.store.getSnapshot().rows.find(row => row.provider === provider)

describe('roster', () => {
  it('loads one row per provider carrying its declared capabilities', async () => {
    const { store } = bench()
    await store.load()
    const state = store.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.rows.map(row => row.provider)).toEqual(['codex', 'quiet'])
    expect(rowOf(store, 'quiet')).toMatchObject({
      canListModels: false,
      canCheckConnection: false,
      inheritsParentContext: true,
      models: null,
      check: null,
    })
  })

  it('reports a failed roster read as unavailable with no rows', async () => {
    const { store } = bench({ providers: vi.fn(() => Promise.resolve(err('host is down'))) })
    await store.load()
    expect(store.store.getSnapshot()).toMatchObject({ status: 'unavailable', rows: [], error: 'host is down' })
  })

  it('discards previous verdicts on reload rather than carrying them forward', async () => {
    // A roster that changed invalidates what described the old one; a stale
    // green check is worse than none.
    const { store } = bench()
    await store.load()
    await store.check('codex')
    expect(rowOf(store, 'codex')?.check).not.toBeNull()
    await store.load()
    expect(rowOf(store, 'codex')?.check).toBeNull()
  })

  it('reloads after reconnect only once a surface has asked for the roster', async () => {
    const { api, store } = bench()
    refreshSubagentsIfLoaded(store)
    expect(api.subagents.providers).not.toHaveBeenCalled()
    await store.load()
    refreshSubagentsIfLoaded(store)
    expect(api.subagents.providers).toHaveBeenCalledTimes(2)
  })
})

describe('billed probes', () => {
  it('refuses to spend on a provider that declares no capability', async () => {
    const { api, store } = bench()
    await store.load()
    await store.refresh('quiet')
    await store.check('quiet')
    expect(api.subagents.discoverModels).not.toHaveBeenCalled()
    expect(api.subagents.testProvider).not.toHaveBeenCalled()
  })

  it('collapses a concurrent gesture instead of charging twice', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { api, store } = bench({
      testProvider: vi.fn(async () => {
        await gate
        return ok({ ok: true, detail: 'Responded: "OK"', durationMs: 5 })
      }),
    })
    await store.load()
    const first = store.check('codex')
    const second = store.check('codex')
    expect(rowOf(store, 'codex')?.checking).toBe(true)
    release()
    await Promise.all([first, second])
    expect(api.subagents.testProvider).toHaveBeenCalledTimes(1)
  })

  it('keeps an empty catalogue distinguishable from never having asked', async () => {
    const { store } = bench({ discoverModels: vi.fn(() => Promise.resolve(ok({ models: [] }))) })
    await store.load()
    expect(rowOf(store, 'codex')?.models).toBeNull()
    await store.refresh('codex')
    expect(rowOf(store, 'codex')?.models).toEqual([])
  })

  it('lands a failing product verdict as a verdict, not as an error', async () => {
    const { store } = bench({
      testProvider: vi.fn(() => Promise.resolve(ok({
        ok: false, detail: 'completed the turn without an answer', durationMs: 900,
      }))),
    })
    await store.load()
    await store.check('codex')
    expect(rowOf(store, 'codex')).toMatchObject({
      check: { ok: false, detail: 'completed the turn without an answer', durationMs: 900 },
      error: null,
    })
  })

  it('lands an unprobeable provider as an error, never as health', async () => {
    const { store } = bench({ testProvider: vi.fn(() => Promise.resolve(err('no checkConnection capability'))) })
    await store.load()
    await store.check('codex')
    expect(rowOf(store, 'codex')).toMatchObject({
      check: null,
      error: 'no checkConnection capability',
    })
  })

  it('reports a thrown transport failure on the row and clears the busy flag', async () => {
    const { store } = bench({ discoverModels: vi.fn(() => Promise.reject(new Error('socket closed'))) })
    await store.load()
    await store.refresh('codex')
    expect(rowOf(store, 'codex')).toMatchObject({ refreshing: false, error: 'socket closed', models: null })
  })

  it('drops a response whose provider the latest roster no longer carries', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { api, store } = bench({
      discoverModels: vi.fn(async () => {
        await gate
        return ok({ models: [{ id: 'late' }] })
      }),
    })
    await store.load()
    const pending = store.refresh('codex')
    api.subagents.providers.mockResolvedValueOnce(ok({ providers: [] }))
    await store.load()
    release()
    await pending
    expect(store.store.getSnapshot().rows).toEqual([])
  })
})

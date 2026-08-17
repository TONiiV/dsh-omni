// @vitest-environment jsdom
/**
 * What the section shows, and — the point of the confirmation — that neither
 * billed probe reaches the Host until the user says so.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { SubagentsSection } from '../src/client/SubagentsSection.tsx'
import type { SubagentsSectionProps } from '../src/client/SubagentsSection.tsx'
import type { SubagentProviderRow, SubagentsState, SubagentsStore } from '../src/client/subagents-store.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const t = (key: keyof typeof en, params?: Record<string, unknown>): string =>
  en[key].replace(/\{(\w+)\}/g, (match, name: string) => (params && name in params ? String(params[name]) : match))

function row(overrides: Partial<SubagentProviderRow> = {}): SubagentProviderRow {
  return {
    provider: 'codex',
    inheritsParentContext: false,
    canListModels: true,
    canCheckConnection: true,
    modelDiscovery: 'probe',
    refreshing: false,
    checking: false,
    models: null,
    check: null,
    error: null,
    ...overrides,
  }
}

function mount(state: Partial<SubagentsState> = {}) {
  const store = createSnapshotStore<SubagentsState>({
    status: 'ready', rows: [row()], error: null, ...state,
  })
  const controller = {
    store,
    load: vi.fn(() => Promise.resolve()),
    refresh: vi.fn(() => Promise.resolve()),
    check: vi.fn(() => Promise.resolve()),
  } as unknown as SubagentsStore & {
    load: ReturnType<typeof vi.fn>
    refresh: ReturnType<typeof vi.fn>
    check: ReturnType<typeof vi.fn>
  }
  const props: SubagentsSectionProps = {
    controller,
    useSnapshot: bindSnapshotSelector(store),
    t,
  }
  render(<SubagentsSection {...props} />)
  return controller
}

describe('injection guard', () => {
  it('renders nothing until the slot outlet has spread a complete face', () => {
    const { container } = render(<SubagentsSection />)
    expect(container.firstChild).toBeNull()
  })
})

describe('billed actions', () => {
  it('asks before spending, and spends nothing when the user backs out', () => {
    const controller = mount()
    fireEvent.click(screen.getByRole('button', { name: en.test }))
    expect(controller.check).not.toHaveBeenCalled()
    expect(screen.getByText(en.confirmTestBody.replace('{provider}', 'codex'))).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: en.confirmCancel }))
    expect(controller.check).not.toHaveBeenCalled()
  })

  it('runs the probe only after the confirmation is accepted', () => {
    const controller = mount()
    fireEvent.click(screen.getByRole('button', { name: en.test }))
    fireEvent.click(screen.getByRole('button', { name: en.confirmRun }))
    expect(controller.check).toHaveBeenCalledWith('codex')
    expect(controller.refresh).not.toHaveBeenCalled()
  })

  it('names the cost when a refresh must probe for its answer', () => {
    const controller = mount()
    fireEvent.click(screen.getByRole('button', { name: en.refresh }))
    expect(screen.getByText(en.confirmRefreshBody.replace(/\{provider\}/g, 'codex'))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: en.confirmRun }))
    expect(controller.refresh).toHaveBeenCalledWith('codex')
  })

  it('asks nothing for a free catalogue read and runs it straight away', () => {
    // Warning about a cost that does not exist teaches the user to dismiss the
    // warning that does; a `catalogue` provider reads for free.
    const controller = mount({ rows: [row({ modelDiscovery: 'catalogue' })] })
    fireEvent.click(screen.getByRole('button', { name: en.refresh }))
    expect(screen.queryByRole('button', { name: en.confirmRun })).toBeNull()
    expect(controller.refresh).toHaveBeenCalledWith('codex')
  })

  it('still confirms a connection check on a catalogue provider, which always costs a turn', () => {
    const controller = mount({ rows: [row({ modelDiscovery: 'catalogue' })] })
    fireEvent.click(screen.getByRole('button', { name: en.test }))
    expect(controller.check).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: en.confirmRun }))
    expect(controller.check).toHaveBeenCalledWith('codex')
  })
})

describe('capability-driven controls', () => {
  it('offers no action a provider did not declare, and says why', () => {
    mount({ rows: [row({ canListModels: false, canCheckConnection: false, modelDiscovery: 'none' })] })
    expect(screen.queryByRole('button', { name: en.refresh })).toBeNull()
    expect(screen.queryByRole('button', { name: en.test })).toBeNull()
    expect(screen.getByText(en.refreshUnsupported)).toBeTruthy()
    expect(screen.getByText(en.testUnsupported)).toBeTruthy()
  })

  it('disables a control while its own probe is in flight', () => {
    mount({ rows: [row({ checking: true })] })
    expect(screen.getByRole('button', { name: en.testing })).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: en.refresh })).toHaveProperty('disabled', false)
  })
})

describe('reported results', () => {
  it('shows the provider\'s own failure text rather than a generic message', () => {
    mount({
      rows: [row({
        check: { ok: false, detail: 'Codex completed the turn without an answer', durationMs: 1200 },
      })],
    })
    expect(screen.getByText(en.testFailed)).toBeTruthy()
    expect(screen.getByText(/Codex completed the turn without an answer/)).toBeTruthy()
    expect(screen.getByText('1200 ms')).toBeTruthy()
  })

  it('distinguishes an empty catalogue from one that was never read', () => {
    const { unmount } = render(<span />)
    unmount()
    mount({ rows: [row({ models: [] })] })
    expect(screen.getByText(en.modelsEmpty)).toBeTruthy()
  })

  it('renders discovered models with only the capacities the provider disclosed', () => {
    mount({
      rows: [row({
        models: [
          { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol' },
          { id: 'claude-fable-5', contextWindow: 1_000_000, maxTokens: 64_000 },
        ],
      })],
    })
    expect(screen.getByText('gpt-5.6-sol')).toBeTruthy()
    expect(screen.getByText('GPT-5.6-Sol')).toBeTruthy()
    expect(screen.getByText(`${en.contextWindow} ${(1_000_000).toLocaleString()}`)).toBeTruthy()
    // The first model disclosed neither capacity, so neither is invented for it.
    expect(screen.queryAllByText(new RegExp(`^${en.maxTokens} `))).toHaveLength(1)
  })
})

describe('roster states', () => {
  it('requests the roster on first paint', () => {
    const controller = mount({ status: 'idle', rows: [] })
    expect(controller.load).toHaveBeenCalledTimes(1)
  })

  it('reports a failed roster read with the host message beside it', () => {
    mount({ status: 'unavailable', rows: [], error: 'host is down' })
    expect(screen.getByText(`${en.unavailable} host is down`)).toBeTruthy()
  })

  it('says so when the deployment registered no providers', () => {
    mount({ status: 'ready', rows: [] })
    expect(screen.getByText(en.empty)).toBeTruthy()
  })
})

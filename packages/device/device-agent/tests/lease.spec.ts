import { describe, expect, it, vi } from 'vitest'
import { leaseId as brandLeaseId } from '@deepseek-ai/dsh-device'
import type { DeviceLeaseEndParams, DeviceLeaseStartParams, DeviceSessionEventParams } from '@deepseek-ai/dsh-device'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { LeaseTable, LEASE_FAILURE_CODE, effectiveLeaseTtlMs } from '../src/lease.ts'
import type { LeaseExecutor } from '../src/lease.ts'

const LEASE = brandLeaseId('lease-1')

/** An executor that runs until the table stops it, which is what cancel, expiry, and shutdown all do. */
const abortingExecutor: LeaseExecutor = ({ signal }) => new Promise<void>((resolve) => {
  signal.addEventListener('abort', () => { resolve() }, { once: true })
})

function dispatch(overrides: Partial<DeviceLeaseStartParams> = {}): DeviceLeaseStartParams {
  return { leaseId: LEASE, harnessId: 'demo', task: 'do the thing', ttlMs: 60_000, ...overrides }
}

/** Collect everything the table pushed at the wire. */
function recorder(): {
  events: DeviceSessionEventParams[]
  ends: DeviceLeaseEndParams[]
  sink: { event(params: DeviceSessionEventParams): void; end(params: DeviceLeaseEndParams): void }
} {
  const events: DeviceSessionEventParams[] = []
  const ends: DeviceLeaseEndParams[] = []
  return {
    events,
    ends,
    sink: { event: (params) => { events.push(params) }, end: (params) => { ends.push(params) } },
  }
}

describe('effectiveLeaseTtlMs', () => {
  it('takes the smaller of the master lifetime and the worker cap', () => {
    expect(effectiveLeaseTtlMs(60_000, 10_000)).toBe(10_000)
    expect(effectiveLeaseTtlMs(5_000, 10_000)).toBe(5_000)
  })

  it('refuses a bound that would skip or wedge the timer', () => {
    expect(() => effectiveLeaseTtlMs(0, 10_000)).toThrow(/ttlMs must be a positive finite number/)
    expect(() => effectiveLeaseTtlMs(1_000, Number.NaN)).toThrow(/leaseTtlMs must be a positive finite number/)
  })
})

describe('LeaseTable', () => {
  it('forwards session events with the lease correlation and reports one ok outcome', async () => {
    const { events, ends, sink } = recorder()
    let settle!: () => void
    const executor: LeaseExecutor = ({ emit }) => {
      emit({ sessionId: 'session-worker-local', event: { type: 'turn/start' } as unknown as SessionEvent })
      return new Promise<void>((resolve) => { settle = resolve })
    }
    const table = new LeaseTable({ sink, executor, leaseTtlMs: 60_000 })
    table.start(dispatch())

    expect(events).toEqual([{
      sessionId: 'session-worker-local',
      event: { type: 'turn/start' },
      leaseId: LEASE,
    }])
    expect(table.progress()).toEqual([{ leaseId: LEASE, phase: 'running' }])

    settle()
    await vi.waitFor(() => { expect(ends).toEqual([{ leaseId: LEASE, outcome: 'ok' }]) })
    expect(table.progress()).toEqual([])
  })

  it('refuses a repeated lease id, which would give one dispatch two reports', () => {
    const { sink } = recorder()
    const table = new LeaseTable({ sink, executor: () => new Promise<void>(() => {}), leaseTtlMs: 60_000 })
    table.start(dispatch())
    expect(() => { table.start(dispatch()) }).toThrow(/already running/)
  })

  it('reports a cancelled outcome once, whatever the executor does afterwards', async () => {
    const { ends, sink } = recorder()
    const table = new LeaseTable({ sink, executor: abortingExecutor, leaseTtlMs: 60_000 })
    table.start(dispatch())
    table.cancel(LEASE, 'the operator drained this device')
    await vi.waitFor(() => { expect(ends).toHaveLength(1) })
    expect(ends[0]).toEqual({
      leaseId: LEASE,
      outcome: 'cancelled',
      error: { code: 'E_LEASE_CANCELLED', message: 'the operator drained this device' },
    })
    // A second cancel cannot produce a second report.
    table.cancel(LEASE, 'again')
    expect(ends).toHaveLength(1)
  })

  it('expires a lease on the worker cap even when the master asked for longer', async () => {
    const { ends, sink } = recorder()
    const table = new LeaseTable({ sink, executor: abortingExecutor, leaseTtlMs: 5 })
    table.start(dispatch({ ttlMs: 3_600_000 }))
    await vi.waitFor(() => { expect(ends).toHaveLength(1) })
    expect(ends[0]?.outcome).toBe('expired')
    expect(ends[0]?.error?.message).toContain('5ms')
  })

  it('keeps a launch failure code and generalizes anything else', async () => {
    const named = recorder()
    const namedTable = new LeaseTable({
      sink: named.sink,
      executor: () => Promise.reject(Object.assign(new Error('no harness'), { code: 'E_HARNESS_MISSING' })),
      leaseTtlMs: 60_000,
    })
    namedTable.start(dispatch())
    await vi.waitFor(() => { expect(named.ends).toHaveLength(1) })
    expect(named.ends[0]?.error?.code).toBe('E_HARNESS_MISSING')

    const plain = recorder()
    const plainTable = new LeaseTable({
      sink: plain.sink,
      executor: () => Promise.reject(new Error('the child crashed')),
      leaseTtlMs: 60_000,
    })
    plainTable.start(dispatch())
    await vi.waitFor(() => { expect(plain.ends).toHaveLength(1) })
    expect(plain.ends[0]?.error).toEqual({ code: LEASE_FAILURE_CODE, message: 'the child crashed' })
  })

  it('stops every held lease on worker shutdown', async () => {
    const { ends, sink } = recorder()
    const table = new LeaseTable({ sink, executor: abortingExecutor, leaseTtlMs: 60_000 })
    table.start(dispatch())
    table.start(dispatch({ leaseId: brandLeaseId('lease-2') }))
    table.stopAll('the worker is shutting down')
    await vi.waitFor(() => { expect(ends).toHaveLength(2) })
    expect(ends.map(end => end.outcome)).toEqual(['cancelled', 'cancelled'])
  })
})

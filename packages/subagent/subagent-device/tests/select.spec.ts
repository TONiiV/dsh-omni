import { describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, deviceId as brandDeviceId, reportedFactsFrom } from '@deepseek-ai/dsh-device'
import type { DeviceRecord, DeviceState, HarnessDeclaration } from '@deepseek-ai/dsh-device'
import { deviceStopReason, refuseDispatch } from '../src/index.ts'

function declaration(id: string): HarnessDeclaration {
  return { id, detection: 'path', path: `/usr/local/bin/${id}`, version: null, probedAt: '2026-08-16T00:00:00.000Z' }
}

function device(displayName: string, state: DeviceState, harnesses: readonly string[]): DeviceRecord {
  return {
    verified: {
      deviceId: brandDeviceId(displayName),
      tsStableID: `stable-${displayName}`,
      tsUserLogin: 'operator@example.com',
      tsNodeKey: null,
      tsDnsName: null,
      lastVerifiedAddr: '100.64.0.2',
      displayName,
      state,
      stateChangedAt: '2026-08-16T01:00:00.000Z',
      lastSeenAt: '2026-08-16T01:30:00.000Z',
      concurrencyLimit: 1,
      pairedAt: '2026-08-15T00:00:00.000Z',
      pairedBy: null,
      revokedAt: null,
      revokeReason: null,
    },
    reported: reportedFactsFrom({
      protocolVersion: PROTOCOL_VERSION,
      agentVersion: '0.1.0',
      reportedHostname: 'localhost',
      os: 'darwin',
      arch: 'arm64',
      harnesses: harnesses.map(declaration),
      suggestedConcurrency: 2,
      resumeLeases: [],
    }, '2026-08-16T01:30:00.000Z'),
  }
}

describe('refuseDispatch', () => {
  it('lets a ready device that declared the harness through', () => {
    expect(refuseDispatch([device('mac-mini', 'ready', ['claude-code'])], { requiredHarness: 'claude-code' })).toBeNull()
  })

  it('refuses a named device that did not declare the harness, and says what it did declare', () => {
    const win = device('win-box', 'ready', ['codex', 'aider'])
    const refusal = refuseDispatch([win], {
      requiredHarness: 'claude-code',
      deviceId: win.verified.deviceId,
    })
    // The code alone is a dead end: the caller must also learn what the device
    // actually has, both structurally and in the sentence the model reads.
    expect(refusal?.code).toBe('E_DEVICE_LACKS_HARNESS')
    expect(refusal?.declaredHarnesses).toEqual(['codex', 'aider'])
    expect(refusal?.message).toContain('codex, aider')
    expect(refusal?.message).toContain('claude-code')
  })

  it('names a device that declared nothing at all rather than staying silent', () => {
    const bare = device('bare-box', 'ready', [])
    const refusal = refuseDispatch([bare], { requiredHarness: 'codex', deviceId: bare.verified.deviceId })
    expect(refusal?.code).toBe('E_DEVICE_LACKS_HARNESS')
    expect(refusal?.declaredHarnesses).toEqual([])
    expect(refusal?.message).toContain('no harness')
  })

  it('refuses a quarantined or revoked device without suggesting a retry', () => {
    for (const state of ['quarantined', 'revoked'] as const) {
      const held = device('held-box', state, ['codex'])
      const refusal = refuseDispatch([held], { requiredHarness: 'codex', deviceId: held.verified.deviceId })
      expect(refusal?.code).toBe('E_DEVICE_UNAVAILABLE')
      expect(refusal?.declaredHarnesses).toEqual(['codex'])
      expect(refusal?.message).toContain('operator')
      expect(refusal?.message).toContain('2026-08-16T01:00:00.000Z')
    }
  })

  it('refuses a device that is not taking work, with its state and last sighting', () => {
    for (const state of ['offline', 'draining'] as const) {
      const idle = device('idle-box', state, ['codex'])
      const refusal = refuseDispatch([idle], { requiredHarness: 'codex', deviceId: idle.verified.deviceId })
      expect(refusal?.code).toBe('E_DEVICE_OFFLINE')
      expect(refusal?.declaredHarnesses).toEqual(['codex'])
      expect(refusal?.message).toContain(state)
      expect(refusal?.message).toContain('2026-08-16T01:30:00.000Z')
    }
  })

  it('refuses an unknown device id and lists the fleet', () => {
    const refusal = refuseDispatch([device('mac-mini', 'ready', ['codex'])], {
      requiredHarness: 'codex',
      deviceId: brandDeviceId('never-enrolled'),
    })
    expect(refusal?.code).toBe('E_NO_CAPABLE_DEVICE')
    expect(refusal?.message).toContain('mac-mini (ready, has: codex)')
  })

  it('refuses an unnamed dispatch when no online device provides the harness, and shows the fleet inventory', () => {
    const refusal = refuseDispatch([
      device('mac-mini', 'offline', ['claude-code', 'codex']),
      device('win-box', 'ready', ['codex']),
    ], { requiredHarness: 'claude-code' })
    expect(refusal?.code).toBe('E_NO_CAPABLE_DEVICE')
    expect(refusal?.declaredHarnesses).toEqual(['claude-code', 'codex'])
    expect(refusal?.message).toContain('mac-mini (offline, has: claude-code, codex)')
    expect(refusal?.message).toContain('win-box (ready, has: codex)')
  })

  it('refuses an empty fleet without pretending a device exists', () => {
    const refusal = refuseDispatch([], { requiredHarness: 'codex' })
    expect(refusal?.code).toBe('E_NO_CAPABLE_DEVICE')
    expect(refusal?.declaredHarnesses).toEqual([])
    expect(refusal?.message).toContain('none')
  })
})

describe('deviceStopReason', () => {
  it('reports only a clean finish as completed', () => {
    expect(deviceStopReason('ok')).toBe('completed')
    expect(deviceStopReason('cancelled')).toBe('aborted')
    expect(deviceStopReason('expired')).toBe('error')
    expect(deviceStopReason('failed')).toBe('error')
  })
})

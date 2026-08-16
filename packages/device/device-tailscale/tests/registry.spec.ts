import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { deviceId } from '@deepseek-ai/dsh-device'
import type { DeviceRecord, DeviceState } from '@deepseek-ai/dsh-device'
import { DeviceRegistry, REGISTRY_FORMAT_VERSION } from '@deepseek-ai/dsh-device-tailscale'

const AT = '2026-08-16T00:00:00.000Z'

let root: string

async function registryPath(): Promise<string> {
  root = await mkdtemp(join(tmpdir(), 'dsh-device-registry-'))
  return join(root, 'devices', 'registry.json')
}

function record(id: string, stable: string, state: DeviceState = 'ready'): DeviceRecord {
  return {
    verified: {
      deviceId: deviceId(id),
      tsStableID: stable,
      tsUserLogin: 'tonicistoxic@gmail.com',
      tsNodeKey: 'nodekey:dbd1056a',
      tsDnsName: 'ar-um006.tail0665ac.ts.net.',
      lastVerifiedAddr: '100.104.187.66',
      displayName: 'win-box',
      state,
      stateChangedAt: AT,
      lastSeenAt: AT,
      concurrencyLimit: 2,
      pairedAt: AT,
      pairedBy: null,
      revokedAt: null,
      revokeReason: null,
    },
    reported: null,
  }
}

afterEach(() => { root = '' })

describe('DeviceRegistry loading', () => {
  it('starts empty when no file exists yet', async () => {
    const registry = await DeviceRegistry.load(await registryPath())
    expect(registry.list()).toEqual([])
  })

  it('round-trips a record through the file', async () => {
    const path = await registryPath()
    const first = await DeviceRegistry.load(path)
    await first.put(record('dev-1', 'ntkrW7eEXb11CNTRL', 'offline'))
    const second = await DeviceRegistry.load(path)
    expect(second.byStableId('ntkrW7eEXb11CNTRL')?.verified.displayName).toBe('win-box')
    expect(second.byDeviceId(deviceId('dev-1'))?.verified.tsStableID).toBe('ntkrW7eEXb11CNTRL')
    expect(second.byDeviceId(deviceId('nope'))).toBeUndefined()
    expect(second.byStableId('nope')).toBeUndefined()
  })

  it('refuses a damaged file instead of degrading to an empty allowlist', async () => {
    const path = await registryPath()
    await DeviceRegistry.load(path)
    await writeFile(path, 'not json at all')
    await expect(DeviceRegistry.load(path)).rejects.toThrow(/is not valid JSON/)

    await writeFile(path, JSON.stringify({ formatVersion: REGISTRY_FORMAT_VERSION + 1, devices: [] }))
    await expect(DeviceRegistry.load(path)).rejects.toThrow(/expected 1/)

    await writeFile(path, JSON.stringify({ formatVersion: REGISTRY_FORMAT_VERSION }))
    await expect(DeviceRegistry.load(path)).rejects.toThrow(/no devices array/)
  })

  it('names the offending row when one is unusable', async () => {
    const path = await registryPath()
    await DeviceRegistry.load(path)
    const broken = (row: unknown): string => JSON.stringify({ formatVersion: REGISTRY_FORMAT_VERSION, devices: [row] })
    const good = record('dev-1', 'nAAA').verified

    await writeFile(path, broken(null))
    await expect(DeviceRegistry.load(path)).rejects.toThrow(/device\[0\] has no verified half/)
    await writeFile(path, broken({ verified: { ...good, deviceId: '' } }))
    await expect(DeviceRegistry.load(path)).rejects.toThrow(/has no deviceId/)
    await writeFile(path, broken({ verified: { ...good, tsStableID: 42 } }))
    await expect(DeviceRegistry.load(path)).rejects.toThrow(/has no tsStableID/)
    await writeFile(path, broken({ verified: { ...good, tsUserLogin: null } }))
    await expect(DeviceRegistry.load(path)).rejects.toThrow(/has no tsUserLogin/)
    await writeFile(path, broken({ verified: { ...good, state: 'busy' } }))
    await expect(DeviceRegistry.load(path)).rejects.toThrow(/unknown state "busy"/)
  })

  it('brings rows that outlived their connections back to offline at boot', async () => {
    const path = await registryPath()
    const first = await DeviceRegistry.load(path)
    await first.put(record('dev-ready', 'nREADY', 'ready'))
    await first.put(record('dev-drain', 'nDRAIN', 'draining'))
    await first.put(record('dev-quarantined', 'nQUAR', 'quarantined'))

    const second = await DeviceRegistry.load(path)
    expect(second.byDeviceId(deviceId('dev-ready'))?.verified.state).toBe('offline')
    expect(second.byDeviceId(deviceId('dev-drain'))?.verified.state).toBe('offline')
    expect(second.byDeviceId(deviceId('dev-quarantined'))?.verified.state).toBe('quarantined')

    const persisted = JSON.parse(await readFile(path, 'utf8')) as { devices: DeviceRecord[] }
    expect(persisted.devices.map(row => row.verified.state)).toEqual(['offline', 'offline', 'quarantined'])
  })
})

describe('DeviceRegistry writing', () => {
  it('replaces the file atomically, owner-only, leaving no temp sibling', async () => {
    const path = await registryPath()
    const registry = await DeviceRegistry.load(path)
    await registry.put(record('dev-1', 'nAAA', 'offline'))
    await registry.put(record('dev-2', 'nBBB', 'offline'))

    const written = await stat(path)
    expect(written.mode & 0o777).toBe(0o600)
    expect(await readdir(join(root, 'devices'))).toEqual(['registry.json'])
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { formatVersion: number; devices: DeviceRecord[] }
    expect(parsed.formatVersion).toBe(REGISTRY_FORMAT_VERSION)
    expect(parsed.devices).toHaveLength(2)
  })

  it('moves a device only through the lifecycle table', async () => {
    const path = await registryPath()
    const registry = await DeviceRegistry.load(path)
    await registry.put(record('dev-1', 'nAAA', 'ready'))

    const moved = await registry.transition(deviceId('dev-1'), 'connection-lost', '2026-08-16T01:00:00.000Z')
    expect(moved.verified.state).toBe('offline')
    expect(moved.verified.stateChangedAt).toBe('2026-08-16T01:00:00.000Z')

    await expect(registry.transition(deviceId('dev-1'), 'connection-lost', AT))
      .rejects.toMatchObject({ code: 'E_ILLEGAL_TRANSITION' })
    await expect(registry.transition(deviceId('absent'), 'connection-lost', AT))
      .rejects.toMatchObject({ code: 'E_NO_CAPABLE_DEVICE' })

    const reloaded = await DeviceRegistry.load(path)
    expect(reloaded.byDeviceId(deviceId('dev-1'))?.verified.state).toBe('offline')
  })

  it('keeps heartbeat arrivals in memory until the next state change commits them', async () => {
    const path = await registryPath()
    const registry = await DeviceRegistry.load(path)
    await registry.put(record('dev-1', 'nAAA', 'ready'))

    registry.touch(deviceId('dev-1'), '2026-08-16T02:00:00.000Z')
    registry.touch(deviceId('absent'), '2026-08-16T02:00:00.000Z')
    expect(registry.byDeviceId(deviceId('dev-1'))?.verified.lastSeenAt).toBe('2026-08-16T02:00:00.000Z')
    const beforeCommit = JSON.parse(await readFile(path, 'utf8')) as { devices: DeviceRecord[] }
    expect(beforeCommit.devices[0]?.verified.lastSeenAt).toBe(AT)

    await registry.transition(deviceId('dev-1'), 'connection-lost', AT)
    const afterCommit = JSON.parse(await readFile(path, 'utf8')) as { devices: DeviceRecord[] }
    expect(afterCommit.devices[0]?.verified.lastSeenAt).toBe('2026-08-16T02:00:00.000Z')
  })
})

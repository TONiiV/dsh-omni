/**
 * The master's durable device registry: the allowlist keyed by Tailscale
 * StableID, the two-half record for every enrolled device, and the only path
 * that moves one between lifecycle states.
 *
 * The file is replaced atomically (`@deepseek-ai/dsh-atomic-write`), so a
 * reader observes either the previous or the next complete allowlist and never
 * a half-written one — an allowlist truncated mid-write is an authorization
 * failure, not a display glitch. One master process owns one registry file:
 * this class holds the whole allowlist in memory, so a second writer against
 * the same path would overwrite rather than merge.
 *
 * Loading is a durable boundary: the file was written by an earlier run and is
 * the input to every admission decision, so its structure is checked rather
 * than cast, and a damaged file fails loud instead of degrading into an empty
 * allowlist that would refuse every enrolled device.
 *
 * @module @deepseek-ai/dsh-device-tailscale/registry
 */

import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { DeviceError, applyDeviceTransition } from '@deepseek-ai/dsh-device'
import type {
  DeviceId,
  DeviceRecord,
  DeviceState,
  DeviceTransitionTrigger,
  ReportedDeviceFacts,
  VerifiedDeviceFacts,
} from '@deepseek-ai/dsh-device'

/**
 * On-disk format version. A structural change bumps it and the loader refuses
 * the older file; this is a format constant, not a deployment tunable.
 */
export const REGISTRY_FORMAT_VERSION = 1

/** Permission bits for the registry file and its directory: the allowlist is operator-private. */
const REGISTRY_MODE = 0o600
const REGISTRY_DIR_MODE = 0o700

/** Every persisted lifecycle state, as data, so the loader can check one. */
const DEVICE_STATES: readonly DeviceState[] = ['offline', 'ready', 'draining', 'quarantined', 'revoked']

/** The registry file's top level. */
interface RegistryFile {
  /** {@link REGISTRY_FORMAT_VERSION} at the time of writing. */
  readonly formatVersion: number
  /** Every enrolled device, in enrollment order. */
  readonly devices: readonly DeviceRecord[]
}

/**
 * Check one loaded row far enough that it cannot corrupt an admission
 * decision, and fail loud naming the offending row otherwise.
 * @param row - one element of the loaded `devices` array.
 * @param index - its position, for the failure message.
 * @param path - the registry path, for the failure message.
 * @returns the row as a device record.
 * @throws {Error} when the row is not an object with a usable verified half.
 */
function checkedRecord(row: unknown, index: number, path: string): DeviceRecord {
  const where = `${path} device[${String(index)}]`
  const record = row as { verified?: Partial<VerifiedDeviceFacts>; reported?: ReportedDeviceFacts | null } | null
  const verified = record?.verified
  if (verified === undefined) throw new Error(`${where} has no verified half`)
  if (typeof verified.deviceId !== 'string' || verified.deviceId === '') throw new Error(`${where} has no deviceId`)
  if (typeof verified.tsStableID !== 'string' || verified.tsStableID === '') throw new Error(`${where} has no tsStableID`)
  if (typeof verified.tsUserLogin !== 'string') throw new Error(`${where} has no tsUserLogin`)
  if (!DEVICE_STATES.includes(verified.state as DeviceState)) {
    throw new Error(`${where} has unknown state ${JSON.stringify(verified.state)}`)
  }
  return record as DeviceRecord
}

/**
 * Read and check a registry file.
 * @param path - the registry file path.
 * @returns the persisted records, or an empty list when the file does not exist yet.
 * @throws {Error} when the file exists but is unreadable, not JSON, of another format version, or malformed.
 */
async function readRegistryFile(path: string): Promise<readonly DeviceRecord[]> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`device registry ${path} is not valid JSON`, { cause: error })
  }
  const file = parsed as Partial<RegistryFile> | null
  if (file?.formatVersion !== REGISTRY_FORMAT_VERSION) {
    throw new Error(
      `device registry ${path} has formatVersion ${JSON.stringify(file?.formatVersion)}, expected ${String(REGISTRY_FORMAT_VERSION)}`,
    )
  }
  if (!Array.isArray(file.devices)) throw new Error(`device registry ${path} has no devices array`)
  return file.devices.map((row, index) => checkedRecord(row, index, path))
}

/**
 * The enrolled devices this provider knows, indexed for the two lookups that
 * matter: by StableID for admission and by device id for dispatch.
 */
export class DeviceRegistry {
  private readonly byStable = new Map<string, DeviceRecord>()
  private readonly stableByDevice = new Map<DeviceId, string>()

  private constructor(private readonly path: string, records: readonly DeviceRecord[]) {
    for (const record of records) this.index(record)
  }

  /**
   * Load the registry, creating its private parent directory so the first
   * commit does not have to.
   * @param path - the registry file path.
   * @returns the loaded registry, empty when the file does not exist yet.
   * @throws {Error} when an existing file is damaged or of another format version.
   */
  static async load(path: string): Promise<DeviceRegistry> {
    await mkdir(dirname(path), { recursive: true, mode: REGISTRY_DIR_MODE })
    const registry = new DeviceRegistry(path, await readRegistryFile(path))
    await registry.reconcileBoot(new Date().toISOString())
    return registry
  }

  /**
   * Bring rows that outlived their connections back to `offline`. A master
   * that stopped while devices were `ready` or `draining` left rows claiming a
   * liveness no connection backs, and a device cannot register out of those
   * states — reconciling here keeps the persisted state and the lifecycle
   * table telling the same story.
   * @param at - ISO timestamp recorded as the reconciliation time.
   * @returns nothing, once any correction has been committed.
   */
  private async reconcileBoot(at: string): Promise<void> {
    const stale = this.list().filter(record => record.verified.state === 'ready' || record.verified.state === 'draining')
    if (stale.length === 0) return
    for (const record of stale) {
      this.index({
        ...record,
        verified: {
          ...record.verified,
          state: applyDeviceTransition(record.verified.state, 'connection-lost'),
          stateChangedAt: at,
        },
      })
    }
    await this.commit()
  }

  /**
   * Record a heartbeat's arrival time. Liveness changes far more often than
   * anything else in a row and never decides admission, so it is kept in
   * memory and committed with the next state change rather than driving a file
   * write per heartbeat; a master that stops abruptly loses only the last
   * `lastSeenAt`, and the device is offline on the next boot regardless.
   * @param deviceId - the device whose heartbeat just arrived.
   * @param at - the MASTER's ISO receive time; the worker's own clock is never used.
   */
  touch(deviceId: DeviceId, at: string): void {
    const record = this.byDeviceId(deviceId)
    if (record === undefined) return
    this.index({ ...record, verified: { ...record.verified, lastSeenAt: at } })
  }

  /**
   * Look one device up by its allowlist key.
   * @param tsStableID - the control-plane node id read by whois.
   * @returns the enrolled record, or undefined for an unknown node.
   */
  byStableId(tsStableID: string): DeviceRecord | undefined {
    return this.byStable.get(tsStableID)
  }

  /**
   * Look one device up by primary key.
   * @param deviceId - the master-issued device id.
   * @returns the enrolled record, or undefined when no such device is enrolled.
   */
  byDeviceId(deviceId: DeviceId): DeviceRecord | undefined {
    const stable = this.stableByDevice.get(deviceId)
    return stable === undefined ? undefined : this.byStable.get(stable)
  }

  /**
   * Snapshot every enrolled device.
   * @returns the records in enrollment order.
   */
  list(): readonly DeviceRecord[] {
    return [...this.byStable.values()]
  }

  /**
   * Insert or replace one record and commit the file.
   * @param record - the complete next state of one device.
   * @returns nothing, once the replacement has been committed.
   */
  async put(record: DeviceRecord): Promise<void> {
    this.index(record)
    await this.commit()
  }

  /**
   * Move one device through {@link applyDeviceTransition} and commit the
   * result. The table is the only path between states, so a trigger the
   * lifecycle does not allow fails here instead of being written.
   * @param deviceId - the device to move.
   * @param trigger - what happened.
   * @param at - ISO timestamp recorded as the transition time.
   * @returns the device's record after the move.
   * @throws {DeviceError} `E_NO_CAPABLE_DEVICE` when the device is not enrolled,
   *   or `E_ILLEGAL_TRANSITION` when the lifecycle forbids the move.
   */
  async transition(deviceId: DeviceId, trigger: DeviceTransitionTrigger, at: string): Promise<DeviceRecord> {
    const current = this.byDeviceId(deviceId)
    if (current === undefined) {
      throw new DeviceError(`device ${deviceId} is not enrolled, so it cannot ${trigger}`, 'E_NO_CAPABLE_DEVICE')
    }
    const state = applyDeviceTransition(current.verified.state, trigger)
    const next: DeviceRecord = {
      ...current,
      verified: { ...current.verified, state, stateChangedAt: at },
    }
    await this.put(next)
    return next
  }

  private index(record: DeviceRecord): void {
    this.byStable.set(record.verified.tsStableID, record)
    this.stableByDevice.set(record.verified.deviceId, record.verified.tsStableID)
  }

  private async commit(): Promise<void> {
    const file: RegistryFile = { formatVersion: REGISTRY_FORMAT_VERSION, devices: this.list() }
    const content = `${JSON.stringify(file, null, 2)}\n`
    await writeFileAtomic(this.path, content, { mode: REGISTRY_MODE, dirMode: REGISTRY_DIR_MODE })
  }
}

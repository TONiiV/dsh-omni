/**
 * Typed failures of the Devices layer. Every code is part of the wire and
 * model-visible contract: the master returns handshake codes in a
 * `device.register` error response, the worker returns lease-failure codes in
 * `device.lease.end`, and the dispatch consumer relays selection codes to the
 * model as a failed tool result. Route on `code`; never parse `message`.
 *
 * @module @deepseek-ai/dsh-device/error
 */

import { HarnessError } from '@deepseek-ai/dsh-llm'

/**
 * Every device failure code, in one closed data list so exhaustiveness is
 * checkable rather than remembered.
 *
 * Handshake (returned by the master on `device.register`):
 * - `E_PROTOCOL_VERSION` — the worker speaks a different protocol version.
 * - `E_DEVICE_REVOKED` — the node's allowlist entry is revoked; re-enrollment needs a new code.
 * - `E_DEVICE_IDENTITY_CHANGED` — the node's Tailscale account no longer matches the recorded one.
 * - `E_DEVICE_NOT_ENROLLED` — unknown node with no valid enrollment code; no row is created.
 * - `E_CAPABILITY_INVALID` — the capability declaration is malformed; nothing is partially accepted.
 *
 * Dispatch (raised by `ctx.devices.select`):
 * - `E_NO_CAPABLE_DEVICE` — no online device provides the required harness.
 * - `E_DEVICE_OFFLINE` — the named device is enrolled but not connected.
 * - `E_DEVICE_LACKS_HARNESS` — the named device did not have that harness accepted.
 * - `E_DEVICE_UNAVAILABLE` — the named device is quarantined or revoked; an operator must clear it.
 * - `E_DEVICE_BUSY` — the device is at its concurrency limit; the skeleton does not queue.
 *
 * Execution:
 * - `E_HARNESS_MISSING` — the worker declared a harness it could not launch; the master retracts it.
 *
 * Seam integrity (raised inside this package):
 * - `E_ILLEGAL_TRANSITION` — a state transition outside `DEVICE_TRANSITIONS` was attempted.
 * - `E_DUPLICATE_PROVIDER` — a second provider registered under an existing name.
 */
export const DEVICE_ERROR_CODES = [
  'E_PROTOCOL_VERSION',
  'E_DEVICE_REVOKED',
  'E_DEVICE_IDENTITY_CHANGED',
  'E_DEVICE_NOT_ENROLLED',
  'E_CAPABILITY_INVALID',
  'E_NO_CAPABLE_DEVICE',
  'E_DEVICE_OFFLINE',
  'E_DEVICE_LACKS_HARNESS',
  'E_DEVICE_UNAVAILABLE',
  'E_DEVICE_BUSY',
  'E_HARNESS_MISSING',
  'E_ILLEGAL_TRANSITION',
  'E_DUPLICATE_PROVIDER',
] as const

/** One member of {@link DEVICE_ERROR_CODES}. */
export type DeviceErrorCode = typeof DEVICE_ERROR_CODES[number]

/** Typed failure for the device seam, carrying one {@link DeviceErrorCode}. */
export class DeviceError extends HarnessError {
  /** Narrowed restatement of the base class's stable failure class. */
  declare readonly code: DeviceErrorCode

  constructor(message: string, code: DeviceErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'DeviceError'
  }
}

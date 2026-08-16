/**
 * The device lifecycle: the legal transition table as data, the one function
 * that applies it, and the registration adjudication that decides which
 * trigger a handshake produces.
 *
 * The table is data rather than branching code because three packages read
 * the same lifecycle — the master applies it, the worker-facing agent reacts
 * to it, and the dispatch consumer refuses work in some of its states — and a
 * transition that exists in one package's `if` chain but not another's is the
 * failure this layer cannot afford. There is deliberately no automatic path
 * out of `quarantined` or `revoked`: both mean a human must look.
 *
 * @module @deepseek-ai/dsh-device/state
 */

import { DeviceError } from './error.ts'
import type { DeviceErrorCode } from './error.ts'
import { PROTOCOL_VERSION, harnessDeclarationProblem } from './protocol.ts'
import type { DeviceRegisterParams } from './protocol.ts'
import type { DeviceId, DeviceState, VerifiedDeviceFacts } from './types.ts'

/**
 * What causes a transition. `handshake-rejected` covers every registration
 * refusal that quarantines; `manual-*` triggers come from an operator, never
 * from a wire message.
 */
export type DeviceTransitionTrigger =
  | 'register-accepted'
  | 'connection-lost'
  | 'heartbeat-timeout'
  | 'drain-requested'
  | 'handshake-rejected'
  | 'lease-drained'
  | 'undrain'
  | 'manual-clear'
  | 'manual-revoke'
  | 'manual-repair'

/** A transition's starting point; `unregistered` is the absence of a registry row. */
export type DeviceStateOrigin = DeviceState | 'unregistered'

/** One legal transition. */
export interface DeviceTransition {
  /** State the device is in, or `unregistered` before it has a row. */
  readonly from: DeviceStateOrigin
  /** What happened. */
  readonly trigger: DeviceTransitionTrigger
  /** State the device is in afterwards. */
  readonly to: DeviceState
}

/**
 * Every legal transition. A pair absent from this list is illegal, including
 * `revoked` → `ready` on `register-accepted` and `quarantined` → `ready` on
 * anything but an operator's `manual-clear` followed by a fresh registration.
 */
export const DEVICE_TRANSITIONS: readonly DeviceTransition[] = [
  { from: 'unregistered', trigger: 'register-accepted', to: 'ready' },
  { from: 'ready', trigger: 'connection-lost', to: 'offline' },
  { from: 'ready', trigger: 'heartbeat-timeout', to: 'offline' },
  { from: 'ready', trigger: 'drain-requested', to: 'draining' },
  { from: 'ready', trigger: 'handshake-rejected', to: 'quarantined' },
  { from: 'offline', trigger: 'register-accepted', to: 'ready' },
  { from: 'offline', trigger: 'handshake-rejected', to: 'quarantined' },
  { from: 'draining', trigger: 'lease-drained', to: 'offline' },
  { from: 'draining', trigger: 'connection-lost', to: 'offline' },
  { from: 'draining', trigger: 'undrain', to: 'ready' },
  { from: 'quarantined', trigger: 'manual-clear', to: 'offline' },
  { from: 'offline', trigger: 'manual-revoke', to: 'revoked' },
  { from: 'ready', trigger: 'manual-revoke', to: 'revoked' },
  { from: 'draining', trigger: 'manual-revoke', to: 'revoked' },
  { from: 'quarantined', trigger: 'manual-revoke', to: 'revoked' },
  { from: 'revoked', trigger: 'manual-revoke', to: 'revoked' },
  { from: 'revoked', trigger: 'manual-repair', to: 'ready' },
]

/**
 * Apply one trigger to one state.
 * @param from - the device's current state, or `unregistered`.
 * @param trigger - what happened.
 * @returns the state the device moves to.
 * @throws {DeviceError} `E_ILLEGAL_TRANSITION` when the pair is not in {@link DEVICE_TRANSITIONS}.
 */
export function applyDeviceTransition(from: DeviceStateOrigin, trigger: DeviceTransitionTrigger): DeviceState {
  const transition = DEVICE_TRANSITIONS.find(entry => entry.from === from && entry.trigger === trigger)
  if (transition === undefined) {
    throw new DeviceError(`device transition ${from} --${trigger}--> is not legal`, 'E_ILLEGAL_TRANSITION')
  }
  return transition.to
}

/**
 * The Tailscale control-plane facts the master read for one connection.
 * Every field here came from `whois` on the peer address, never from a
 * message the peer sent — which is why the reported half of a device record
 * cannot be passed in its place.
 */
export interface RegistrationIdentity {
  /** The peer's control-plane node id; the allowlist key. */
  readonly tsStableID: string
  /** The Tailscale account that owns the node. */
  readonly tsUserLogin: string
  /** The peer's current node key; recorded, never compared. */
  readonly tsNodeKey: string | null
  /** The peer's MagicDNS name. */
  readonly tsDnsName: string | null
  /** The verified peer address of this connection. */
  readonly remoteAddr: string
}

/** Everything the registration decision reads. */
export interface RegistrationInput {
  /** Control-plane facts for this connection. */
  readonly identity: RegistrationIdentity
  /** The worker's registration payload. */
  readonly params: DeviceRegisterParams
  /** The existing allowlist row for `identity.tsStableID`, absent when the node is unknown. */
  readonly known: VerifiedDeviceFacts | undefined
  /** Whether `params.enrollmentCode` is a present, unexpired, unredeemed code. */
  readonly enrollmentValid: boolean
}

/**
 * What the master does with one registration. `trigger` is the lifecycle
 * trigger to apply through {@link applyDeviceTransition}, or `null` when no
 * row changes state — an unknown node that is refused leaves no row at all,
 * and a revoked node stays revoked.
 */
export type RegistrationDecision =
  /** Known, allowlisted node: refresh its verified facts and admit it. */
  | { readonly kind: 'authorize'; readonly deviceId: DeviceId; readonly trigger: 'register-accepted' }
  /** Unknown node with a valid one-time code: create its row, redeem the code, and admit it. */
  | { readonly kind: 'enroll'; readonly trigger: 'register-accepted' }
  /** Refused: return `code` in the error response, relay `detail`, and close the connection. */
  | {
    readonly kind: 'reject'
    readonly code: DeviceErrorCode
    readonly trigger: DeviceTransitionTrigger | null
    readonly detail: string
  }

/**
 * Adjudicate one registration, first match wins.
 *
 * Order: protocol version, revocation, account change, capability validity,
 * then admission by allowlist or by one-time code, then refusal. Capability
 * validation sits before the two admitting branches because it is a refusal —
 * placing it after them would make it unreachable and silently accept a
 * malformed declaration from every allowlisted device.
 *
 * The Tailscale identity and the worker's payload are separate parameters
 * because only the former may decide admission; nothing in `params` can be
 * substituted for `identity`.
 * @param input - control-plane identity, worker payload, existing row, and enrollment-code validity.
 * @returns the admission or refusal, with the lifecycle trigger it implies.
 */
export function decideRegistration(input: RegistrationInput): RegistrationDecision {
  const { identity, params, known } = input
  const rejectionTrigger = known === undefined ? null : 'handshake-rejected'
  if (params.protocolVersion !== PROTOCOL_VERSION) {
    return {
      kind: 'reject',
      code: 'E_PROTOCOL_VERSION',
      trigger: rejectionTrigger,
      detail: `worker speaks protocol ${params.protocolVersion}, master speaks ${PROTOCOL_VERSION}`,
    }
  }
  if (known?.state === 'revoked') {
    return {
      kind: 'reject',
      code: 'E_DEVICE_REVOKED',
      trigger: null,
      detail: `device ${known.deviceId} was revoked; re-enrolment needs a new pairing code`,
    }
  }
  if (known !== undefined && known.tsUserLogin !== identity.tsUserLogin) {
    return {
      kind: 'reject',
      code: 'E_DEVICE_IDENTITY_CHANGED',
      trigger: 'handshake-rejected',
      detail: `node ${identity.tsStableID} now belongs to ${identity.tsUserLogin}, recorded as ${known.tsUserLogin}`,
    }
  }
  const problem = harnessDeclarationProblem(params.harnesses)
  if (problem !== null) {
    return { kind: 'reject', code: 'E_CAPABILITY_INVALID', trigger: rejectionTrigger, detail: problem }
  }
  if (known !== undefined) {
    return { kind: 'authorize', deviceId: known.deviceId, trigger: 'register-accepted' }
  }
  if (input.enrollmentValid) {
    return { kind: 'enroll', trigger: 'register-accepted' }
  }
  return {
    kind: 'reject',
    code: 'E_DEVICE_NOT_ENROLLED',
    trigger: null,
    detail: `node ${identity.tsStableID} is not enrolled and presented no usable pairing code`,
  }
}

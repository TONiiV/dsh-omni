/**
 * Service Definition for the device capability seam (`ctx.devices`): a
 * named-provider registry over worker machines reachable on a tailnet, plus
 * the two-step dispatch API — adjudicate a device, then lease it.
 *
 * Like the subagent seam and unlike the single-executor bash seam, MULTIPLE
 * providers coexist: devices are heterogeneous by nature, and a provider owns
 * one transport plus one registry. This package owns the Service Definition
 * role only. The master-side Service Provider (listener, Tailscale whois,
 * registry persistence, enrolment codes) and the model-facing Consumer that
 * delegates a turn to a device are separate packages, and every deployment
 * tunable — listen address, heartbeat interval, lease TTL, pairing-code
 * lifetime, probe timeout, harness inventory — is a Config field of those
 * packages. This one has no tunables of its own to hardcode.
 *
 * The seam splits selection from dispatch because every refusal in the
 * contract happens before any work is sent: there is no queue, no fallback
 * device, and no migration. A selection that cannot be made is a typed
 * failure the Consumer relays to the model, never a silent wait.
 *
 * @module @deepseek-ai/dsh-device
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session/types'
import { DeviceError } from './error.ts'
import type {
  DeviceId,
  DeviceLease,
  DeviceLeaseSpec,
  DeviceProvider,
  DeviceRecord,
  DeviceSelectRequest,
  DeviceSelection,
  DeviceState,
  LeaseId,
} from './types.ts'
import type { DeviceStateOrigin, DeviceTransitionTrigger } from './state.ts'

export { DeviceError, DEVICE_ERROR_CODES } from './error.ts'
export type { DeviceErrorCode } from './error.ts'
export {
  DEVICE_MESSAGE_DIRECTIONS,
  DEVICE_METHODS,
  HARNESS_DETECTIONS,
  PROTOCOL_VERSION,
  TAILNET_IPV4_CIDR,
  TAILNET_IPV6_PREFIX,
  assertHarnessDeclarations,
  deviceId,
  harnessDeclarationProblem,
  leaseId,
  reportedFactsFrom,
  revealReported,
} from './protocol.ts'
export type {
  DeviceAck,
  DeviceCapabilitiesParams,
  DeviceCapabilitiesRefreshParams,
  DeviceGoodbyeParams,
  DeviceGoodbyeReason,
  DeviceHeartbeatParams,
  DeviceHelloParams,
  DeviceLeaseCancelParams,
  DeviceLeaseEndParams,
  DeviceLeaseError,
  DeviceLeaseOutcome,
  DeviceLeaseProgress,
  DeviceLeaseRecordOutcome,
  DeviceLeaseStartParams,
  DeviceMessage,
  DeviceMessageDirection,
  DeviceMethod,
  DeviceNotificationMap,
  DeviceNotificationMessage,
  DeviceRegisterParams,
  DeviceRegisterResult,
  DeviceRequestMap,
  DeviceRequestMessage,
  DeviceSessionEventParams,
  RejectedHarness,
} from './protocol.ts'
export { DEVICE_TRANSITIONS, applyDeviceTransition, decideRegistration } from './state.ts'
export type {
  DeviceStateOrigin,
  DeviceTransition,
  DeviceTransitionTrigger,
  RegistrationDecision,
  RegistrationIdentity,
  RegistrationInput,
} from './state.ts'
export type {
  DeviceId,
  DeviceLease,
  DeviceLeaseSpec,
  DeviceProvider,
  DeviceRecord,
  DeviceSelectRequest,
  DeviceSelection,
  DeviceState,
  HarnessDeclaration,
  HarnessDetection,
  LeaseId,
  Reported,
  ReportedDeviceFacts,
  VerifiedDeviceFacts,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    devices: DeviceRuntime
  }

  interface Events {
    /**
     * A provider became resolvable in the registry.
     * @param provider - the registered provider.
     * @mode emit
     */
    'device/provider-added'(provider: DeviceProvider): void
    /**
     * A provider left the registry. Leases already returned stay holder-owned.
     * @param name - the provider name that no longer resolves.
     * @mode emit
     */
    'device/provider-removed'(name: string): void
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * One device lifecycle transition, appended by the master as it applies
     * the transition. Every transition is logged because device state gates
     * what the model may delegate, and the repository requires anything that
     * reaches a model request to be reconstructable from the log.
     */
    'device/state-changed': {
      /** The device that moved. */
      deviceId: DeviceId
      /** Its state before, or `unregistered` when the row was just created. */
      from: DeviceStateOrigin
      /** Its state after. */
      to: DeviceState
      /** What caused the move. */
      trigger: DeviceTransitionTrigger
      /** The device's operator-entered name, so a replayed log reads without the registry. */
      displayName: string
    }
    /**
     * A harness the device declared but could not launch, withdrawn from its
     * accepted set. The device gets it back only at the next registration or
     * capability refresh.
     */
    'device/capability-retracted': {
      /** The device whose declaration was withdrawn. */
      deviceId: DeviceId
      /** The harness id no longer dispatchable to it. */
      harnessId: string
      /** The lease whose failure produced the retraction. */
      leaseId: LeaseId
      /** The worker-reported failure detail. */
      reason: string
    }
  }
}

/** Named registry of device providers, with pre-dispatch selection and lease dispatch. */
export class DeviceRuntime extends Service {
  private providers = new Map<string, DeviceProvider>()

  constructor(ctx: Context) {
    super(ctx, 'devices')
  }

  /**
   * Register a provider under its name. Registration is effect-scoped and HMR
   * safe; removing a provider blocks new selections but does not revoke leases
   * already returned to their holders.
   * @param provider - the trusted provider implementation.
   * @returns the exact Cordis effect disposer.
   */
  registerProvider(provider: DeviceProvider): () => void {
    const name = provider.name
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup; direct return preserves disposer identity
    return this.ctx.effect(function* (this: DeviceRuntime) {
      if (this.providers.has(name)) {
        throw new DeviceError(`a device provider named "${name}" is already registered`, 'E_DUPLICATE_PROVIDER')
      }
      this.providers.set(name, provider)
      yield () => {
        this.providers.delete(name)
        this.ctx.emit('device/provider-removed', name)
      }
      this.ctx.emit('device/provider-added', provider)
    }.bind(this), 'devices.registerProvider()')
  }

  /**
   * Look up a provider by name.
   * @param name - the provider name.
   * @returns the provider, or undefined when absent.
   */
  getProvider(name: string): DeviceProvider | undefined {
    return this.providers.get(name)
  }

  /**
   * List registered provider names in insertion order.
   * @returns the registered names.
   */
  list(): string[] {
    return [...this.providers.keys()]
  }

  /**
   * Snapshot every known device across every registered provider, whatever
   * its state. Intended for display and for the diagnostics a refused
   * selection needs.
   * @returns the concatenated device rows, in provider registration order.
   */
  devices(): DeviceRecord[] {
    return [...this.providers.values()].flatMap(provider => [...provider.devices()])
  }

  /**
   * Adjudicate one dispatch before any work is sent. Providers are consulted
   * in registration order (or only the named one) and the first successful
   * selection wins; when every provider refuses, the first refusal is what the
   * caller sees, so the model is told why rather than that "nothing worked".
   * @param request - the required harness and any device or provider restriction.
   * @returns the device chosen for this dispatch.
   * @throws {DeviceError} the refusing provider's error, or `E_NO_CAPABLE_DEVICE`
   *   when no provider is registered at all.
   */
  select(request: DeviceSelectRequest): DeviceSelection {
    const candidates = request.provider === undefined
      ? [...this.providers.values()]
      : [this.expectProvider(request.provider)]
    let refusal: DeviceError | undefined
    for (const provider of candidates) {
      try {
        return provider.select(request)
      } catch (error) {
        if (!(error instanceof DeviceError)) throw error
        refusal ??= error
      }
    }
    if (refusal !== undefined) throw refusal
    throw new DeviceError(
      `no device provider is registered, so no device provides harness "${request.requiredHarness}"`,
      'E_NO_CAPABLE_DEVICE',
    )
  }

  /**
   * Send an adjudicated selection to its device as a lease.
   * @param selection - a selection this service returned.
   * @param spec - the work, its working directory, its lifetime, and the event sink.
   * @returns the dispatched lease once its device has accepted it.
   * @throws {DeviceError} `E_NO_CAPABLE_DEVICE` when the selection's provider has left the registry.
   */
  startLease(selection: DeviceSelection, spec: DeviceLeaseSpec): Promise<DeviceLease> {
    return this.expectProvider(selection.provider).startLease(selection, spec)
  }

  /** Resolve a provider by name for dispatch, or fail loud. */
  private expectProvider(name: string): DeviceProvider {
    const provider = this.providers.get(name)
    if (provider === undefined) {
      throw new DeviceError(`no device provider registered for "${name}"`, 'E_NO_CAPABLE_DEVICE')
    }
    return provider
  }
}

export default DeviceRuntime

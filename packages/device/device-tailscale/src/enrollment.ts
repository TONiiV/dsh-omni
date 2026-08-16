/**
 * One-time pairing codes: the single moment a node that is not on the
 * allowlist can get onto it.
 *
 * A code is issued by an operator, presented once in `device.register`, and
 * redeemed there; every later connection from that node is admitted by its
 * StableID alone. Codes are deliberately held in memory only. Their whole
 * purpose is to be short-lived, and a restart that invalidates outstanding
 * codes fails in the safe direction — the operator issues another one, whereas
 * a persisted code outliving the operator's intent is a standing way onto the
 * allowlist.
 *
 * @module @deepseek-ai/dsh-device-tailscale/enrollment
 */

import { randomBytes } from 'node:crypto'

/** Entropy per code. A pairing code is a bearer credential, so it is not a length anyone should tune down. */
const CODE_BYTES = 24

/** An issued, not yet redeemed pairing code. */
export interface EnrollmentCode {
  /** The code the operator hands to the worker. */
  readonly code: string
  /** ISO timestamp after which it is refused. */
  readonly expiresAt: string
}

/**
 * The outstanding one-time codes of one master.
 *
 * Redemption is single-use and irreversible: the code is removed before the
 * device row is created, so two workers racing the same code cannot both
 * enroll.
 */
export class EnrollmentCodes {
  private readonly outstanding = new Map<string, number>()

  /**
   * @param ttlMs - how long an issued code stays usable.
   * @param clock - current-time source, injectable so expiry is testable.
   */
  constructor(private readonly ttlMs: number, private readonly clock: () => number = Date.now) {}

  /**
   * Issue one code.
   * @returns the code and the instant it stops being accepted.
   */
  issue(): EnrollmentCode {
    const code = randomBytes(CODE_BYTES).toString('base64url')
    const expiry = this.clock() + this.ttlMs
    this.outstanding.set(code, expiry)
    return { code, expiresAt: new Date(expiry).toISOString() }
  }

  /**
   * Whether a presented code would be accepted right now. An absent, unknown,
   * already-redeemed, or expired code is all the same answer: this connection
   * has no way onto the allowlist.
   * @param code - the code from `device.register`, absent on a re-registration.
   * @returns true only for an outstanding, unexpired code.
   */
  isValid(code: string | undefined): boolean {
    if (code === undefined) return false
    const expiry = this.outstanding.get(code)
    if (expiry === undefined) return false
    if (expiry > this.clock()) return true
    this.outstanding.delete(code)
    return false
  }

  /**
   * Spend a code, so no second registration can use it.
   * @param code - the code just accepted by {@link EnrollmentCodes.isValid}.
   * @throws {Error} when the code is not outstanding, which would mean a
   *   caller redeemed without checking or two calls raced the same code.
   */
  redeem(code: string): void {
    if (!this.outstanding.delete(code)) {
      throw new Error('enrollment code was not outstanding at redemption')
    }
  }
}

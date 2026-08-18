/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-mcp-server`.
 * @module @deepseek-ai/dsh-mcp-server/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-mcp-server'

/** Cordis companion plugin name. */
export const name = 'mcp-server-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the bridge owns no registry or event stream of its own. It reads
 * `ctx.tools` per request and dispatches through `ctx.tools.execute`, whose own invariants
 * already cover the resulting `tools/result` stream.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */

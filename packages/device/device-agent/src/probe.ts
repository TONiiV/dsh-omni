/**
 * Worker-side capability probing: which of the harnesses this deployment cares
 * about are installed on this machine right now. The inventory is Config data
 * ({@link HarnessProbeSpec}) supplied by the worker's own `cordis.yml`, never a
 * table in this module — a built-in harness list is exactly the
 * deployment-varying tunable a plugin may not hardcode.
 *
 * The lookup is `which` semantics: split `PATH` on the platform separator, try
 * each `PATHEXT` suffix on Windows, require a regular file, and additionally
 * require the execute bit off Windows. A harness that is not found is simply
 * absent from the declaration — the worker declares what it has, and the
 * master's own allowlist decides what it will dispatch.
 *
 * @module @deepseek-ai/dsh-device-agent/probe
 */

import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'
import type { HarnessDeclaration } from '@deepseek-ai/dsh-device'

/** Suffixes Windows treats as executable when `PATHEXT` is unset. */
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

/** One harness the deployment asks this worker to look for. */
export interface HarnessProbeSpec {
  /** The harness id declared to the master, e.g. `claude-code`. */
  readonly id: string
  /** Executable name searched on `PATH`; omitted means the harness runs inside the worker process. */
  readonly binary?: string
  /** Arguments that print the harness version; omitted means no version is read. */
  readonly versionArgs?: readonly string[]
}

/**
 * The host facts one probe reads, passed in rather than read from `process` so
 * a probe can be exercised against a temporary directory.
 */
export interface ProbeEnvironment {
  /** Raw `PATH` value; absent or empty means nothing can be found. */
  readonly path: string | undefined
  /** Raw `PATHEXT` value; consulted on Windows only. */
  readonly pathExt: string | undefined
  /** Whether the probing host is Windows, which decides separator, suffixes, and the execute check. */
  readonly windows: boolean
}

/**
 * Read the probe environment off this process.
 * @param env - the process environment to read `PATH` and `PATHEXT` from.
 * @param platform - the host platform, which decides the Windows lookup rules.
 * @returns the facts {@link findOnPath} needs.
 */
export function hostProbeEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): ProbeEnvironment {
  return { path: env['PATH'], pathExt: env['PATHEXT'], windows: platform === 'win32' }
}

/** Whether `candidate` is a regular file this user may execute. */
function isExecutableFile(candidate: string, windows: boolean): boolean {
  try {
    if (!statSync(candidate).isFile()) return false
  } catch {
    // statSync throws only filesystem access failures here (ENOENT, ENOTDIR,
    // EACCES on the parent directory); each one means this entry is not the
    // binary, and no other error can reach a plain path stat.
    return false
  }
  if (windows) return true
  try {
    accessSync(candidate, constants.X_OK)
  } catch {
    // accessSync throws only EACCES for an existing file: it is there but this
    // user cannot run it, which is indistinguishable from absent for a probe.
    return false
  }
  return true
}

/**
 * Find one executable on `PATH`.
 * @param binary - the executable name, without any platform suffix.
 * @param env - the `PATH`, `PATHEXT`, and platform facts to search with.
 * @returns the absolute path of the first match, or `null` when nothing matches.
 */
export function findOnPath(binary: string, env: ProbeEnvironment): string | null {
  if (env.path === undefined || env.path === '') return null
  const separator = env.windows ? ';' : ':'
  const extensions = env.windows ? (env.pathExt ?? DEFAULT_PATHEXT).split(';') : ['']
  for (const directory of env.path.split(separator)) {
    if (directory === '') continue
    for (const extension of extensions) {
      const candidate = join(directory, `${binary}${extension}`)
      if (isExecutableFile(candidate, env.windows)) return candidate
    }
  }
  return null
}

/**
 * Take the first line of a harness's version output verbatim, per the
 * declaration contract: no semver parsing and no compatibility judgement.
 * @param output - the harness's raw version stdout.
 * @returns the trimmed first line, or `null` when the output carries none.
 */
export function firstLine(output: string): string | null {
  const line = output.split(/\r?\n/, 1)[0]?.trim() ?? ''
  return line === '' ? null : line
}

/** Everything a probe run needs from outside this module. */
export interface ProbeOptions {
  /** The `PATH` facts to search with. */
  readonly env: ProbeEnvironment
  /** The worker's clock, as an ISO string; recorded for display only. */
  readonly now: () => string
  /**
   * Read one found harness's version line.
   * @param spec - the Config entry being probed, carrying its `versionArgs`.
   * @param executable - the absolute path the lookup found.
   * @returns the version line, or `null` when it could not be read — never a failure.
   */
  readVersion(spec: HarnessProbeSpec, executable: string): Promise<string | null>
}

/**
 * Probe every configured harness once. Called before registration and again on
 * the master's `device.capabilities.refresh`; nothing here runs on a timer.
 * @param specs - the deployment's harness inventory.
 * @param options - the search environment, clock, and version reader.
 * @returns declarations for the harnesses that are present, in Config order.
 */
export async function probeHarnesses(
  specs: readonly HarnessProbeSpec[],
  options: ProbeOptions,
): Promise<HarnessDeclaration[]> {
  const declarations: HarnessDeclaration[] = []
  for (const spec of specs) {
    if (spec.binary === undefined) {
      declarations.push({ id: spec.id, detection: 'in-process', path: null, version: null, probedAt: options.now() })
      continue
    }
    const executable = findOnPath(spec.binary, options.env)
    if (executable === null) continue
    const version = spec.versionArgs === undefined || spec.versionArgs.length === 0
      ? null
      : await options.readVersion(spec, executable)
    declarations.push({ id: spec.id, detection: 'path', path: executable, version, probedAt: options.now() })
  }
  return declarations
}

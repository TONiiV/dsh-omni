import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findOnPath, firstLine, hostProbeEnvironment, probeHarnesses } from '../src/probe.ts'
import type { HarnessProbeSpec, ProbeEnvironment } from '../src/probe.ts'

let root: string
let installed: string
let empty: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-device-probe-'))
  installed = join(root, 'installed')
  empty = join(root, 'empty')
  for (const directory of [installed, empty]) mkdirSync(directory)
})

afterAll(() => { rmSync(root, { recursive: true, force: true }) })

describe('findOnPath', () => {
  it('finds an executable file in a PATH directory', () => {
    const executable = join(installed, 'demo-harness')
    writeFileSync(executable, '#!/bin/sh\necho demo 1.2.3\n')
    chmodSync(executable, 0o755)
    const env: ProbeEnvironment = { path: `${empty}:${installed}`, pathExt: undefined, windows: false }
    expect(findOnPath('demo-harness', env)).toBe(executable)
  })

  it('finds nothing when no PATH directory holds the binary', () => {
    const env: ProbeEnvironment = { path: empty, pathExt: undefined, windows: false }
    expect(findOnPath('absent-harness', env)).toBeNull()
  })

  it('skips a file without the execute bit off Windows', () => {
    const unreadable = join(empty, 'not-executable')
    writeFileSync(unreadable, 'data')
    chmodSync(unreadable, 0o644)
    expect(findOnPath('not-executable', { path: empty, pathExt: undefined, windows: false })).toBeNull()
    // Windows has no execute bit: the same file is a hit there, once PATHEXT
    // contributes the empty-suffix candidate the POSIX branch always tries.
    expect(findOnPath('not-executable', { path: empty, pathExt: '', windows: true })).toBe(unreadable)
  })

  it('finds nothing without a PATH', () => {
    expect(findOnPath('demo-harness', { path: undefined, pathExt: undefined, windows: false })).toBeNull()
    expect(findOnPath('demo-harness', { path: '', pathExt: undefined, windows: false })).toBeNull()
  })

  it('reads the platform facts off a process environment', () => {
    expect(hostProbeEnvironment({ PATH: '/bin', PATHEXT: '.EXE' }, 'win32'))
      .toEqual({ path: '/bin', pathExt: '.EXE', windows: true })
    expect(hostProbeEnvironment({ PATH: '/bin' }, 'darwin').windows).toBe(false)
  })
})

describe('firstLine', () => {
  it('takes the first line verbatim and reports empty output as absent', () => {
    expect(firstLine('demo 1.2.3\nextra\n')).toBe('demo 1.2.3')
    expect(firstLine('demo 1.2.3\r\nextra')).toBe('demo 1.2.3')
    expect(firstLine('\n')).toBeNull()
  })
})

describe('probeHarnesses', () => {
  const now = (): string => '2026-08-16T00:00:00.000Z'

  it('declares a configured harness that is installed, with its version line', async () => {
    const executable = join(installed, 'demo-harness')
    writeFileSync(executable, '#!/bin/sh\necho demo 1.2.3\n')
    chmodSync(executable, 0o755)
    const specs: HarnessProbeSpec[] = [{ id: 'demo', binary: 'demo-harness', versionArgs: ['--version'] }]
    const declarations = await probeHarnesses(specs, {
      env: { path: installed, pathExt: undefined, windows: false },
      now,
      readVersion: (spec, found) => Promise.resolve(`${spec.id} at ${found}`),
    })
    expect(declarations).toEqual([{
      id: 'demo',
      detection: 'path',
      path: executable,
      version: `demo at ${executable}`,
      probedAt: '2026-08-16T00:00:00.000Z',
    }])
  })

  it('declares nothing for a configured harness that is not installed', async () => {
    const specs: HarnessProbeSpec[] = [{ id: 'absent', binary: 'absent-harness', versionArgs: ['--version'] }]
    const declarations = await probeHarnesses(specs, {
      env: { path: empty, pathExt: undefined, windows: false },
      now,
      readVersion: () => Promise.reject(new Error('the version reader must not run for an absent harness')),
    })
    expect(declarations).toEqual([])
  })

  it('declares an in-process harness without touching PATH, and skips an unversioned probe', async () => {
    const declarations = await probeHarnesses(
      [{ id: 'in-process' }, { id: 'demo', binary: 'demo-harness' }],
      {
        env: { path: installed, pathExt: undefined, windows: false },
        now,
        readVersion: () => Promise.reject(new Error('no versionArgs means no version read')),
      },
    )
    expect(declarations.map(entry => [entry.id, entry.detection, entry.version])).toEqual([
      ['in-process', 'in-process', null],
      ['demo', 'path', null],
    ])
  })
})

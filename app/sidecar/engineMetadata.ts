import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readSourceBuildId } from '../../src/utils/buildProvenance.js'
import { workerTimingSync, type WorkerTimingSink } from '../shared/workerTiming.js'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))

function directSourceEngineVersion(timing?: WorkerTimingSink): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown }
    if (typeof pkg.version !== 'string') return 'unknown'
    const buildId = workerTimingSync('build_provenance_git', () => readSourceBuildId(repoRoot), timing)
    return buildId === 'unknown'
      ? 'unknown'
      : `${pkg.version}-desktop.sha${buildId}`
  } catch {
    return 'unknown'
  }
}

/**
 * Define the engine's build-metadata global when it is absent, WITHOUT running
 * the CLI bootstrap. Split out of `initializeSidecarRuntime` so an
 * observation-only worker can satisfy engine modules that read version/build
 * metadata without also inheriting `init()`'s live side-effects — notably its
 * fire-and-forget `initAccountPool()` (`src/entrypoints/init.ts:90`), which
 * starts periodic token refresh, quarantine probes, and a startup `touchAll()`.
 * A short-lived worker on a timer must never drive real credential rotation.
 */
export function ensureEngineMacro(timing?: WorkerTimingSink): void {
  // The compiled sidecar receives MACRO through Bun's build defines. Dev runs
  // this TypeScript entrypoint directly, so mirror entrypoints/cli.tsx before
  // any first-turn code reads version/build metadata.
  if (typeof MACRO === 'undefined') {
    ;(
      globalThis as {
        MACRO?: {
          VERSION: string
          BUILD_TIME: string
          PACKAGE_URL?: string
          FEEDBACK_CHANNEL?: string
        }
      }
    ).MACRO = {
      VERSION: workerTimingSync('build_metadata', () => directSourceEngineVersion(timing), timing),
      BUILD_TIME: new Date().toISOString(),
      PACKAGE_URL: 'claude-code-source-snapshot',
      FEEDBACK_CHANNEL: 'github',
    }
  }
}

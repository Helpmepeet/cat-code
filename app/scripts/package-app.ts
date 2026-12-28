import { createPackage, getRawHeader } from '@electron/asar'
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses'
/**
 * Build the double-clickable Cat Code application (P5-1).
 *
 *   bun run --cwd app package
 *
 * Builds an Apple Silicon macOS `.app` identified by `com.catcode.desktop`,
 * versioned by git SHA rather than a release number.
 *
 * The one hard requirement is that the result runs with no checkout. Development
 * spawns the sidecar as repository TypeScript under `bun` off PATH, so the
 * packaging step compiles the sidecar and its whole engine graph into a single
 * standalone Bun executable that ships inside the bundle
 * (`app/sidecar/packagedEntry.ts` selects the mode). The engine's pinned
 * ripgrep companion ships beside it; no package-manager dependency is involved.
 * `bun build --compile` is the same mechanism `scripts/build.ts` already uses
 * for `cli-dev`, and the assembly below is `cp` plus PlistBuddy plus `codesign`,
 * exactly as `prepare-dev-electron.ts` does for the dev binary.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { SIDECAR_RUNTIME_ARGS, PACKAGED_SIDECAR_BINARY } from '../main/mainDecisions.js'
import { scanPackagedBundle, formatBundleScanFindings } from './packagedBundleScan.js'
import { buildPngIcnsFromIconset } from './pngIcns.js'
import { buildImageRuntime } from '../../scripts/buildImageRuntime.js'
import { BUNDLED_RIPGREP_SHA256 } from '../../src/utils/bundledRipgrep.js'
import { MINIMUM_MACOS_VERSION, verifyMacOSCompatibility } from './macosCompatibility.js'

const here = dirname(fileURLToPath(import.meta.url))
const appRoot = join(here, '..')
const repoRoot = join(appRoot, '..')

/** LOCAL-USE-CONTRACT §2. macOS keys per-app state to this; do not change it. */
const BUNDLE_ID = 'com.catcode.desktop'
const APP_NAME = 'Cat Code'
/** LOCAL-USE-CONTRACT §4: one deterministic output path, wiped every build. */
const OUT_DIR = join(appRoot, 'dist-app')
const APP_BUNDLE = join(OUT_DIR, `${APP_NAME}.app`)
const CONTENTS = join(APP_BUNDLE, 'Contents')
const RESOURCES = join(CONTENTS, 'Resources')
/** Electron loads `Contents/Resources/app/` and reads `main` from its package.json. */
const APP_PAYLOAD = join(RESOURCES, 'app')
const PACKAGED_RIPGREP = join(RESOURCES, 'bin', 'rg')
const RIPGREP_SOURCE = join(repoRoot, 'src', 'vendor', 'ripgrep', 'arm64-darwin', 'rg')
// Official ripgrep 15.2.0 aarch64-apple-darwin release binary.
// Release archive SHA-256: 3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4
const RIPGREP_SHA256 = BUNDLED_RIPGREP_SHA256['arm64-darwin']

function run(
  cmd: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; quiet?: boolean } = {},
): void {
  const { quiet, ...spawnOptions } = options
  const result = spawnSync(cmd, args, {
    stdio: quiet ? ['ignore', 'ignore', 'pipe'] : 'inherit',
    ...spawnOptions,
  })
  if (result.status !== 0) {
    if (quiet && result.stderr) process.stderr.write(result.stderr.toString())
    throw new Error(`${cmd} ${args.join(' ')} failed (exit ${result.status})`)
  }
}

function capture(cmd: string, args: string[]): string | null {
  const result = spawnSync(cmd, args, { encoding: 'utf8', cwd: repoRoot })
  if (result.status !== 0) return null
  return result.stdout.trim() || null
}

function plistSet(plist: string, key: string, value: string): void {
  // Set fails on a key the stock Info.plist does not already carry, so fall
  // back to Add. Both are stock macOS tooling.
  const set = spawnSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist], {
    stdio: 'ignore',
  })
  if (set.status === 0) return
  run('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, plist])
}

/**
 * Version authority (LOCAL-USE-CONTRACT §3). The SHA is the identity; the
 * numeric version stays `0.0.0` because "not independently versioned" is the
 * true statement and a made-up release number would not be.
 */
function buildStamp(): { commitId: string; buildId: string; dirty: boolean } {
  const commitId = capture('git', ['rev-parse', 'HEAD']) ?? 'unknown'
  const dirty = (capture('git', ['status', '--porcelain']) ?? '') !== ''
  const short = commitId === 'unknown' ? 'unknown' : commitId.slice(0, 8)
  return { commitId, buildId: dirty ? `${short}-dirty` : short, dirty }
}

function buildRenderer(): void {
  console.log('[package] renderer')
  run('bun', ['run', 'renderer:build'], { cwd: appRoot })
}

function buildMainAndPreload(stamp: { commitId: string; buildId: string }): void {
  console.log('[package] main + preload')
  // The two ids reach a double-clicked app only as build-time constants: a GUI
  // launch inherits no shell environment, so `main.ts`'s reads of
  // `process.env.CATCODE_BUILD_ID`/`CATCODE_COMMIT_ID` would be undefined
  // forever otherwise (LOCAL-USE-CONTRACT §3 named this the gap to close).
  run('bun', ['run', join(here, 'build-electron.ts')], {
    env: {
      ...process.env,
      CATCODE_BUILD_ID: stamp.buildId,
      CATCODE_COMMIT_ID: stamp.commitId,
    },
  })
}

async function buildSidecar(): Promise<void> {
  console.log('[package] sidecar (compiled, standalone)')
  mkdirSync(join(RESOURCES, 'sidecar'), { recursive: true })
  const outfile = join(RESOURCES, 'sidecar', PACKAGED_SIDECAR_BINARY)
  // Features are baked in from the SAME list the development spawn passes as
  // Bun runtime flags for the SESSION sidecar, so the packaged engine is the
  // engine that was tested. One binary serves every mode, so disposable
  // workers get those features here even though development starts
  // them without: see the divergence note on `SIDECAR_MODE_ENTRIES`.
  const features = SIDECAR_RUNTIME_ARGS.filter(arg => arg.startsWith('--feature='))
  const cmd = [
    'bun',
    'build',
    join(appRoot, 'sidecar', 'packagedEntry.ts'),
    ...(features.includes('--feature=CODE_MODE')
      ? [join(appRoot, '..', 'src', 'tools', 'REPLTool', 'runtime', 'worker.ts'), '--entry-naming=[name].[ext]']
      : []),
    '--compile',
    // Embed lazy imports as separate chunks in this same executable. Otherwise
    // even a read-only worker has to parse the entire session engine.
    '--splitting',
    '--target',
    'bun',
    '--format',
    'esm',
    '--outfile',
    outfile,
    '--packages',
    'bundle',
    '--conditions',
    'bun',
    ...features,
    // Optional native addons the engine loads defensively; they are absent from
    // this source snapshot and `scripts/build.ts` externalizes them the same way.
    '--external', '@ant/*',
    '--external', 'audio-capture-napi',
    '--external', 'image-processor-napi',
    '--external', 'modifiers-napi',
    '--external', 'url-handler-napi',
    // Mirrors `scripts/build.ts`. `USER_TYPE` folds away the internal-only
    // `require()`s that do not exist in this snapshot, and MACRO is the engine's
    // build-metadata global — `initializeRuntime.ts` shims it only when a build
    // did not define it, which is exactly this case.
    '--define', 'process.env.USER_TYPE="external"',
    '--define', 'process.env.CLAUDE_CODE_FORCE_FULL_LOGO="true"',
    '--define', 'process.env.CLAUDE_CODE_VERIFY_PLAN="false"',
    '--define', 'process.env.CCR_FORCE_BUNDLE="true"',
    '--define', `MACRO.VERSION=${JSON.stringify(engineVersion())}`,
    '--define', `MACRO.BUILD_TIME=${JSON.stringify(new Date().toISOString())}`,
    '--define', 'MACRO.PACKAGE_URL="@cat-code/desktop"',
    '--define', 'MACRO.NATIVE_PACKAGE_URL=undefined',
    '--define', 'MACRO.FEEDBACK_CHANNEL="github"',
    '--define', 'MACRO.ISSUES_EXPLAINER="This build is local-use only."',
    '--define', 'MACRO.VERSION_CHANGELOG="Local desktop build."',
  ]
  run(cmd[0]!, cmd.slice(1), { cwd: repoRoot })
  await buildImageRuntime(outfile)
}

function copyRipgrep(): void {
  console.log('[package] ripgrep (pinned arm64 companion)')
  const source = readFileSync(RIPGREP_SOURCE)
  const digest = createHash('sha256').update(source).digest('hex')
  if (digest !== RIPGREP_SHA256) {
    throw new Error(
      `vendored ripgrep checksum mismatch: expected ${RIPGREP_SHA256}, got ${digest}`,
    )
  }

  mkdirSync(dirname(PACKAGED_RIPGREP), { recursive: true })
  cpSync(RIPGREP_SOURCE, PACKAGED_RIPGREP)
  chmodSync(PACKAGED_RIPGREP, 0o755)

  const licenses = join(RESOURCES, 'licenses', 'ripgrep')
  mkdirSync(licenses, { recursive: true })
  for (const name of ['COPYING', 'LICENSE-MIT']) {
    cpSync(join(repoRoot, 'src', 'vendor', 'ripgrep', name), join(licenses, name))
  }
}

let cachedStamp: { commitId: string; buildId: string; dirty: boolean } | null = null
function stamp(): { commitId: string; buildId: string; dirty: boolean } {
  cachedStamp ??= buildStamp()
  return cachedStamp
}

/** The ENGINE's version string, which is the root package's, plus the SHA. */
function engineVersion(): string {
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
    version: string
  }
  return `${rootPkg.version}-desktop.sha${stamp().buildId}`
}

function makeIcon(): string | null {
  const source = join(appRoot, 'resources', 'icon.png')
  if (!existsSync(source)) return null
  const iconset = join(OUT_DIR, 'catcode.iconset')
  mkdirSync(iconset, { recursive: true })
  // Stock macOS tooling; no image dependency.
  // iconutil accepts the standard 10-file iconset only. In particular, a
  // standalone 64x64 pair is rejected by current macOS even though it is a
  // valid raster size; 32x32@2x supplies that representation.
  for (const size of [16, 32, 128, 256, 512]) {
    run('sips', ['-z', String(size), String(size), source, '--out', join(iconset, `icon_${size}x${size}.png`)], { quiet: true })
    run('sips', ['-z', String(size * 2), String(size * 2), source, '--out', join(iconset, `icon_${size}x${size}@2x.png`)], { quiet: true })
  }
  const icns = join(OUT_DIR, 'catcode.icns')
  const conversion = spawnSync('iconutil', ['-c', 'icns', iconset, '-o', icns], {
    encoding: 'utf8',
  })
  if (conversion.status !== 0 || !existsSync(icns)) {
    // macOS 26 currently rejects otherwise-valid iconsets, including one made
    // by extracting Electron's own ICNS. Write the same PNG-backed ICNS format
    // directly so the packaged app never silently inherits Electron's icon.
    process.stderr.write(
      '[package] iconutil unavailable; writing PNG-backed Cat Code icon\n',
    )
    writeFileSync(icns, buildPngIcnsFromIconset(iconset))
  }
  rmSync(iconset, { recursive: true, force: true })
  return icns
}

function assembleBundle(): void {
  const sourceApp = join(appRoot, 'node_modules', 'electron', 'dist', 'Electron.app')
  if (!existsSync(sourceApp)) {
    throw new Error(`electron is not installed at ${sourceApp}; run 'bun install' in app/`)
  }
  console.log('[package] bundle skeleton')
  // -Rc clones on APFS, preserving the framework's own signed structure.
  run('cp', ['-Rc', sourceApp, APP_BUNDLE])

  // The executable's BASENAME is what makes this a packaged build: Electron
  // lowercases basename(process.execPath) and reports app.isPackaged for
  // anything that is not `electron`. This is the deliberate inverse of
  // prepare-dev-electron.ts, which must keep that name to stay development.
  renameSync(join(CONTENTS, 'MacOS', 'Electron'), join(CONTENTS, 'MacOS', APP_NAME))

  // Electron's own placeholder app; it would never load once Resources/app
  // exists, and shipping it is dead weight in a bundle we scan for stowaways.
  rmSync(join(RESOURCES, 'default_app.asar'), { force: true })

  const plist = join(CONTENTS, 'Info.plist')
  plistSet(plist, 'CFBundleExecutable', APP_NAME)
  plistSet(plist, 'CFBundleName', APP_NAME)
  plistSet(plist, 'CFBundleDisplayName', APP_NAME)
  plistSet(plist, 'CFBundleIdentifier', BUNDLE_ID)
  plistSet(plist, 'LSMinimumSystemVersion', MINIMUM_MACOS_VERSION)
  plistSet(plist, 'NSUserNotificationAlertStyle', 'alert')
  // 0.0.0 per LOCAL-USE-CONTRACT §3: the commit id is the identity of record,
  // and these keys must not be dressed up to look like a release.
  plistSet(plist, 'CFBundleShortVersionString', '0.0.0')
  plistSet(plist, 'CFBundleVersion', '0.0.0')

  const icns = makeIcon()
  if (icns) {
    cpSync(icns, join(RESOURCES, 'catcode.icns'))
    rmSync(icns, { force: true })
    plistSet(plist, 'CFBundleIconFile', 'catcode.icns')
  }
}

function copyPayload(): void {
  console.log('[package] app payload')
  mkdirSync(APP_PAYLOAD, { recursive: true })

  // A generated package.json, not the repository's: the repository one carries
  // devDependencies and scripts that describe a checkout this bundle does not
  // have. `productName` is what names the Dock tile and the userData directory
  // in a packaged run, where main's IS_DEV `app.setName` never fires.
  writeFileSync(
    join(APP_PAYLOAD, 'package.json'),
    `${JSON.stringify(
      {
        name: 'cat-code-desktop',
        productName: APP_NAME,
        version: '0.0.0',
        private: true,
        type: 'module',
        main: 'main/main.js',
      },
      null,
      2,
    )}\n`,
  )

  mkdirSync(join(APP_PAYLOAD, 'main'), { recursive: true })
  cpSync(join(appRoot, 'main', 'main.js'), join(APP_PAYLOAD, 'main', 'main.js'))
  const lidAssets = join(RESOURCES, 'lid-closed')
  mkdirSync(lidAssets, { recursive: true })
  for (const name of ['helper', 'install.sh', 'uninstall.sh']) {
    cpSync(join(appRoot, 'native', 'lid-closed', 'dist', name), join(lidAssets, name))
  }

  // The PRODUCTION preload only. preload.dev.cjs carries the dev harness and has
  // no business in a bundle; the scan below fails the build if it appears.
  mkdirSync(join(APP_PAYLOAD, 'preload'), { recursive: true })
  cpSync(join(appRoot, 'preload', 'preload.cjs'), join(APP_PAYLOAD, 'preload', 'preload.cjs'))

  // main.ts resolves these relative to its own __dirname: renderer/dist/index.html
  // is PACKAGED_INDEX_PATH and resources/icon.png is APP_ICON_PATH.
  cpSync(join(appRoot, 'renderer', 'dist'), join(APP_PAYLOAD, 'renderer', 'dist'), {
    recursive: true,
  })
  mkdirSync(join(APP_PAYLOAD, 'resources'), { recursive: true })
  cpSync(join(appRoot, 'resources', 'icon.png'), join(APP_PAYLOAD, 'resources', 'icon.png'))
}

async function sealApplication(): Promise<void> {
  const archive = join(RESOURCES, 'app.asar')
  await createPackage(APP_PAYLOAD, archive)
  const hash = createHash('sha256').update(getRawHeader(archive).headerString).digest('hex')
  const plist = join(CONTENTS, 'Info.plist')
  spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Delete :ElectronAsarIntegrity', plist], { stdio: 'ignore' })
  run('/usr/libexec/PlistBuddy', ['-c', 'Add :ElectronAsarIntegrity dict', plist])
  run('/usr/libexec/PlistBuddy', ['-c', 'Add :ElectronAsarIntegrity:Resources/app.asar dict', plist])
  run('/usr/libexec/PlistBuddy', ['-c', 'Add :ElectronAsarIntegrity:Resources/app.asar:algorithm string SHA256', plist])
  run('/usr/libexec/PlistBuddy', ['-c', `Add :ElectronAsarIntegrity:Resources/app.asar:hash string ${hash}`, plist])
  await flipFuses(APP_BUNDLE, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  })
  rmSync(APP_PAYLOAD, { recursive: true })
}

// Pin the public certificate fingerprint outside the checkout so clean local
// builds share one privacy identity. Unconfigured machines still sign ad hoc.
function localSigningIdentity(): string {
  const path = join(homedir(), 'Library', 'Application Support', 'Cat Code Signing', 'identity.sha1')
  let pin: string
  try {
    pin = readFileSync(path, 'utf8').trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '-'
    throw error
  }
  if (!/^[a-f0-9]{40}$/i.test(pin)) throw new Error(`Invalid signing certificate fingerprint in ${path}`)
  return pin
}

function sign(identity: string): void {
  console.log(identity === '-' ? '[package] ad-hoc signing' : '[package] signing with pinned local certificate')
  // LOCAL-USE-CONTRACT §5: nested executables first, then the bundle. Editing
  // Info.plist and renaming the executable both invalidate the signature the
  // stock Electron bundle ships with, and an unsigned nested binary makes the
  // whole app refuse to launch.
  run('codesign', ['--sign', '-', '--force', PACKAGED_RIPGREP])
  run('codesign', ['--sign', '-', '--force', join(RESOURCES, 'sidecar', PACKAGED_SIDECAR_BINARY)])
  run('codesign', ['--sign', '-', '--force', '--deep', APP_BUNDLE])
  // The root helper validates its own narrow bridge; app rebuilds do not
  // require a different account-wide power grant.
  run('codesign', ['--sign', '-', '--force', '--options', 'runtime', join(RESOURCES, 'lid-closed', 'helper')])
  // Only the final outer signature identifies the app to macOS privacy services.
  run('/usr/bin/codesign', ['--sign', identity, '--force', APP_BUNDLE])
  const requirement = identity === '-' ? [] : ['-R', `=identifier "${BUNDLE_ID}" and certificate leaf = H"${identity}"`]
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', ...requirement, APP_BUNDLE])
  run(join(RESOURCES, 'lid-closed', 'helper'), ['--check-native'])
}

function scan(): void {
  console.log('[package] stowaway scan')
  const findings = scanPackagedBundle(APP_BUNDLE)
  if (findings.length > 0) {
    process.stderr.write(`${formatBundleScanFindings(findings)}\n`)
    throw new Error(`${findings.length} disallowed file(s) in the bundle`)
  }
  console.log('[package]   clean')
}

async function main(): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error('the local-use contract targets macOS only')
  }
  if (process.arch !== 'arm64') {
    throw new Error('the local-use contract targets arm64 only')
  }
  const identity = localSigningIdentity()
  // Wiped, never merged: a prior build's stale resource must not survive into
  // this one and make a missing input look present.
  rmSync(OUT_DIR, { recursive: true, force: true })
  mkdirSync(OUT_DIR, { recursive: true })

  const info = stamp()
  console.log(`[package] commit ${info.buildId}${info.dirty ? ' (working tree dirty)' : ''}`)

  buildRenderer()
  buildMainAndPreload(info)
  assembleBundle()
  copyPayload()
  await buildSidecar()
  copyRipgrep()
  cpSync(join(appRoot, 'licenses'), join(RESOURCES, 'licenses', 'file-previews'), { recursive: true })
  console.log(`[package] verified macOS ${MINIMUM_MACOS_VERSION}+ deployment targets for ${verifyMacOSCompatibility(CONTENTS)} native images`)
  scan()
  await sealApplication()
  sign(identity)
  scan()

  console.log(`[package] built ${APP_BUNDLE}`)
  if (info.dirty) {
    console.log('[package] note: built from a dirty working tree, so the commit id under-describes it')
  }
}

await main()

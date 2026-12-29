/**
 * Run by package-app with the macOS arm64 compiler pinned in app/bun.lock.
 * The CLI and source-based desktop development keep the repository's Bun.
 */
import { join } from 'node:path'
import { SIDECAR_RUNTIME_ARGS } from '../main/mainDecisions.js'

const [outfile, engineVersion] = process.argv.slice(2)
if (!outfile || !engineVersion) throw new Error('Expected a sidecar output path and engine version')

const appRoot = join(import.meta.dir, '..')
// All packaged modes share the session features from the development launcher.
const features = SIDECAR_RUNTIME_ARGS
  .filter(arg => arg.startsWith('--feature='))
  .map(arg => arg.slice('--feature='.length))
const entrypoints = [join(appRoot, 'sidecar', 'packagedEntry.ts')]
if (features.includes('CODE_MODE')) {
  entrypoints.push(join(appRoot, '..', 'src', 'tools', 'REPLTool', 'runtime', 'worker.ts'))
}

// Keep code loaded from disk disabled. Compile Sharp's JS into the sidecar,
// replacing its search for platform packages with a fixed native companion.
// The addon and its relative libvips path are copied by copyImageLibraries.
let linkedSharp = false
const compile = {
  outfile,
  aot: true,
  aotHarden: ['proof-checks', 'bounds-checks'],
  // AOT defaults differ from the previous standalone build.
  autoloadDotenv: true,
  autoloadBunfig: true,
}
const result = await Bun.build({
  entrypoints,
  naming: { entry: '[name].[ext]' },
  compile,
  target: 'bun',
  format: 'esm',
  packages: 'bundle',
  conditions: ['bun'],
  features: [...features, 'PACKAGED_NATIVE_SHARP'],
  plugins: [{
    name: 'sharp-native-runtime',
    setup(build) {
      build.onLoad({ filter: /[/\\]sharp[/\\]lib[/\\]sharp\.js$/ }, () => {
        linkedSharp = true
        return {
          loader: 'js',
          contents: [
            "const { dirname, join } = require('node:path')",
            "const addon = join(dirname(process.execPath), 'image-runtime', 'native', 'lib', 'sharp.node')",
            'process.dlopen(module, addon)',
          ].join('\n'),
        }
      })
    },
  }],
  // Keep these optional native dependencies and build constants in sync with scripts/build.ts.
  external: ['@ant/*', 'audio-capture-napi', 'image-processor-napi', 'modifiers-napi', 'url-handler-napi'],
  define: {
    // Match the previous Bun CLI build. AOT defaults to production, which
    // makes the desktop engine run checks for a separate native CLI install.
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV || 'development'),
    'process.env.USER_TYPE': '"external"',
    'process.env.CLAUDE_CODE_FORCE_FULL_LOGO': '"true"',
    'process.env.CLAUDE_CODE_VERIFY_PLAN': '"false"',
    'process.env.CCR_FORCE_BUNDLE': '"true"',
    'MACRO.VERSION': JSON.stringify(engineVersion),
    'MACRO.BUILD_TIME': JSON.stringify(new Date().toISOString()),
    'MACRO.PACKAGE_URL': '"@cat-code/desktop"',
    'MACRO.NATIVE_PACKAGE_URL': 'undefined',
    'MACRO.FEEDBACK_CHANNEL': '"github"',
    'MACRO.ISSUES_EXPLAINER': '"This build is local-use only."',
    'MACRO.VERSION_CHANGELOG': '"Local desktop build."',
  },
})
if (!result.success) throw new AggregateError(result.logs, 'Sidecar compilation failed')
for (const message of result.logs) console.warn(message)
if (!linkedSharp) throw new Error('Missing Sharp native binding in compiled sidecar')

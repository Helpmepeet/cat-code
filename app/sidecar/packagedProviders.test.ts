import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Exercise the real constructors in an ahead-of-time compiled executable
// without making a request.
test.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')('AOT sidecars retain the AWS proxy and Bedrock constructors', () => {
  const root = resolve(import.meta.dir, '../..')
  const compiler = join(root, 'app', 'node_modules', '@oven', 'bun-darwin-aarch64', 'bin', 'bun')
  const dir = mkdtempSync(join(tmpdir(), 'cat-aot-providers-'))
  try {
    const entry = join(dir, 'providers.js')
    const executable = join(dir, 'providers')
    writeFileSync(entry, `
      globalThis.MACRO = { VERSION: 'test' }
      const { enableConfigs } = await import(${JSON.stringify(join(root, 'src/utils/config.ts'))})
      enableConfigs()
      const { getAWSClientProxyConfig } = await import(${JSON.stringify(join(root, 'src/utils/proxy.ts'))})
      const { requestHandler } = await getAWSClientProxyConfig()
      if (typeof requestHandler.handle !== 'function') throw Error('Missing proxy handler')
      requestHandler.destroy()
      const { createBedrockRuntimeClient } = await import(${JSON.stringify(join(root, 'src/utils/model/bedrock.ts'))})
      const client = await createBedrockRuntimeClient()
      if (typeof client.config.requestHandler.handle !== 'function') throw Error('Missing Bedrock handler')
      client.destroy()
      process.exit(0)
    `)
    const build = Bun.spawnSync([
      compiler, 'build', entry, '--compile', '--aot', '--aot-harden=proof-checks,bounds-checks', '--target=bun',
      '--format=esm', '--outfile', executable, '--define', 'process.env.USER_TYPE="external"',
      '--external', '@ant/*', '--external', 'audio-capture-napi', '--external', 'image-processor-napi',
      '--external', 'modifiers-napi', '--external', 'url-handler-napi',
    ], { cwd: root, timeout: 120_000 })
    expect(build.exitCode, build.stderr.toString()).toBe(0)
    const run = Bun.spawnSync([executable], {
      cwd: dir,
      timeout: 15_000,
      env: {
        PATH: '/usr/bin:/bin', HOME: dir, CLAUDE_CONFIG_DIR: dir,
        CLAUDE_CODE_SIMPLE: '1', DISABLE_TELEMETRY: '1', HTTPS_PROXY: 'http://127.0.0.1:1',
        AWS_EC2_METADATA_DISABLED: 'true', CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
      },
    })
    expect(run.exitCode, run.stderr.toString()).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 150_000)

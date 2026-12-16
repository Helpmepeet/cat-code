import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getImageCreator } from '../FileReadTool/imageProcessor.js'

test('named Read returns compressed PNG metadata without dimensions and delivers both reviewed images', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'script-media-metadata-')))
  const workspace = join(root, 'workspace')
  const config = join(root, 'config')
  try {
    await Promise.all([mkdir(workspace), mkdir(config)])
    const createImage = await getImageCreator()
    const png = (width: number, height: number, compressionLevel: number) => createImage({
      create: { width, height, channels: 3, background: { r: 200, g: 0, b: 0 } },
    }).png({ compressionLevel }).toBuffer()
    const [large, small] = await Promise.all([png(256, 256, 0), png(16, 16, 9)])
    await Promise.all([
      writeFile(join(config, 'fixture-grant-read'), ''),
      writeFile(join(workspace, 'large.png'), large),
      writeFile(join(workspace, 'small.png'), small),
    ])
    // The existing isolated fixture accepts arbitrary Script source and records
    // both the real engine transcript and the image count at the mock provider.
    const fixture = new URL('../../app-runtime/codeModeShellText.fixture.ts', import.meta.url).pathname
    const child = Bun.spawn([process.execPath, '--feature=CODE_MODE', fixture], {
      cwd: workspace, stdout: 'pipe', stderr: 'pipe',
      env: {
        PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin',
        HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: config, XDG_CONFIG_HOME: config,
        ANTHROPIC_API_KEY: 'isolated-fixture-not-a-credential', CLAUDE_CODE_USE_OPENAI: '0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: '2000',
        CODE_MODE_SHELL_TEST_ROOT: root,
        CODE_MODE_SHELL_TEST_SOURCE: [
          'const compressed = await Read({file_path:"large.png"});',
          'const unchanged = await Read({file_path:"small.png"});',
          'return { compressed, unchanged };',
        ].join('\n'),
      },
    })
    const timer = setTimeout(() => child.kill(), 12000)
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timer))
    if (exit !== 0) throw new Error(`Script media fixture failed (${exit}): ${stderr}\n${stdout}`)

    const transcript = JSON.parse(await readFile(join(root, 'evidence.json'), 'utf8')) as {
      toolUseResult?: { kind?: string; status?: string; output?: string }
    }[]
    const cell = transcript.findLast(message => message.toolUseResult?.kind === 'code-mode')?.toolUseResult
    if (!cell?.output) throw new Error('Missing Script cell output')
    expect(cell.status).toBe('completed')
    expect(JSON.parse(await readFile(join(root, 'images.json'), 'utf8'))).toEqual([0, 2])
    const selected = JSON.parse(cell.output.split('\n\n[Code Mode]')[0]!)
    expect(selected).toEqual({
      compressed: { type: 'image', file: { type: 'image/png', originalSize: large.length } },
      unchanged: {
        type: 'image', file: { type: 'image/png', originalSize: small.length,
          dimensions: { originalWidth: 16, originalHeight: 16, displayWidth: 16, displayHeight: 16 } },
      },
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 15000)

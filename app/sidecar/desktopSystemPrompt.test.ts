import { expect, test } from 'bun:test'
import { buildDesktopSystemPrompt } from './desktopSystemPrompt.js'

for (const [kind, directory] of [['managed', '/workspace/chat'], ['project', undefined]] as const) {
  test(`${kind} desktop prompt explains the session browser and touch hand-back`, () => {
    const prompt = buildDesktopSystemPrompt({ name: null, createdByName: null, createdById: null }, directory)
    for (const tool of ['BrowserNavigate', 'BrowserRead', 'BrowserAct', 'BrowserScreenshot']) expect(prompt).toContain(tool)
    expect(prompt).toContain('localhost pages and local HTML files')
    expect(prompt).toContain('touch the page to take over')
    expect(prompt).toContain('next message hands it back')
  })

  test(`${kind} desktop prompt routes external browser and native control to the supported MCP`, () => {
    const prompt = buildDesktopSystemPrompt({ name: null, createdByName: null, createdById: null }, directory)
    expect(prompt).toContain('Prefer a dedicated tool, CLI or API')
    expect(prompt).toContain('When the user requests UI interaction or the task needs it')
    expect(prompt).toContain('use the codex-computer-use MCP tools for public websites, signed-in browser sessions and native macOS apps')
    for (const tool of ['mcp__codex-computer-use__computer_use_status', 'mcp__codex-computer-use__js']) expect(prompt).toContain(tool)
    expect(prompt).toContain('directly when available')
    expect(prompt).toContain('ToolSearch when deferred')
    expect(prompt).toContain('Do not load the cua-driver skill or start or use cua-driver through Bash or MCP')
    expect(prompt).toContain('unless the user explicitly requests that driver, even if a skill recommends it')
  })

  test(`${kind} desktop prompt stops blocked UI operations without stopping MCP maintenance`, () => {
    const prompt = buildDesktopSystemPrompt({ name: null, createdByName: null, createdById: null }, directory)
    expect(prompt).toContain('stop the blocked UI operation and report why')
    expect(prompt).toContain('Do not switch to cua-driver or another tool to carry out the blocked operation')
    expect(prompt).toContain('does not stop you from diagnosing or maintaining the configured MCP when the user asks')
    expect(prompt).toContain('Preserve authorization checks')
    expect(prompt).not.toContain('If computer use is disabled or refused, stop;')
  })

  test(`${kind} desktop prompt does not request screenshots to populate the panel`, () => {
    const prompt = buildDesktopSystemPrompt({ name: null, createdByName: null, createdById: null }, directory)
    expect(prompt).not.toContain('Capture the task')
    expect(prompt).not.toContain('getAXStateAndScreenshot()')
    expect(prompt).not.toContain('keep image output enabled')
  })

  test(`${kind} desktop prompt keeps metadata maintenance small and descriptions stable`, () => {
    const prompt = buildDesktopSystemPrompt({ name: null, createdByName: null, createdById: null }, directory)
    expect(prompt).toContain('.cat-code/project.json')
    expect(prompt).toContain('once per conversation')
    expect(prompt).toContain('if the file is missing or its description is empty')
    expect(prompt).not.toContain('description or aliases are empty')
    expect(prompt).toContain("The description captures the project's core purpose")
    expect(prompt).toContain('add it as an alias if the intended workspace is clear')
    expect(prompt).toContain('preserve unrelated fields')
    expect(prompt).not.toContain('UpdateProjectMetadata')
    expect(prompt).not.toContain('Learn aliases actively early on')
  })
}

test('managed project selection uses paths and honors the configured instruction mode', () => {
  const prompt = buildDesktopSystemPrompt({ name: null, createdByName: null, createdById: null }, '/workspace/chat')
  expect(prompt).toContain('exact project path')
  expect(prompt).toContain('configured Project instructions mode')
  expect(prompt).toContain('aliases, descriptions, and paths')
  expect(prompt).not.toContain('known-project handle')
})

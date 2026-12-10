import { expect, test } from 'bun:test'
import React from 'react'
import { REPL_TOOL_NAME } from '../../tools/REPLTool/constants.js'
import { createAssistantMessage, normalizeMessages } from '../../utils/messages.js'
import { renderToString } from '../../utils/staticRender.js'
import { getScriptSourcePreview, ScriptSourceRow } from './ScriptSourceRow.js'

function call(name: string, id: string, input: object, isVirtual?: true) {
  return normalizeMessages([createAssistantMessage({
    content: [{ type: 'tool_use', name, id, input }],
    isVirtual,
  })])[0]!
}

test('transcript keeps Script calls as source rows, but chat still groups child actions', async () => {
  const { collapseReadSearchGroups, getScriptToolUse } = await import('../../utils/collapseReadSearch.js')
  const first = call(REPL_TOOL_NAME, 'script1', { code: 'output(1)' })
  const second = call(REPL_TOOL_NAME, 'script2', { code: 'output(2)' })
  const read = call('Read', 'read', { file_path: '/tmp/a' }, true)
  const otherRead = call('Read', 'read2', { file_path: '/tmp/b' }, true)
  const messages = [first, read, second, otherRead]

  const chat = collapseReadSearchGroups(messages, [])
  expect(chat).toHaveLength(1)
  expect(chat[0]).toMatchObject({ type: 'collapsed_read_search', readCount: 2, messages })

  const transcript = collapseReadSearchGroups(messages, [], true)
  expect(transcript).toHaveLength(4)
  expect(transcript[0]).toBe(first)
  expect(transcript[2]).toBe(second)
  expect(transcript[1]).toMatchObject({ type: 'collapsed_read_search', messages: [read] })
  expect(transcript[3]).toMatchObject({ type: 'collapsed_read_search', messages: [otherRead] })
  expect(getScriptToolUse(read)).toBeUndefined()
  expect(getScriptToolUse(call(REPL_TOOL_NAME, 'virtual', { code: 'audit' }, true))).toBeUndefined()
})

test('source preview bounds lines and characters and escapes terminal controls', () => {
  expect(getScriptSourcePreview({ code: 'first\r\n\tsecond\x1b[2J\x07' })).toEqual({
    text: 'first\n  second\\x1b[2J\\x07', truncated: false,
  })
  expect(getScriptSourcePreview({ code: 'x'.repeat(4095) + '🐈tail' })).toEqual({
    text: 'x'.repeat(4095), truncated: true,
  })
  expect(getScriptSourcePreview({ code: 'line\n'.repeat(32) + 'tail' })).toEqual({
    text: Array(32).fill('line').join('\n'), truncated: true,
  })
  expect(getScriptSourcePreview({ description: 'not source' })).toBeUndefined()
})

test('renders a discoverable disclosure and an always-open noninteractive preview', async () => {
  const input = { code: 'output("literal *source*")\n'.repeat(32) + 'omitted' }
  const closed = await renderToString(<ScriptSourceRow input={input} expanded={false} clickable />)
  expect(closed).toContain('Script source (click to show)')
  expect(closed).not.toContain('literal')
  const open = await renderToString(<ScriptSourceRow input={input} expanded clickable />)
  expect(open).toContain('Script source (click to hide)')
  expect(open).toContain('output("literal *source*")')
  expect(open).toContain('Script source truncated.')
  expect(open).not.toContain('omitted')
  const noninteractive = await renderToString(<ScriptSourceRow input={{ code: 'output(1)' }} expanded clickable={false} />)
  expect(noninteractive).toContain('output(1)')
  expect(noninteractive).not.toContain('click')
})

test('full transcript reveals the rest of the source without allowing terminal controls', async () => {
  const input = { code: 'output(1)\n'.repeat(33) + 'tail\x1b[2J' }
  const preview = await renderToString(<ScriptSourceRow input={input} expanded clickable canDump />)
  expect(preview).toContain('Press [ for the full transcript.')
  expect(preview).not.toContain('tail')
  const full = await renderToString(<ScriptSourceRow input={input} expanded clickable={false} full />)
  expect(full).toContain('tail\\x1b[2J')
  expect(full).not.toContain('truncated')
})

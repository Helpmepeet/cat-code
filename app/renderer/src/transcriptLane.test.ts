import { expect, test } from 'bun:test'
import type { NestedTranscriptRow } from './transcriptProjector.js'
import { createTranscriptLaneSelector, type ContextTransition } from './transcriptLane.js'

const base = (id: string) => ({ id, frameId: id, sessionId: 's', messageId: id, blockIndex: 0, parentToolUseId: null, children: [] })
const user = (id: string): Extract<NestedTranscriptRow, { kind: 'user-text' }> => ({ ...base(id), kind: 'user-text', role: 'user', content: id, isReplay: false })
const prose = (id: string): Extract<NestedTranscriptRow, { kind: 'assistant-text' }> => ({ ...base(id), kind: 'assistant-text', role: 'assistant', content: id })

const previousUser = user('previous-user')
const response = { ...prose('response'), phase: 'final_answer' as const }
const currentUser = user('current-user')
const stream = { ...prose('stream'), isStreaming: true as const }
const rows = [previousUser, response, currentUser, stream]
const updated = { ...stream, content: 'stream extended' }
const nextRows = [...rows.slice(0, -1), updated]
const transition: ContextTransition = { id: 'move', afterFrameId: response.frameId, cwd: '/project', binding: { kind: 'project' } }

for (const mode of ['full', 'focused'] as const) {
  test(`streaming prose in ${mode} retains unchanged lane identities`, () => {
    const select = createTranscriptLaneSelector()
    const before = select(rows, rows, 'blocks', [], mode, true)
    const after = select(nextRows, nextRows, 'blocks', [], mode, true)
    expect(after.entryKeys).toBe(before.entryKeys)
    expect(after.narration).toBe(before.narration)
    expect(after.entries[0]).toBe(before.entries[0])
    expect(after.entries.at(-1)).not.toBe(before.entries.at(-1))
    expect(after).toEqual(createTranscriptLaneSelector()(nextRows, nextRows, 'blocks', [], mode, true))
    expect(rows.at(-1)?.content).toBe('stream')
    expect(before).toEqual(createTranscriptLaneSelector()(rows, rows, 'blocks', [], mode, true))
  })

  test(`lane changes in ${mode} match fresh layouts`, () => {
    type Args = Parameters<ReturnType<typeof createTranscriptLaneSelector>>
    const withRows = (changed: readonly NestedTranscriptRow[]): Args => [changed, changed, 'blocks', [], mode, true]
    const original: Args = withRows(rows)
    const cases: [string, Args, Args?][] = [
      ['prefix identity', withRows([{ ...previousUser }, response, currentUser, updated])],
      ['prefix content', withRows([{ ...previousUser, content: 'changed' }, response, currentUser, updated])],
      ['tail phase', withRows([...rows.slice(0, -1), { ...updated, phase: 'final_answer' }])],
      ['order', withRows([currentUser, response, previousUser, updated])],
      ['length', withRows([previousUser, response, user('extra'), currentUser, updated])],
      ['settled', withRows([...rows.slice(0, -1), { ...prose('stream'), content: updated.content }])],
      ['turn live', [nextRows, nextRows, 'blocks', [], mode, false]],
      ['reasoning layout', [nextRows, nextRows, 'trail', [], mode, true]],
      ['transcript mode', [nextRows, nextRows, 'blocks', [], mode === 'full' ? 'focused' : 'full', true]],
      ['transition inserted', [nextRows, nextRows, 'blocks', [transition], mode, true]],
      ['transition removed', withRows(nextRows), [rows, rows, 'blocks', [transition], mode, true]],
    ]
    for (const [name, args, initial = original] of cases) {
      const select = createTranscriptLaneSelector()
      select(...initial)
      expect({ name, lane: select(...args) }).toEqual({ name, lane: createTranscriptLaneSelector()(...args) })
    }
  })
}

test('a move made after the answer follows the files the turn changed', () => {
  const edit = { ...base('edit'), kind: 'tool-use', toolUseId: 'edit', toolName: 'Edit', toolFamily: 'edit', input: { file_path: '/a.ts' }, status: 'success', agentCompletion: null,
    result: { content: 'ok', isError: false, diff: { filePath: '/a.ts', hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ['+a'] }] } } } as unknown as NestedTranscriptRow
  const turn = [previousUser, edit, response, currentUser]
  const { entries } = createTranscriptLaneSelector()(turn, turn, 'blocks', [transition], 'focused', false)
  expect(entries.map(entry => entry.kind)).toEqual(['item', 'focused', 'item', 'focused-files', 'transition', 'item'])
})

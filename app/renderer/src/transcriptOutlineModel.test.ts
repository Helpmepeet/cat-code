import { describe, expect, test } from 'bun:test'
import type { NestedTranscriptRow } from './transcriptProjector.js'
import { createTranscriptOutlineSelector, deriveTranscriptOutline } from './transcriptOutlineModel.js'

function row(kind: string, id: string, content = '', extra: Record<string, unknown> = {}): NestedTranscriptRow {
  return { kind, id, frameId: id, sessionId: 'session', messageId: id, blockIndex: 0,
    parentToolUseId: null, children: [], role: kind === 'user-text' ? 'user' : 'assistant',
    isReplay: false, content, ...extra } as NestedTranscriptRow
}
const prompt = (id: string, content = id, extra = {}) => row('user-text', id, content, extra)
const answer = (id: string, content = id, extra = {}) => row('assistant-text', id, content, extra)

describe('deriveTranscriptOutline', () => {
  test('deduplicates frame blocks and images without mutating rows', () => {
    const rows = [prompt('p', 'First'), prompt('block', 'First', { frameId: 'p' }),
      row('user-image', 'image', '', { frameId: 'p' }), prompt('more', 'Second', { frameId: 'p' }), answer('a')]
    const before = JSON.stringify(rows)
    expect(deriveTranscriptOutline(rows)).toEqual([
      { id: '["session","p"]', rowKey: 'p', prompt: 'First Second', answer: 'a' },
    ])
    expect(JSON.stringify(rows)).toBe(before)
  })

  test('excludes hidden, nested, synthetic, notices and question replies', () => {
    const rows = [prompt('real'), row('thinking', 'thought', 'private'),
      row('tool-use', 'tool', 'secret', { children: [prompt('child'), answer('child-answer')] }),
      prompt('nested', 'worker', { parentToolUseId: 'tool' }), answer('worker', 'worker', { agentName: 'worker' }),
      prompt('hidden', 'hidden', { isHidden: true }), row('injected-turn', 'injected'),
      row('task-notification', 'notice'), row('question-reply', 'question'),
      row('user-image', 'injected-image', '', { frameId: 'injected' }), answer('a', 'Visible')]
    expect(deriveTranscriptOutline(rows).map(entry => [entry.prompt, entry.answer])).toEqual([['real', 'Visible']])
  })

  test('owns answers only until the next prompt and prefers final phase', () => {
    expect(deriveTranscriptOutline([
      answer('orphan'), prompt('p1'), answer('comment', 'Working', { phase: 'commentary' }),
      answer('final', 'Finished', { phase: 'final_answer' }), prompt('p2'), prompt('p3'),
      answer('first', 'First fallback'), answer('later', 'Later fallback'), prompt('p4'),
    ]).map(entry => entry.answer)).toEqual(['Finished', '', 'First fallback', ''])
  })

  test('identity survives prepended history and streamed answers', () => {
    const initial = deriveTranscriptOutline([prompt('p')])[0]!
    const updated = deriveTranscriptOutline([prompt('old'), answer('old-answer'), prompt('p'), answer('stream', 'Partial', { isStreaming: true })])[1]!
    expect(updated.id).toBe(initial.id)
    expect(updated.rowKey).toBe(initial.rowKey)
    expect(updated.answer).toBe('Partial')
  })

  test('image-only prompts address actual lone and grouped renderer items', () => {
    const image = (id: string, frameId: string) => row('user-image', id, '', { frameId })
    expect(deriveTranscriptOutline([image('one', 'first'), answer('a'), image('two', 'second'), image('three', 'second')])
      .map(entry => [entry.rowKey, entry.prompt])).toEqual([
        ['one', 'Image attachment'], ['user-images:two', 'Image attachment'],
      ])
  })

  test('operator command echoes use parsed command fields, not their envelope', () => {
    expect(deriveTranscriptOutline([row('command-echo', 'cmd', '<command-message>unsafe</command-message>',
      { commandName: 'review', args: 'changes', skillFormat: false }), answer('a')])[0]!.prompt).toBe('/review changes')
  })

  test('answers keep Markdown line structure while prompts stay on one line', () => {
    const entry = deriveTranscriptOutline([prompt('p', 'Two\nlines'), answer('a', '\n## Plan\n\n- one\n- two\n')])[0]!
    expect(entry.prompt).toBe('Two lines')
    expect(entry.answer).toBe('## Plan\n\n- one\n- two')
  })

  test('huge unsafe-looking input stays bounded inert text', () => {
    const unsafe = '<script>alert(1)</script> **[link](javascript:bad)** ``` ' + 'x'.repeat(100_000)
    const entry = deriveTranscriptOutline([prompt('p', unsafe), answer('a', unsafe)])[0]!
    expect(entry.prompt.length).toBeLessThanOrEqual(240)
    expect(entry.answer.length).toBeLessThanOrEqual(240)
    expect(entry.prompt.startsWith('<script>alert(1)</script>')).toBe(true)
  })
})

describe('createTranscriptOutlineSelector', () => {
  test('streams final answers and falls back to commentary when the tail is blank', () => {
    const select = createTranscriptOutlineSelector()
    const prefix = [prompt('p'), answer('comment', 'Working', { phase: 'commentary' })]
    const rows = (content: string) => [...prefix, answer('a', content, { isStreaming: true, phase: 'final_answer' })]
    const initial = select(rows('First'))
    expect(initial).toEqual(deriveTranscriptOutline(rows('First')))
    expect(initial[0]!.answer).toBe('First')
    for (const [content, expected] of [['First answer', 'First answer'], ['   ', 'Working'], ['Done', 'Done']] as const) {
      const input = rows(content)
      const result = select(input)
      expect(result).toEqual(deriveTranscriptOutline(input))
      expect(result[0]!.answer).toBe(expected)
    }
    expect(initial[0]!.answer).toBe('First')
  })

  test('assigns the streaming tail to a previously seen prompt frame', () => {
    const select = createTranscriptOutlineSelector()
    const prefix = [prompt('first', 'First'), prompt('second', 'Second'),
      prompt('block', 'First', { frameId: 'first' })]
    for (const content of ['Hi', 'Hello', '']) {
      const rows = [...prefix, answer('a', content, { isStreaming: true })]
      const result = select(rows)
      expect(result).toEqual(deriveTranscriptOutline(rows))
      expect(result.map(entry => [entry.prompt, entry.answer])).toEqual([['First', content], ['Second', '']])
    }
  })

  test('reuses the outline when the bounded streaming preview is unchanged', () => {
    const select = createTranscriptOutlineSelector()
    const p = prompt('p')
    const initial = select([p, answer('a', 'Partial', { isStreaming: true })])
    const updated = select([p, answer('a', 'Partial answer', { isStreaming: true })])
    expect(updated[0]!.answer).toBe('Partial answer')
    expect(initial[0]!.answer).toBe('Partial')

    const full = 'x'.repeat(241)
    const bounded = select([p, answer('a', full, { isStreaming: true })])
    expect(bounded[0]!.answer).toBe('x'.repeat(239) + '…')
    expect(select([p, answer('a', full + 'more', { isStreaming: true })])).toBe(bounded)
    expect(select([p, answer('a', full + 'more text', { isStreaming: true })])).toBe(bounded)
    expect(updated[0]!.answer).toBe('Partial answer')
  })

  test('matches full derivation as the prefix and streaming tail change', () => {
    const select = createTranscriptOutlineSelector()
    const p = prompt('p', 'Question')
    const replacement = prompt('p', 'Question')
    const edited = prompt('p', 'Changed question')
    const history = [prompt('old'), answer('old-answer')]
    const earlier = answer('earlier', 'Earlier answer', { phase: 'commentary' })
    const tail = answer('a', 'Streaming answer', { isStreaming: true })
    const prefix = [...history, edited, earlier]
    const cases: NestedTranscriptRow[][] = [
      [p, tail],
      [replacement, tail],
      [edited, tail],
      [...history, edited, tail],
      [...prefix, tail],
      [...prefix, { ...tail, id: 'new', frameId: 'new' }],
      [...prefix, answer('a', 'Streaming answer', { isStreaming: true, phase: 'final_answer' })],
      [...prefix, answer('a', 'Streaming answer', { isStreaming: true, phase: 'commentary' })],
      [...prefix, { ...tail, isHidden: true }],
      [...prefix, answer('a', 'Streaming answer', { isStreaming: true, agentName: 'worker' })],
      [...prefix, answer('a', 'Streaming answer', { isStreaming: true, parentToolUseId: 'tool' })],
      [...prefix, row('thinking', 'a', 'Private thought', { isStreaming: true })],
      [...prefix, tail],
    ]
    for (const rows of cases) {
      expect(select(rows)).toEqual(deriveTranscriptOutline(rows))
    }
  })

  test('switches a common answer tail between image-free and image-containing prefixes', () => {
    const select = createTranscriptOutlineSelector()
    const prefix = [prompt('p'), prompt('excluded'), answer('hidden', '', { frameId: 'excluded', isHidden: true })]
    const tail = answer('a', 'Done')
    const images = [row('user-image', 'image1', '', { frameId: 'pics' }),
      row('user-image', 'image2', '', { frameId: 'pics' })]

    expect(select([...prefix, tail]).map(entry => [entry.rowKey, entry.answer])).toEqual([['p', 'Done']])
    expect(select([...prefix, ...images, tail]).map(entry => [entry.rowKey, entry.answer])).toEqual([
      ['p', ''], ['user-images:image1', 'Done'],
    ])
    expect(select([...prefix, tail]).map(entry => [entry.rowKey, entry.answer])).toEqual([['p', 'Done']])
  })

  test('matches frame collisions with a hidden prefix row and changing tail sessions', () => {
    const select = createTranscriptOutlineSelector()
    const p = prompt('p')
    const hidden = answer('hidden', 'Hidden answer', { frameId: 'a', isHidden: true })
    const tail = answer('a', 'Streaming answer', { isStreaming: true })
    const cases: NestedTranscriptRow[][] = [
      [p, hidden, tail],
      [p, hidden, answer('a', 'Streaming answer continued', { isStreaming: true })],
      [p, hidden, { ...tail, sessionId: 'other' }],
      [p, hidden, tail],
    ]
    for (const rows of cases) {
      expect(select(rows)).toEqual(deriveTranscriptOutline(rows))
    }
  })
})

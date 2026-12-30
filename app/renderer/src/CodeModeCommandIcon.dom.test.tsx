import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { CodeModeCommandIcon } from './CodeModeCommandIconSvg.js'
import { classifyCodeModeCommandIcon, type CodeModeCommandKind } from './codeModeCommandIcon.js'
import type { CodeModeCall } from './codeMode.js'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'

let harness: DomTestHarness
beforeAll(async () => { harness = await createDomTestHarness() })
afterEach(async () => { await harness.unmountAll() })
afterAll(async () => { await harness.teardown() })

const REPRESENTATIVE_CALLS = {
  bash: { name: 'Bash', input: { command: 'ls' } },
  edit: { name: 'Edit', input: {} },
  git: { name: 'Bash', input: { command: 'git diff' } },
  read: { name: 'Read', input: {} },
  search: { name: 'Grep', input: {} },
  test: { name: 'Bash', input: { command: 'bun test' } },
  web: { name: 'WebFetch', input: {} },
} satisfies Record<CodeModeCommandKind, Pick<CodeModeCall, 'name' | 'input'>>
const KINDS = Object.keys(REPRESENTATIVE_CALLS) as CodeModeCommandKind[]

function intent(...kinds: CodeModeCommandKind[]) {
  return classifyCodeModeCommandIcon(kinds.map(kind => ({ toolUseId: kind, ...REPRESENTATIVE_CALLS[kind], status: 'completed' })))
}

test('renders a neutral decorative Script mark and all seven distinct single-kind marks', async () => {
  const icons = [intent(), ...KINDS.map(kind => intent(kind))]
  const tree = await harness.mount(<>{icons.map(icon => <CodeModeCommandIcon key={icon.key} icon={icon} size={12} />)}</>)
  const marks = [...tree.container.querySelectorAll('svg')]
  expect(marks).toHaveLength(8)
  for (const mark of marks) {
    expect(mark.getAttribute('aria-hidden')).toBe('true')
    expect(mark.getAttribute('focusable')).toBe('false')
    expect(mark.getAttribute('width')).toBe('12')
    expect(mark.getAttribute('height')).toBe('12')
    expect(mark.getAttribute('viewBox')).toBe('0 0 16 16')
    expect(mark.getAttribute('stroke')).toBe('currentColor')
    expect(mark.querySelector('mask')).toBeNull()
  }
  expect(new Set(marks.map(mark => mark.innerHTML)).size).toBe(8)
  expect(marks[0]?.querySelector('path[fill="currentColor"]')?.getAttribute('d')).toBe('M10.4 7.0 14.2 9.65 10.4 12.3Z')
})

test('all 21 pairs render distinct host and badge geometry with one shared ink', async () => {
  const pairs = KINDS.flatMap((kind, i) => KINDS.slice(i + 1).map(other => intent(kind, other)))
  const tree = await harness.mount(<>{pairs.map(icon => <CodeModeCommandIcon key={icon.key} icon={icon} size={16} />)}</>)
  const marks = [...tree.container.querySelectorAll('svg')]
  expect(marks).toHaveLength(21)
  expect(new Set(pairs.map(pair => pair.key)).size).toBe(21)
  expect(new Set(marks.map(mark => [...mark.children].filter(child => child.localName === 'g').map(group => group.innerHTML).join('|'))).size).toBe(21)
  for (const [i, mark] of marks.entries()) {
    const groups = [...mark.children].filter(child => child.localName === 'g')
    expect(groups).toHaveLength(2)
    for (const group of groups) {
      expect(group.querySelector('path, circle, ellipse, rect')).not.toBeNull()
      for (const shape of [group, ...group.querySelectorAll('[fill], [stroke]')]) {
        expect([null, 'none', 'currentColor']).toContain(shape.getAttribute('fill'))
        expect([null, 'none', 'currentColor']).toContain(shape.getAttribute('stroke'))
      }
    }
    const mask = mark.querySelector('mask')
    if (pairs[i]?.key === 'bash+search') {
      expect(mask).toBeNull()
      expect(groups[0]?.querySelector('circle')?.getAttribute('r')).toBe('4.9')
      expect(groups[1]?.querySelector('path')?.getAttribute('d')).toBe('M5.55 4.75 7.89 7 5.55 9.25')
    } else {
      expect(mask?.getAttribute('maskUnits')).toBe('userSpaceOnUse')
      expect(groups[0]?.getAttribute('mask')).toBe(`url(#${mask?.id})`)
      expect(mask?.querySelector('g')?.getAttribute('stroke-width')).toBe(pairs[i]?.key === 'git+read' ? '2.5' : '3.8')
    }
  }
})

test('identical pairs get local mask IDs which remain stable across rerenders', async () => {
  const view = (size: number) => <>
    <CodeModeCommandIcon icon={intent('edit', 'read')} size={size} />
    <CodeModeCommandIcon icon={intent('read', 'edit')} size={size} />
  </>
  const tree = await harness.mount(view(12))
  const ids = () => [...tree.container.querySelectorAll('mask')].map(mask => mask.id)
  const initial = ids()
  expect(initial).toHaveLength(2)
  expect(initial.every(Boolean)).toBe(true)
  expect(new Set(initial).size).toBe(2)
  await tree.render(view(16))
  expect(ids()).toEqual(initial)
  for (const [i, mark] of [...tree.container.querySelectorAll('svg')].entries()) {
    expect(mark.getAttribute('width')).toBe('16')
    expect(mark.querySelector('g[mask]')?.getAttribute('mask')).toBe(`url(#${initial[i]})`)
  }
})

test('pipeline uses three-node or capped four-node geometry', async () => {
  const tree = await harness.mount(<>
    <CodeModeCommandIcon icon={intent('read', 'edit', 'test')} size={16} />
    <CodeModeCommandIcon icon={intent('search', 'read', 'edit', 'bash')} size={16} />
    <CodeModeCommandIcon icon={intent(...KINDS)} size={16} />
  </>)
  const [three, four, seven] = [...tree.container.querySelectorAll('svg')]
  expect(three?.querySelectorAll('circle[fill="currentColor"]')).toHaveLength(3)
  expect(three?.querySelectorAll('g path')).toHaveLength(2)
  expect(three?.querySelector('circle')?.getAttribute('cy')).toBe('12.1')
  expect(four?.querySelectorAll('circle[fill="currentColor"]')).toHaveLength(4)
  expect(four?.querySelectorAll('g path')).toHaveLength(3)
  expect(four?.querySelector('circle')?.getAttribute('cy')).toBe('3.5')
  const geometry = (svg?: Element) => svg?.innerHTML.replace(/ data-kind="\w+"/g, '')
  expect(geometry(seven)).toBe(geometry(four))
  // Each dot stands for one kind of work.
  expect([...four!.querySelectorAll('circle')].map(dot => dot.getAttribute('data-kind'))).toEqual(['search', 'read', 'edit', 'bash'])
})

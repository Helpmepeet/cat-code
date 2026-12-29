/**
 * The defect these tests pin (CC-59): the plan used to cut the SOURCE STRING
 * into chunks and hand each chunk to its own Markdown parse. A table cut
 * mid-body lost its header row, an ordered list restarted at 1, a reference
 * link whose definition landed in another chunk rendered as literal text, and a
 * message under the line ceiling produced exactly one leaf that bounded
 * nothing.
 *
 * The plan now parses the whole source ONCE and slices that single document, so
 * every assertion below is made against BOTH the retained plan and the markup a
 * bounded window actually mounts.
 */
import { describe, expect, test } from 'bun:test'
import rehypeHighlight from 'rehype-highlight'
import type { ElementContent } from 'hast'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PluggableList } from 'unified'
import { REHYPE_PLUGINS, TRANSCRIPT_REHYPE_PLUGINS } from './markdownPlugins.js'
import {
  MAX_MARKDOWN_LEAF_CHARACTERS,
  MAX_MOUNTED_MARKDOWN_LEAVES,
  markdownMeasurementKey,
  createMarkdownPlanCache,
  type MarkdownPlanCache,
  mergeMountedMarkdownLeaves,
  normalizeLatexMathDelimiters,
  planMarkdownLeaves,
  renderMarkdownTree,
  resolveMarkdownMeasurements,
  selectMarkdownLeafWindow,
  type MarkdownRenderLeaf,
} from './markdownRenderPlan.js'

function mount(leaves: readonly MarkdownRenderLeaf[], start: number, end: number): string {
  return mergeMountedMarkdownLeaves(leaves, start, end)
    .map(unit => renderToStaticMarkup(renderMarkdownTree(unit.tree)))
    .join('')
}

test('retains only bounded local file hrefs without enabling file image sources', () => {
  const leaves = planMarkdownLeaves('file-url', '[report](file:///tmp/a%20b%2520.html) ![image](file:///tmp/a.png) [remote](file://remote/tmp/a.html)')
  const markup = mount(leaves, 0, leaves.length)
  expect(markup).toContain('href="file:///tmp/a%20b%2520.html"')
  expect(markup).not.toContain('src="file:')
  expect(markup).not.toContain('href="file://remote')
  const malformed = planMarkdownLeaves('malformed', '[bad](file:///tmp/a%.html)')
  expect(mount(malformed, 0, malformed.length)).not.toContain('href="file:')
})

describe('streaming inline links', () => {
  const html = (source: string, streamingLinks = true, cache?: MarkdownPlanCache) => {
    const leaves = planMarkdownLeaves('pending', source, { streamingLinks, cache })
    return mount(leaves, 0, leaves.length)
  }

  test('hides raw destinations and preserves parsed label formatting', () => {
    expect(html('[**report**](./src/a')).toContain('<a href="./src/a" data-pending-destination="./src/a"><strong>report</strong></a>')
    expect(html('[report](')).toContain('data-pending-destination=""')
    expect(html('[report](javascript:alert(')).toContain('href=""')
    expect(html('- [*report*](./a(b')).toContain('<em>report</em></a>')
    expect(html('[report](<./some path')).toContain('data-pending-destination="&lt;./some path"')
  })

  test('shields unfinished labels without interpreting their formatting', () => {
    expect(html('[**src/a.ts')).toContain('<span data-pending-label="true">[**src/a.ts</span>')
  })

  test('does not promote code, escaped openers, images, or completed links', () => {
    for (const source of ['`[report](./a`', '\\[report](./a', '![report](./a', '```\n[report](./a']) {
      expect(html(source)).toBe(html(source, false))
    }
    expect(html('[**report**](./a)')).toBe(html('[**report**](./a)', false))
    expect(html('[report](./a', false)).toContain('[report](./a')
  })

  test('cached streaming, completion, and mode switches match fresh plans', () => {
    const cache = createMarkdownPlanCache()
    for (const source of ['Settled.\n\n[rep', 'Settled.\n\n[report](', 'Settled.\n\n[report](./a(', 'Settled.\n\n[report](./a(b))']) {
      expect(planMarkdownLeaves('pending', source, { ...TRANSCRIPT_OPTIONS, streamingLinks: true, cache }))
        .toEqual(planMarkdownLeaves('pending', source, { ...TRANSCRIPT_OPTIONS, streamingLinks: true }))
      expect(planMarkdownLeaves('pending', source, { ...TRANSCRIPT_OPTIONS, cache }))
        .toEqual(planMarkdownLeaves('pending', source, TRANSCRIPT_OPTIONS))
      expect(html(source, true, cache)).toBe(html(source))
      expect(html(source, false, cache)).toBe(html(source, false))
    }
  })

  test('completion retains anchor and label positions and sibling shape', () => {
    const nodes = (source: string) => mergeMountedMarkdownLeaves(
      planMarkdownLeaves('pending', source, { streamingLinks: true }), 0, 100,
    )[0]!.tree
    const pending = nodes('See [**report**](./a')
    const complete = nodes('See [**report**](./a)')
    const paragraph = (tree: typeof pending) => tree.children[0] as import('hast').Element
    const anchor = (tree: typeof pending) => paragraph(tree).children[1] as import('hast').Element
    expect(anchor(pending).tagName).toBe('a')
    expect(anchor(pending).children).toEqual(anchor(complete).children)
    expect(anchor(pending).position?.start).toEqual(anchor(complete).position?.start)
    expect(paragraph(pending).children.length).toBe(paragraph(complete).children.length)
  })

  test('pending probes transform only the unstable tail, not the cached prefix', () => {
    const sizes: number[] = []
    const plugins: PluggableList = [() => (tree: import('hast').Root) => {
      sizes.push((tree.position?.end.offset ?? 0) - (tree.position?.start.offset ?? 0))
    }]
    const cache = createMarkdownPlanCache()
    const prefix = 'A settled paragraph.\n\n'.repeat(1_000)
    planMarkdownLeaves('perf', prefix + '[report', { cache, rehypePlugins: plugins, streamingLinks: true })
    sizes.length = 0
    planMarkdownLeaves('perf', prefix + '[report](./a', { cache, rehypePlugins: plugins, streamingLinks: true })
    expect(sizes.length).toBe(2)
    expect(sizes.every(size => size < 100)).toBe(true)
  })

  test('grafting preserves resolved references and completed links in the same block', () => {
    expect(html('[ref]: ./resolved\n\nSee [ref] and [pending](./p'))
      .toContain('See <a href="./resolved">ref</a> and <a href="./p"')
    expect(html('[ref]: ./resolved\n\nSee [ref] and [done](./done) and [*pending*](./p'))
      .toContain('See <a href="./resolved">ref</a> and <a href="./done">done</a> and <a href="./p" data-pending-destination="./p"><em>pending</em></a>')
  })

  test('oversized unstable blocks fall back to ordinary parsing', () => {
    const source = '[' + 'x'.repeat(MAX_MARKDOWN_LEAF_CHARACTERS)
    expect(html(source)).toBe(html(source, false))
  })

  test('long lists probe the final item, including nested and quoted items', () => {
    const prefix = '- An ordinary settled list item.\n'.repeat(600)
    for (const tail of [
      '- See [**report**](./src/a',
      '- Parent\n  - Child\n    - Grandchild\n      - See [**report**](./src/a',
      '- Parent\n  > Quoted paragraph\n  >\n  > See [**report**](./src/a',
      '- Parent\n  - Child\n    - See [**report**\n      continued](./src/a',
    ]) {
      const source = prefix + tail
      expect(source.length).toBeGreaterThan(MAX_MARKDOWN_LEAF_CHARACTERS)
      const cache = createMarkdownPlanCache()
      planMarkdownLeaves('pending', prefix, { streamingLinks: true, cache })
      expect(html(source, true, cache)).toBe(html(source))
      expect(html(source)).toContain('data-pending-destination="./src/a"')
      expect(html(source)).not.toContain('](./src/a')
      expect(html(source + ')')).toBe(html(source + ')', false))
    }
  })

  test('pending literal label positions start at the actual opener after nested indentation', () => {
    const source = 'Settled.\n\n- Parent\n  - Child\n    - See [**src/a.ts'
    const leaves = planMarkdownLeaves('positions', source, { streamingLinks: true })
    let span: import('hast').Element | undefined
    function visit(node: import('hast').Root | ElementContent): void {
      if (node.type === 'element' && node.properties.dataPendingLabel) span = node
      if ('children' in node) for (const child of node.children) visit(child as ElementContent)
    }
    for (const unit of mergeMountedMarkdownLeaves(leaves, 0, leaves.length)) visit(unit.tree)
    const start = source.indexOf('[')
    expect(span?.position?.start).toEqual({ offset: start, line: 5, column: 11 })
    expect(span?.children[0]?.position?.start).toEqual(span?.position?.start)
    expect(span?.children[0]?.position?.end.offset).toBe(source.length)
    expect(span?.children[0]).toMatchObject({ type: 'text', value: '[**src/a.ts' })
  })
})

function count(html: string, needle: RegExp): number {
  return html.match(needle)?.length ?? 0
}

/** Element and text nodes a bounded window actually puts in the DOM. */
function mountedNodeCount(source: string): number {
  const leaves = planMarkdownLeaves('row-1', source)
  const leafWindow = selectMarkdownLeafWindow(leaves, 0, 800)
  let total = 0
  for (const unit of mergeMountedMarkdownLeaves(leaves, leafWindow.start, leafWindow.end)) {
    total += countNodes(unit.tree.children as ElementContent[])
  }
  return total
}

function countNodes(children: readonly ElementContent[]): number {
  let total = 0
  for (const child of children) {
    if (child.type === 'element') total += 1 + countNodes(child.children)
    else if (child.type === 'text') total += 1
  }
  return total
}

/** A table of `columns` headed columns over one empty body row. */
function wideTable(columns: number): string {
  const header = `|${Array.from({ length: columns }, (_, index) => `h${index}`).join('|')}|`
  const rule = `|${Array.from({ length: columns }, () => '---').join('|')}|`
  const body = `|${Array.from({ length: columns }, () => '').join('|')}|`
  return `${header}\n${rule}\n${body}`
}

/** The options a transcript row passes, so cached plans meet KaTeX, highlighting and callouts. */
const TRANSCRIPT_OPTIONS = {
  rehypePlugins: TRANSCRIPT_REHYPE_PLUGINS,
  allowPlainTextAppend: true,
  math: true,
  recognizeCallouts: true,
}

/** Streams `pieces` through one cache; true when every step plans exactly what a fresh full parse plans. */
function streamedPlansMatchFullParse(pieces: readonly string[]): boolean {
  const cache = createMarkdownPlanCache()
  let source = ''
  for (const piece of pieces) {
    source += piece
    const streamed = planMarkdownLeaves('stream-row', source, { ...TRANSCRIPT_OPTIONS, cache })
    const full = planMarkdownLeaves('stream-row', source, TRANSCRIPT_OPTIONS)
    if (JSON.stringify(streamed) !== JSON.stringify(full)) return false
  }
  return true
}

function headerCellCount(source: string): number {
  const leaves = planMarkdownLeaves('row-1', source)
  const leafWindow = selectMarkdownLeafWindow(leaves, 0, 800)
  return count(mount(leaves, leafWindow.start, leafWindow.end), /<th[ >]/g)
}

describe('LaTeX delimiter normalization', () => {
  test('normalizes complete Codex-style pairs without moving source offsets', () => {
    const source = [
      'Inline \\(x^2\\).',
      '',
      '\\[',
      '\\int xe^x\\,dx',
      '\\]',
    ].join('\n')
    const normalized = normalizeLatexMathDelimiters(source)

    expect(normalized).toBe(
      [
        'Inline $$x^2$$.',
        '',
        '$$',
        '\\int xe^x\\,dx',
        '$$',
      ].join('\n'),
    )
    expect(normalized.length).toBe(source.length)
  })

  test('leaves code, escaped delimiters, and unmatched delimiters untouched', () => {
    const source = [
      'Code: `\\(inline\\)` and escaped \\\\(plain\\\\).',
      '',
      'Unmatched \\(math.',
      '',
      '```text',
      '\\[',
      'literal',
      '\\]',
      '```',
    ].join('\n')

    expect(normalizeLatexMathDelimiters(source)).toBe(source)
  })
})

describe('semantic leaves keep their document context', () => {
  test('plain prose streaming extends the settled tree without reparsing', () => {
    const cache = createMarkdownPlanCache()
    const initial = 'A settled answer with ordinary words'
    planMarkdownLeaves('streaming-row', initial, { cache })
    const settledTree = cache.current?.tree
    const leaves = planMarkdownLeaves('streaming-row', `${initial} and more words`, { cache })

    expect(cache.current?.tree).not.toBe(settledTree)
    expect(settledTree?.children[0]?.type === 'element' && settledTree.children[0].children[0]?.type === 'text'
      ? settledTree.children[0].children[0].value
      : '').toBe(initial)
    expect(mount(leaves, 0, leaves.length)).toContain('A settled answer with ordinary words and more words')
  })

  test('plain appends skip settled rehype work and syntax changes resume full-document transformation', () => {
    let transforms = 0
    const countTransform = () => () => { transforms += 1 }
    const plugins: PluggableList = [countTransform]
    const cache = createMarkdownPlanCache()
    let source = 'A settled answer with ordinary words'
    planMarkdownLeaves('streaming-count', source, {
      cache,
      rehypePlugins: plugins,
      allowPlainTextAppend: true,
    })
    expect(transforms).toBe(1)

    for (let index = 0; index < 10; index += 1) {
      source += ' and more words'
      planMarkdownLeaves('streaming-count', source, {
        cache,
        rehypePlugins: plugins,
        allowPlainTextAppend: true,
      })
    }
    expect(transforms).toBe(1)

    source += '\n\n[guide]: https://example.com/guide'
    const actual = planMarkdownLeaves('streaming-count', source, {
      cache,
      rehypePlugins: plugins,
      allowPlainTextAppend: true,
    })
    expect(transforms).toBe(2)
    const expected = planMarkdownLeaves('streaming-count', source, {
      rehypePlugins: plugins,
      allowPlainTextAppend: true,
    })
    expect(transforms).toBe(3)
    expect(mount(actual, 0, actual.length)).toBe(mount(expected, 0, expected.length))
  })

  test('assistant prose after a highlighted fence reuses the settled tree with math and callouts enabled', () => {
    const cache = createMarkdownPlanCache()
    const initial = '```ts\nconst answer = 42\n```\n\nA complete sentence'
    planMarkdownLeaves('streaming-row', initial, {
      cache,
      rehypePlugins: REHYPE_PLUGINS,
      allowPlainTextAppend: true,
      math: true,
      recognizeCallouts: true,
    })
    const previousTree = cache.current?.tree
    const next = planMarkdownLeaves('streaming-row', `${initial} with more words`, {
      cache,
      rehypePlugins: REHYPE_PLUGINS,
      allowPlainTextAppend: true,
      math: true,
      recognizeCallouts: true,
    })

    expect(cache.current?.tree).not.toBe(previousTree)
    expect(mount(next, 0, next.length)).toContain('language-ts')
    expect(mount(next, 0, next.length)).toContain('A complete sentence with more words')
  })

  test('syntax-changing appends still use whole-document reference resolution', () => {
    const cache = createMarkdownPlanCache()
    const source = 'See [the guide][guide].'
    planMarkdownLeaves('reference-row', source, { cache })
    const leaves = planMarkdownLeaves('reference-row', `${source}\n\n[guide]: https://example.com/guide`, { cache })

    expect(cache.current).toBeNull()
    expect(mount(leaves, 0, leaves.length)).toContain('href="https://example.com/guide"')
  })

  test('unchanged source adopts a changed plugin pipeline', () => {
    const cache = createMarkdownPlanCache()
    const source = 'A settled paragraph'
    planMarkdownLeaves('pipeline-row', source, { cache })
    const markParagraphs = () => (tree: { children: ElementContent[] }) => {
      for (const node of tree.children) {
        if (node.type === 'element') node.properties.className = ['new-pipeline']
      }
    }
    const leaves = planMarkdownLeaves('pipeline-row', source, {
      cache,
      rehypePlugins: [markParagraphs],
    })
    expect(mount(leaves, 0, leaves.length)).toContain('class="new-pipeline"')
  })

  test('a plain trailing paragraph reuses resolved references elsewhere in the full document', () => {
    const cache = createMarkdownPlanCache()
    const source = 'See [the guide][guide].\n\n[guide]: https://example.com/guide\n\nThe settled ending'
    const before = planMarkdownLeaves('reference-row', source, { cache })
    const previousTree = cache.current?.tree
    const after = planMarkdownLeaves('reference-row', `${source} grows`, { cache })

    expect(cache.current?.tree).not.toBe(previousTree)
    const html = mount(after, 0, after.length)
    const fullyParsed = planMarkdownLeaves('reference-row', `${source} grows`)
    expect(html).toBe(mount(fullyParsed, 0, fullyParsed.length))
    expect(html).toContain('href="https://example.com/guide"')
    expect(html).toContain('The settled ending grows')
    expect(mount(before, 0, before.length)).toContain('The settled ending')
  })

  test('plain appends preserve trailing spaces until newline syntax requires parsing', () => {
    let transforms = 0
    const countTransform = () => () => { transforms += 1 }
    const plugins: PluggableList = [countTransform]
    const cache = createMarkdownPlanCache()
    const options = { cache, rehypePlugins: plugins, allowPlainTextAppend: true }
    let source = ''

    for (const piece of ['Sample ', 'word  ', 'more text ', 'and', ' more ', 'words  ']) {
      source += piece
      expect(planMarkdownLeaves('space-row', source, options)).toEqual(planMarkdownLeaves('space-row', source))
    }
    expect(transforms).toBe(1)

    source += '\nnew line'
    expect(planMarkdownLeaves('space-row', source, options)).toEqual(planMarkdownLeaves('space-row', source))
    expect(transforms).toBe(2)
  })

  test('a www prefix that spans a new chunk uses the full link parser', () => {
    for (const initial of ['Visit ', 'Visit w', 'Visit ww']) {
      const cache = createMarkdownPlanCache()
      planMarkdownLeaves('link', initial, { cache })
      for (const source of ['Visit www. ', 'Visit www. next']) {
        expect(planMarkdownLeaves('link', source, { cache })).toEqual(planMarkdownLeaves('link', source))
      }
    }
  })

  test('entity-shaped prose appends fall back to parsing', () => {
    const cache = createMarkdownPlanCache()
    for (const source of ['Text &amp', 'Visit www.example', 'Visit www.']) {
      planMarkdownLeaves('sensitive-row', source, { cache })
      expect(cache.current).toBeNull()
    }
  })

  test('cached highlighting matches the original plugin for known and unknown languages', () => {
    const directPlugins: PluggableList = [[rehypeHighlight, { detect: false, ignoreMissing: true }]]
    for (const source of ['```ts\nconst answer = 42\n```', '```unknown-language\nplain words\n```']) {
      const expected = planMarkdownLeaves('highlight-row', source, { rehypePlugins: directPlugins })
      planMarkdownLeaves('highlight-row', source, { rehypePlugins: REHYPE_PLUGINS })
      const actual = planMarkdownLeaves('highlight-row', source, { rehypePlugins: REHYPE_PLUGINS })
      expect(mount(actual, 0, actual.length)).toBe(mount(expected, 0, expected.length))
    }
  })

  test('www autolinks that form across an append boundary take the full parser path', () => {
    const cache = createMarkdownPlanCache()
    planMarkdownLeaves('www-row', 'Go to www.', { cache })
    const actual = planMarkdownLeaves('www-row', 'Go to www.example', { cache })
    const expected = planMarkdownLeaves('www-row', 'Go to www.example')
    expect(cache.current).toBeNull()
    expect(mount(actual, 0, actual.length)).toBe(mount(expected, 0, expected.length))
  })

  test('a single word boundary space is preserved by the fast path', () => {
    const cache = createMarkdownPlanCache()
    planMarkdownLeaves('space-row', 'hello', { cache })
    const leaves = planMarkdownLeaves('space-row', 'hello world', { cache })
    expect(mount(leaves, 0, leaves.length)).toContain('<p>hello world</p>')
  })

  test('appends to a trailing list, quote or paragraph keep every earlier block', () => {
    const cache = createMarkdownPlanCache()
    let source = '## Plan\n\nThe first paragraph. It has two sentences.\n\n- one'
    planMarkdownLeaves('trailing-row', source, { ...TRANSCRIPT_OPTIONS, cache })
    const settledHeading = cache.current?.tree.children[0]
    expect(settledHeading).toBeDefined()

    for (const piece of [' item', '\n- two', '\n\n> a quote', ' grows', '\n\nA closing paragraph.', ' Another sentence.']) {
      source += piece
      const leaves = planMarkdownLeaves('trailing-row', source, { ...TRANSCRIPT_OPTIONS, cache })
      expect(cache.current?.tree.children[0]).toBe(settledHeading)
      expect(JSON.stringify(leaves)).toBe(JSON.stringify(planMarkdownLeaves('trailing-row', source, TRANSCRIPT_OPTIONS)))
    }
  })

  test('re-reading the trailing block plans exactly what a full parse plans when later text changes earlier meaning', () => {
    const sources = [
      'Intro.\n\n- a\n- b\n\n- c\n\nAfter the list.',
      'Intro.\n\n5. one\n   - sub item\n\n6. **two** item\n\nAfter. More.',
      'Intro.\n\n- a\n\n  continued paragraph\n\nAfter.',
      'Intro.\n\n    code a\n\n    code b\n\nAfter.',
      '[r]: /manual\n\nFirst paragraph.\n\nSee [r] in the tail.',
      'See [r].\n\nTail words.\n\n[r]: /manual\n\nAfter it.',
      'Intro.\n\nSee [r].\n\n[r]: /abc more',
      'One[^n].\n\n[^n]: note\n\nAgain[^n] and more.',
      'Intro.\n\na | b\n--- | ---\n1 | 2\n\nAfter the table.',
      'Intro.\n\nTitle\n===\n\nOther\n---\n\nEnd.',
      'Intro.\n\nAn \\[x\n\ny\\] formula.\n\nAnd \\(a+b\\) inline.',
      'Intro.\n\n<div>\n*one*\n*two*\n\nAfter the HTML.',
      'Intro.\n\n> [!NOTE]\n> body\n\nAfter the callout.',
      'Let:\n\n- \\(P\\): a\n\nThe rule:\n\n\\[\nP \\rightarrow Q\n\\]\n\\[\nQ\n\\]\n\nAfter. More text.',
    ]
    for (const source of sources) expect(streamedPlansMatchFullParse([...source])).toBe(true)
  })

  test('trailing-block appends preserve LF, CRLF, CR and standalone-parser edge semantics', () => {
    const sources = [
      ['Intro.\n\nFirst\r\rSecond', ' more'],
      ['Intro.\r\n\r\nFirst\r\n\r\nSecond', ' more'],
      ['Intro.\n\r\nFirst\r\r\nSecond', ' more'],
      ['Intro.\n\n\uFEFF', '# Heading'],
      ['Intro.\n\nSee [guide][guide].\n\n[guide]: /manual', '\n\nAfter.'],
      ['Intro.\n\n```ts\nconst value = 1\n```', '\n\nAfter.'],
      ['Intro.\n\n```ts\nconst value = 1', '\n```'],
    ]
    for (const pieces of sources) expect(streamedPlansMatchFullParse(pieces)).toBe(true)
  })

  test('a fence marker appended mid-line stays paragraph text', () => {
    expect(streamedPlansMatchFullParse(['Intro.\n\nText', '```ts\nconst answer = 42'])).toBe(true)
  })

  const table = [
    '| Alpha | Beta |',
    '| --- | --- |',
    ...Array.from({ length: 500 }, (_, index) => `| a${index} | b${index} |`),
  ].join('\n')

  test('a table body past the row budget keeps its header at every window', () => {
    const leaves = planMarkdownLeaves('row-1', table)
    expect(leaves.length).toBeGreaterThan(2)

    const middle = Math.floor(leaves.length / 2)
    const windows: [number, number][] = [
      [0, 1],
      [middle, middle + 1],
      [leaves.length - 1, leaves.length],
    ]

    for (const [start, end] of windows) {
      const html = mount(leaves, start, end)
      expect(html).toContain('<thead>')
      expect(html).toContain('Alpha')
      expect(html).toContain('Beta')
      expect(count(html, /<table/g)).toBe(1)
      expect(count(html, /<tr/g)).toBeGreaterThan(1)
    }

    // Bounding is real: the first window does not carry the last row.
    expect(mount(leaves, 0, 1)).not.toContain('a499')
    expect(mount(leaves, leaves.length - 1, leaves.length)).toContain('a499')
  })

  test('consecutive chunks of one table fold back into a single table', () => {
    const leaves = planMarkdownLeaves('row-1', table)
    const html = mount(leaves, 0, leaves.length)

    expect(count(html, /<table/g)).toBe(1)
    expect(count(html, /<thead/g)).toBe(1)
    expect(count(html, /<tr/g)).toBe(501)
  })

  test('an ordered list crossing a window boundary keeps its numbering', () => {
    const source = Array.from({ length: 500 }, (_, index) => `${index + 1}. Item ${index + 1}`).join('\n')
    const leaves = planMarkdownLeaves('row-1', source)
    expect(leaves.length).toBeGreaterThan(1)

    const html = mount(leaves, 1, 2)
    const declared = /<ol start="(\d+)"/.exec(html)
    const firstItem = /<li>Item (\d+)</.exec(html)

    expect(declared).not.toBeNull()
    expect(firstItem).not.toBeNull()
    expect(Number(declared?.[1])).toBeGreaterThan(1)
    // The retained <ol> declares exactly the number its first mounted item carries.
    expect(Number(declared?.[1])).toBe(Number(firstItem?.[1]))
    expect(html).not.toContain('>Item 1<')
  })

  test('a list that already starts at an offset keeps that offset when chunked', () => {
    const source = Array.from({ length: 400 }, (_, index) => `${index + 7}. Item ${index + 7}`).join('\n')
    const leaves = planMarkdownLeaves('row-1', source)
    const html = mount(leaves, 1, 2)
    const declared = /<ol start="(\d+)"/.exec(html)
    const firstItem = /<li>Item (\d+)</.exec(html)

    expect(Number(declared?.[1])).toBe(Number(firstItem?.[1]))
    expect(Number(declared?.[1])).toBeGreaterThan(7)
  })

  test('a nested task list keeps its nesting inside a bounded window', () => {
    const source = Array.from(
      { length: 300 },
      (_, index) => `- [ ] Task ${index}\n  - [x] Sub ${index}`,
    ).join('\n')
    const leaves = planMarkdownLeaves('row-1', source)
    expect(leaves.length).toBeGreaterThan(1)

    const middle = Math.floor(leaves.length / 2)
    const html = mount(leaves, middle, middle + 1)

    // Outer list plus at least one nested list, both still task lists.
    expect(count(html, /contains-task-list/g)).toBeGreaterThan(1)
    expect(html).toContain('task-list-item')
    expect(html).toContain('type="checkbox"')
    expect(html).toContain('checked=""')
    expect(/<li class="task-list-item">[\s\S]*?<ul/.test(html)).toBe(true)
  })

  test('a blockquote cut mid-body still renders as a blockquote', () => {
    const source = Array.from({ length: 400 }, (_, index) => `> Quoted ${index}`).join('\n>\n')
    const leaves = planMarkdownLeaves('row-1', source)
    expect(leaves.length).toBeGreaterThan(1)

    const html = mount(leaves, leaves.length - 1, leaves.length)
    expect(html).toContain('<blockquote>')
    expect(html).toContain('Quoted 399')
    expect(html).not.toContain('Quoted 0<')
  })

  test('a callout cut across leaf windows retains one callout container', () => {
    const body = Array.from(
      { length: 400 },
      (_, index) => `> Paragraph ${index}.`,
    ).join('\n>\n')
    const leaves = planMarkdownLeaves('row-1', `> [!NOTE]\n>\n${body}`, {
      recognizeCallouts: true,
    })
    expect(leaves.length).toBeGreaterThan(1)

    for (const [start, end] of [
      [0, 1],
      [Math.floor(leaves.length / 2), Math.floor(leaves.length / 2) + 1],
      [leaves.length - 1, leaves.length],
    ] as [number, number][]) {
      const html = mount(leaves, start, end)
      expect(count(html, /<aside/g)).toBe(1)
      expect(html).toContain('class="md-callout"')
      expect(html).toContain('data-callout-kind="note"')
      expect(html).not.toContain('[!NOTE]')
    }
  })

  test('a reference link resolves when its definition is outside the mounted range', () => {
    const prose = Array.from({ length: 300 }, (_, index) => `Paragraph ${index}.`).join('\n\n')
    const source = `${prose}\n\nSee the [manual][ref] for details.\n\n[ref]: https://example.com/manual\n`
    const leaves = planMarkdownLeaves('row-1', source)
    expect(leaves.length).toBeGreaterThan(1)

    const html = mount(leaves, leaves.length - 1, leaves.length)
    expect(html).toContain('href="https://example.com/manual"')
    expect(html).toContain('>manual</a>')
    expect(html).not.toContain('[manual][ref]')
    // The first window never carried the definition either; it was consumed by
    // the single parse rather than living in some other chunk's source.
    expect(mount(leaves, 0, 1)).not.toContain('example.com')
  })
})

describe('code fences', () => {
  const fence = ['```ts', ...Array.from({ length: 400 }, (_, index) => `const line${index} = ${index}`), '```'].join('\n')

  test('a 400 line fence is one group whose copy source is the whole fence', () => {
    const leaves = planMarkdownLeaves('row-1', fence)
    const code = leaves.filter(leaf => leaf.kind === 'code')

    expect(code.length).toBeGreaterThan(1)
    expect(new Set(code.map(leaf => leaf.groupId)).size).toBe(1)
    expect(code[0].codeLanguage).toBe('ts')
    expect(code[0].codeSource.split('\n')).toHaveLength(400)
    expect(code[0].codeSource.startsWith('const line0 = 0')).toBe(true)
    expect(code[0].codeSource.endsWith('const line399 = 399')).toBe(true)
    // Every chunk of the fence carries the same complete copy payload, so the
    // card's copy action is complete at any scroll position.
    expect(code.every(leaf => leaf.codeSource === code[0].codeSource)).toBe(true)
  })

  test('any mounted range of one fence folds into a single card', () => {
    const leaves = planMarkdownLeaves('row-1', fence)
    for (const [start, end] of [
      [0, 1],
      [1, 3],
      [0, leaves.length],
    ] as [number, number][]) {
      const units = mergeMountedMarkdownLeaves(leaves, start, end)
      expect(units).toHaveLength(1)
      expect(units[0].kind).toBe('code')
      expect(count(renderToStaticMarkup(renderMarkdownTree(units[0].tree)), /<pre/g)).toBe(1)
      const unit = units[0]
      // Markdown's code node retains its final newline; the Copy payload does not.
      const text = (unit.codeSource + '\n').slice(unit.codeContentOffset, unit.codeContentOffset! + unit.codeContentLength!)
      const visible = renderToStaticMarkup(renderMarkdownTree(unit.content))
      expect(visible.replace(/<[^>]*>/g, '')).toBe(text)
    }
  })

  test('a fence small enough to mount whole stays an ordinary child', () => {
    const leaves = planMarkdownLeaves('row-1', 'Before.\n\n```ts\nconst a = 1\n```\n\nAfter.')
    expect(leaves).toHaveLength(1)
    expect(leaves[0].kind).toBe('block')

    const html = mount(leaves, 0, 1)
    expect(html).toContain('<pre>')
    expect(html).toContain('language-ts')
    expect(html).toContain('Before.')
    expect(html).toContain('After.')
  })

  test('an unclosed streaming fence is already the card its settled form will be', () => {
    const streaming = 'Here is the patch.\n\n```ts\nconst first = 1\nconst last = 2'
    const leaves = planMarkdownLeaves('row-1', streaming)
    const tail = leaves.filter(leaf => leaf.kind === 'code')
    const html = mount(leaves, 0, leaves.length)

    expect(html).toContain('Here is the patch.')
    expect(html).toContain('const last = 2')
    // The opening delimiter is chrome, not body text: it names the card's
    // language instead of being shown inside it.
    expect(html).not.toContain('```')
    expect(tail).toHaveLength(1)
    expect(tail[0].codeLanguage).toBe('ts')
    expect(tail[0].codeSource).toBe('const first = 1\nconst last = 2')
  })

  test('a fence whose first line has not finished arriving still opens a card', () => {
    const leaves = planMarkdownLeaves('row-1', 'Here is the patch.\n\n```ts')
    const tail = leaves.filter(leaf => leaf.kind === 'code')

    expect(tail).toHaveLength(1)
    expect(tail[0].codeLanguage).toBe('ts')
    expect(tail[0].codeSource).toBe('')
    expect(mount(leaves, 0, leaves.length)).toContain('<pre>')
  })

  test('only an open fence is marked open, and the mark survives the merge', () => {
    const open = planMarkdownLeaves('row-1', 'Here is the patch.\n\n```ts\nconst a = 1')
    const settled = planMarkdownLeaves('row-1', 'Here is the patch.\n\n```ts\nconst a = 1\n```')

    expect(open.filter(leaf => leaf.codeOpen)).toHaveLength(1)
    expect(open.filter(leaf => leaf.kind === 'code')[0].codeOpen).toBe(true)
    expect(settled.every(leaf => !leaf.codeOpen)).toBe(true)

    // A fence long enough to be cut still carries ONE card's worth of state.
    const long = planMarkdownLeaves(
      'row-1',
      ['```ts', ...Array.from({ length: 400 }, (_, index) => `const line${index} = ${index}`)].join('\n'),
    )
    const [unit] = mergeMountedMarkdownLeaves(long, 0, long.length)
    expect(long.every(leaf => leaf.codeOpen)).toBe(true)
    expect(unit.codeOpen).toBe(true)
  })

  test('a tilde fence opens the same card a backtick fence does', () => {
    const [tail] = planMarkdownLeaves('row-1', '~~~ruby\nputs 1\n').filter(
      leaf => leaf.kind === 'code',
    )

    expect(tail.codeLanguage).toBe('ruby')
    expect(tail.codeSource).toBe('puts 1')
  })

  test('an open fence declaring no language leaves the chip to the card', () => {
    const [tail] = planMarkdownLeaves('row-1', '```\nplain text\n').filter(
      leaf => leaf.kind === 'code',
    )

    expect(tail.codeLanguage).toBe('')
    expect(tail.codeSource).toBe('plain text')
  })

  test('an open fence keeps its card across the settle transition', () => {
    const body = 'Here is the patch.\n\n```ts\nconst first = 1\nconst last = 2'
    const plan = (source: string): MarkdownRenderLeaf[] =>
      planMarkdownLeaves('row-1', source, { rehypePlugins: REHYPE_PLUGINS })
    const streaming = mount(plan(body), 0, 8)
    const settled = mount(plan(`${body}\n\`\`\``), 0, 8)

    for (const html of [streaming, settled]) {
      expect(count(html, /<pre/g)).toBe(1)
      expect(html).toContain('language-ts')
      // Tokenized or not, the same line is inside the same one card.
      expect(html).toContain(' last = ')
    }
    // Colors arrive with the closing delimiter. Until then the body is one raw
    // text node, so a streamed token costs its own characters and nothing else.
    expect(streaming).not.toContain('hljs-')
    expect(settled).toContain('hljs-')
  })

  test('an open fence too long to mount whole is still ONE card', () => {
    const open = ['```ts', ...Array.from({ length: 400 }, (_, index) => `const line${index} = ${index}`)].join('\n')
    const leaves = planMarkdownLeaves('row-1', open)

    expect(leaves.length).toBeGreaterThan(1)
    expect(leaves.every(leaf => leaf.kind === 'code')).toBe(true)
    expect(new Set(leaves.map(leaf => leaf.unitId)).size).toBe(1)

    const units = mergeMountedMarkdownLeaves(leaves, 0, leaves.length)
    expect(units).toHaveLength(1)
    expect(units[0].codeSource.split('\n')).toHaveLength(400)
    expect(count(renderToStaticMarkup(renderMarkdownTree(units[0].tree)), /<pre/g)).toBe(1)
  })

  test('an indented code block is never mistaken for an open fence', () => {
    const leaves = planMarkdownLeaves('row-1', 'Prose.\n\n    indented line')
    const html = mount(leaves, 0, leaves.length)

    expect(html).toContain('<pre>')
    expect(html).toContain('indented line')
  })

  test('a settled prefix is reused while the fence above it is still open', () => {
    const cache: MarkdownPlanCache = { current: null }
    const prefix = 'Settled prose.\n\n```ts\n'
    const first = planMarkdownLeaves('row-1', `${prefix}const a = 1`, { cache })
    const cached = cache.current
    const second = planMarkdownLeaves('row-1', `${prefix}const a = 1\nconst b = 2`, { cache })

    expect(cached).not.toBeNull()
    // Same parsed prefix object, so a streamed token reparses nothing settled.
    expect(cache.current).toBe(cached)
    expect(first[0].id).toBe(second[0].id)
    expect(mount(second, 0, second.length)).toContain('const b = 2')

    // A closing fence forces full parsing. The closed fence then becomes the
    // re-readable trailing block, with the prose above it settled.
    const settled = planMarkdownLeaves('row-1', `${prefix}const a = 1\n\`\`\``, { cache })
    expect(cache.current?.body).toBe(`${prefix}const a = 1\n\`\`\``)
    expect(cache.current?.trailingBlock?.settledChildren).toBe(2)
    expect(mount(settled, 0, settled.length)).toContain('<pre>')
  })

  test('the settled-prefix fast path releases as soon as the fence closes', () => {
    const cache: MarkdownPlanCache = { current: null }
    const prefix = 'Settled prose.\n\n```ts\n'
    planMarkdownLeaves('row-1', `${prefix}const a = 1`, { cache })

    // A closing delimiter with prose after it must not be swallowed by the
    // cached open-fence tail.
    const after = planMarkdownLeaves('row-1', `${prefix}const a = 1\n\`\`\`\n\nAnd afterwards.`, {
      cache,
    })
    const html = mount(after, 0, after.length)

    expect(cache.current).not.toBeNull()
    expect(html).toContain('<pre>')
    expect(html).toContain('language-ts')
    expect(html).toContain('<p>And afterwards.</p>')
    expect(html).not.toContain('```')
    const closedBody = cache.current?.body
    const continued = planMarkdownLeaves('row-1', `${closedBody} More words.`, { cache })
    expect(cache.current?.body).toBe(`${closedBody} More words.`)
    expect(mount(continued, 0, continued.length)).toContain('<pre>')
  })
})

describe('bounding', () => {
  test('one logical line of several hundred thousand characters never mounts unbounded', () => {
    const source = 'x'.repeat(400_000)
    const leaves = planMarkdownLeaves('row-1', source)

    expect(leaves.length).toBeGreaterThan(30)
    expect(leaves.every(leaf => leaf.kind === 'atomic-text')).toBe(true)
    expect(leaves.every(leaf => leaf.characters <= MAX_MARKDOWN_LEAF_CHARACTERS)).toBe(true)
    expect(leaves.map(leaf => leaf.text).join('')).toBe(source)

    const leafWindow = selectMarkdownLeafWindow(leaves, 0, 800)
    const units = mergeMountedMarkdownLeaves(leaves, leafWindow.start, leafWindow.end)
    const mountedCharacters = units.reduce((total, unit) => total + unit.text.length, 0)

    expect(leafWindow.end - leafWindow.start).toBeLessThan(leaves.length)
    expect(mountedCharacters).toBeLessThan(source.length / 10)
    expect(leafWindow.bottomSpacerHeight).toBeGreaterThan(0)
  })

  test('one pathological line inside a table cell stays inside its cell', () => {
    const source = `| Alpha |\n| --- |\n| ${'y'.repeat(60_000)} |`
    const leaves = planMarkdownLeaves('row-1', source)
    const html = mount(leaves, 0, 1)

    expect(html).toContain('<table')
    expect(html).toContain('<thead>')
    expect(leaves.every(leaf => leaf.characters <= MAX_MARKDOWN_LEAF_CHARACTERS)).toBe(true)
  })

  test('mounted children stay fixed while the source grows ten times', () => {
    const paragraph = (index: number) => `Paragraph ${index} with a sentence of prose.`
    const small = Array.from({ length: 400 }, (_, index) => paragraph(index)).join('\n\n')
    const large = Array.from({ length: 4_000 }, (_, index) => paragraph(index)).join('\n\n')

    const smallLeaves = planMarkdownLeaves('row-1', small)
    const largeLeaves = planMarkdownLeaves('row-1', large)
    const smallWindow = selectMarkdownLeafWindow(smallLeaves, 0, 800)
    const largeWindow = selectMarkdownLeafWindow(largeLeaves, 0, 800)

    const smallHtml = mount(smallLeaves, smallWindow.start, smallWindow.end)
    const largeHtml = mount(largeLeaves, largeWindow.start, largeWindow.end)

    expect(largeLeaves.length).toBeGreaterThan(smallLeaves.length * 5)
    expect(count(largeHtml, /<p>/g)).toBe(count(smallHtml, /<p>/g))
    expect(largeWindow.end - largeWindow.start).toBe(smallWindow.end - smallWindow.start)
    expect(largeWindow.end - largeWindow.start).toBeLessThanOrEqual(MAX_MOUNTED_MARKDOWN_LEAVES)
  })

  test('a short message with no fence is still bounded rather than one whole leaf', () => {
    const source = Array.from({ length: 150 }, (_, index) => `- item ${index}`).join('\n')
    const leaves = planMarkdownLeaves('row-1', source)

    expect(leaves.length).toBeGreaterThan(0)
    expect(leaves.every(leaf => leaf.children.length <= 200)).toBe(true)
  })
})

describe('preserved rendering rules', () => {
  test('raw HTML stays disabled and shows as the literal text it is', () => {
    const leaves = planMarkdownLeaves('row-1', '<b>bold</b> and <script>alert(1)</script>')
    const html = mount(leaves, 0, leaves.length)

    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;b&gt;bold&lt;/b&gt;')
    expect(html).toContain('&lt;script&gt;')
  })

  test('an unsafe link protocol is emptied before it reaches the DOM', () => {
    const leaves = planMarkdownLeaves('row-1', '[x](javascript:alert(1)) and [y](https://example.com)')
    const html = mount(leaves, 0, leaves.length)

    expect(html).not.toContain('javascript:')
    expect(html).toContain('href="https://example.com"')
  })

  test('GFM tables, strikethrough, and autolinks survive the single parse', () => {
    const leaves = planMarkdownLeaves('row-1', '| a |\n| --- |\n| b |\n\n~~gone~~ https://example.com')
    const html = mount(leaves, 0, leaves.length)

    expect(html).toContain('<table')
    expect(html).toContain('<del>gone</del>')
    expect(html).toContain('href="https://example.com"')
  })
})

describe('markdownMeasurementKey', () => {
  test('a streamed leaf keeps its id but not its measurement key', () => {
    const [before] = planMarkdownLeaves('row-1', 'The answer is')
    const [after] = planMarkdownLeaves('row-1', 'The answer is forty two.')

    expect(after.id).toBe(before.id)
    expect(markdownMeasurementKey(after)).not.toBe(markdownMeasurementKey(before))
  })

  test('a settled leaf ahead of the streaming tail keeps its measurement key', () => {
    const source = Array.from({ length: 400 }, (_, index) => `Line ${index}.`).join('\n\n')
    const first = planMarkdownLeaves('row-1', source)
    const second = planMarkdownLeaves('row-1', `${source}\n\nLine appended.`)

    expect(first.length).toBeGreaterThan(1)
    expect(markdownMeasurementKey(second[0])).toBe(markdownMeasurementKey(first[0]))
    expect(markdownMeasurementKey(second[second.length - 1])).not.toBe(
      markdownMeasurementKey(first[first.length - 1]),
    )
  })
})

describe('resolveMarkdownMeasurements', () => {
  const source = Array.from({ length: 500 }, (_, index) => `| a${index} | b${index} |`).join('\n')
  const table = `| Alpha | Beta |\n| --- | --- |\n${source}`

  test('proportional leaf allocations preserve the measured run total exactly', () => {
    const leaves = planMarkdownLeaves('row-rounding', table)
    const [unit] = mergeMountedMarkdownLeaves(leaves, 0, 2)
    const { heights } = resolveMarkdownMeasurements(leaves, new Map([[unit.measurementKey, 1_001]]))
    expect(heights.get(leaves[0].id)! + heights.get(leaves[1].id)!).toBe(1_001)
  })

  test('fractional measured run totals are not rounded away during allocation', () => {
    const leaves = planMarkdownLeaves('row-fractional', table)
    const [unit] = mergeMountedMarkdownLeaves(leaves, 0, 2)
    const { heights } = resolveMarkdownMeasurements(leaves, new Map([[unit.measurementKey, 1_001.375]]))
    expect(heights.get(leaves[0].id)! + heights.get(leaves[1].id)!).toBe(1_001.375)
  })

  test('a height measured on a merged run lands on every leaf of that run', () => {
    const leaves = planMarkdownLeaves('row-1', table)
    const [unit] = mergeMountedMarkdownLeaves(leaves, 0, 2)
    const { heights, live } = resolveMarkdownMeasurements(
      leaves,
      new Map([[unit.measurementKey, 4_800]]),
    )

    expect(live.has(unit.measurementKey)).toBe(true)
    expect(heights.get(leaves[0].id)).toBeGreaterThan(0)
    expect(heights.get(leaves[1].id)).toBeGreaterThan(0)
    expect(heights.get(leaves[0].id)! + heights.get(leaves[1].id)!).toBeCloseTo(4_800, -1)
  })

  test('a height whose leaves left the plan is not live and is dropped', () => {
    const leaves = planMarkdownLeaves('row-1', table)
    const [unit] = mergeMountedMarkdownLeaves(leaves, 0, 2)
    const shorter = planMarkdownLeaves('row-1', '| Alpha | Beta |\n| --- | --- |\n| a0 | b0 |')

    const { heights, live } = resolveMarkdownMeasurements(
      shorter,
      new Map([[unit.measurementKey, 4_800]]),
    )

    expect(live.size).toBe(0)
    expect(heights.size).toBe(0)
  })
})

describe('selectMarkdownLeafWindow', () => {
  test('returns prefix and suffix spacer heights around a later viewport', () => {
    const source = Array.from({ length: 2_000 }, (_, index) => `Paragraph ${index}\n`).join('\n')
    const leaves = planMarkdownLeaves('row-1', source)
    const leafWindow = selectMarkdownLeafWindow(leaves, 10_000, 600, 0, 3)

    expect(leafWindow.start).toBeGreaterThan(0)
    expect(leafWindow.end - leafWindow.start).toBeLessThanOrEqual(3)
    expect(leafWindow.topSpacerHeight).toBeGreaterThan(0)
    expect(leafWindow.bottomSpacerHeight).toBeGreaterThan(0)
  })
})

/**
 * Gate B in the CC-59 plan assumed bounded highlighting was impossible, because
 * `highlight.js` has no API for tokenizing a line window with the continuation
 * state of the lines before it. Highlighting the whole document ONCE and then
 * slicing the tokenized tree dissolves that: a token opened long before the
 * mounted window is already closed correctly by the time anything is cut.
 */
describe('highlighting survives chunk boundaries', () => {
  const fence = [
    '```ts',
    'const before = 1',
    'const banner = `',
    ...Array.from({ length: 400 }, (_, index) => `template line ${index}`),
    '`',
    'const after = 2',
    '```',
  ].join('\n')

  test('a string opened before the window is still a string inside it', () => {
    const leaves = planMarkdownLeaves('row-1', fence, { rehypePlugins: REHYPE_PLUGINS })
    const code = leaves.filter(leaf => leaf.kind === 'code')
    expect(code.length).toBeGreaterThan(1)

    // A chunk deep inside the template literal, far past the line that opened it.
    const inside = leaves
      .map((leaf, index) => ({ leaf, index }))
      .filter(entry => entry.leaf.kind === 'code')
      .map(entry => ({ ...entry, html: mount(leaves, entry.index, entry.index + 1) }))
      .find(entry => entry.html.includes('template line 399'))

    expect(inside).toBeDefined()
    expect(inside!.html).toContain('hljs-string')
    // The line that opened the string is not mounted, so the token class cannot
    // have come from re-tokenizing this chunk on its own.
    expect(inside!.html).not.toContain('const banner')
  })
})

/**
 * Review finding: `usableChildren` dropped every whitespace-only text child of a
 * block container so hast's inter-block filler would not become a leaf. Inside a
 * list item those same nodes are word separators, so a list item past the line
 * ceiling rendered `*a* *b*` as `ab` with the space deleted from the DOM.
 */
describe('text conservation across bounded leaves', () => {
  test('a space between inline elements in a long list item survives', () => {
    const filler = Array.from({ length: 260 }, () => '  continuation line').join('\n')
    const leaves = planMarkdownLeaves('row-1', `- *a* *b*\n${filler}\n`)
    expect(mount(leaves, 0, leaves.length)).toContain('<em>a</em> <em>b</em>')
  })

  test('whitespace filler between block siblings never becomes its own leaf', () => {
    // Long enough that the list item is split, which is the only path where
    // `usableChildren` runs at all.
    const paragraphs = Array.from({ length: 300 }, (_, index) => `  Paragraph ${index}.`).join('\n\n')
    const leaves = planMarkdownLeaves('row-1', `- lead in\n\n${paragraphs}\n`)

    expect(leaves.length).toBeGreaterThan(1)
    for (const leaf of leaves) {
      const text = leaf.children
        .map(child => (child.type === 'text' ? child.value : 'x'))
        .join('')
      expect(text.trim()).not.toBe('')
    }
    expect(mount(leaves, 0, leaves.length)).toContain('Paragraph 299')
  })
})

/**
 * The second defect (CC-61): `weigh` measured text characters and source line
 * span only, so a child that is element-dense and text-sparse was never
 * oversized, was never recursed into, and mounted whole. Fifty thousand empty
 * anchors on ONE source line cost a single leaf and fifty thousand mounted
 * nodes: exactly linear in the input, which is what this file exists to stop.
 *
 * Every number below is absolute. `expect(measured).toBeLessThanOrEqual(BUDGET)`
 * compares a budget against itself and stays green however high the budget
 * goes, which is how a whole dimension of bounding stayed missing. See the
 * header of `mountingBudgets.test.ts`.
 */
describe('element density is bounded like text density', () => {
  const pathological: readonly {
    name: string
    build: (columns: number) => string
    small: number
    large: number
    mounted: number
  }[] = [
    {
      name: 'inline links',
      build: n => Array.from({ length: n }, (_, index) => `[](u${index})`).join(''),
      small: 2_000,
      large: 20_000,
      mounted: 201,
    },
    {
      name: 'images',
      build: n => Array.from({ length: n }, (_, index) => `![](b${index}.svg)`).join(''),
      small: 1_000,
      large: 10_000,
      mounted: 201,
    },
    {
      name: 'nested blockquotes',
      build: n => `${'> '.repeat(n)}note`,
      small: 500,
      large: 5_000,
      mounted: 823,
    },
    {
      name: 'inline code spans',
      build: n => Array.from({ length: n }, () => '`a`').join(' '),
      small: 500,
      large: 5_000,
      mounted: 301,
    },
    {
      name: 'wide table columns',
      build: wideTable,
      small: 400,
      large: 4_000,
      mounted: 799,
    },
  ]

  for (const entry of pathological) {
    test(`${entry.name}: ten times the source still mounts ${entry.mounted} nodes`, () => {
      const small = entry.build(entry.small)
      const large = entry.build(entry.large)

      expect(large.length).toBeGreaterThan(small.length * 5)
      expect(mountedNodeCount(small)).toBe(entry.mounted)
      expect(mountedNodeCount(large)).toBe(entry.mounted)
    })
  }

  test('bounding is mounted DOM only: the whole plan still holds every element', () => {
    const source = Array.from({ length: 2_000 }, (_, index) => `[](u${index})`).join('')
    const leaves = planMarkdownLeaves('row-1', source)

    // The source was cut into many leaves rather than buffered into one.
    expect(leaves.length).toBe(10)
    expect(count(mount(leaves, 0, leaves.length), /<a /g)).toBe(2_000)
  })

  test('a linear nesting chain is truncated, because no window can cut it', () => {
    // Every level of `> > > …` is an ancestor of the text, so there is no
    // sibling run to window. The retained chain stops at a depth past any
    // readable nesting and the remainder is dropped from the DOM.
    const html = mount(planMarkdownLeaves('row-1', `${'> '.repeat(5_000)}note`), 0, 1)
    expect(count(html, /<blockquote/g)).toBe(424)
  })
})

/**
 * The wrapper prefix is the other half of the same defect: `<thead>` is
 * re-emitted into EVERY mounted unit of the table body, so a header wide enough
 * was charged to every window no matter how well the body chunked.
 */
describe('the sticky table header carries a bounded number of cells', () => {
  test('an ordinary header is untouched and a pathological one is cut', () => {
    expect(headerCellCount(wideTable(20))).toBe(20)
    expect(headerCellCount(wideTable(400))).toBe(198)
    expect(headerCellCount(wideTable(4_000))).toBe(198)
  })
})

/**
 * Review finding: `mergeMountedMarkdownLeaves` folded CONSECUTIVE leaves of one
 * group, but an oversized child interrupts its parent's group and leaves two
 * non-consecutive runs behind. A table whose body contained one oversized row
 * emitted leaves at three depths and rendered as four stacked tables, each
 * paying for the header again. Units are keyed on the outermost retained
 * wrapper now, so the whole container folds back into one.
 */
describe('a container interrupted by an oversized child stays one container', () => {
  const interrupted = [
    '| Alpha | Beta |',
    '| --- | --- |',
    '| a0 | b0 |',
    '| a1 | b1 |',
    `| ${'y'.repeat(60_000)} | mid |`,
    '| a3 | b3 |',
    '| a4 | b4 |',
  ].join('\n')

  test('a table body split around an oversized row renders as ONE table', () => {
    const leaves = planMarkdownLeaves('row-1', interrupted)

    // The plan really does emit non-consecutive runs of the body's own group.
    expect(new Set(leaves.map(leaf => leaf.groupId)).size).toBe(3)
    expect(leaves[0].groupId).toBe(leaves[leaves.length - 1].groupId)
    expect(leaves[0].groupId).not.toBe(leaves[1].groupId)
    // All of them belong to the same mounted unit regardless.
    expect(new Set(leaves.map(leaf => leaf.unitId)).size).toBe(1)

    const html = mount(leaves, 0, leaves.length)
    expect(mergeMountedMarkdownLeaves(leaves, 0, leaves.length)).toHaveLength(1)
    expect(count(html, /<table/g)).toBe(1)
    expect(count(html, /<thead/g)).toBe(1)
    expect(count(html, /<tr/g)).toBe(6)
    // Nothing was reordered or dropped on the way back into one table.
    expect(html.indexOf('>a0<')).toBeLessThan(html.indexOf('>a3<'))
    expect(html).toContain('>a4<')
    expect(html).toContain('>mid<')
  })
})

/**
 * Review finding: neutering the content-revision half of the liveness check
 * failed nothing, so the pruning that keeps a streamed message's measurement
 * map from growing one entry per token had no coverage at all.
 */
describe('measurement liveness follows content, not just position', () => {
  test('a run whose content changed is no longer live', () => {
    const settled = planMarkdownLeaves('row-1', 'The answer is')
    const key = markdownMeasurementKey(settled[0])
    const heights = new Map([[key, 84]])

    expect(resolveMarkdownMeasurements(settled, heights).live.has(key)).toBe(true)

    // Same leaf id and same position; one more token of content.
    const streamed = planMarkdownLeaves('row-1', 'The answer is forty two.')
    expect(streamed[0].id).toBe(settled[0].id)
    expect(resolveMarkdownMeasurements(streamed, heights).live.has(key)).toBe(false)
    expect(resolveMarkdownMeasurements(streamed, heights).heights.size).toBe(0)
  })

  test('an unchanged run stays live across a replan', () => {
    const source = Array.from({ length: 400 }, (_, index) => `Line ${index}`).join('\n')
    const first = planMarkdownLeaves('row-1', source)
    const key = markdownMeasurementKey(first[0])
    const heights = new Map([[key, 96]])
    const second = planMarkdownLeaves('row-1', `${source}\nLine appended`)

    expect(resolveMarkdownMeasurements(second, heights).live.has(key)).toBe(true)
  })
})

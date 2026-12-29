/**
 * Bounded Markdown rendering plan.
 *
 * The whole source is parsed ONCE into a single hast document, and the plan
 * then slices that ONE tree into leaves. Every leaf keeps the chain of semantic
 * ancestors it was cut out of, so a mounted range still renders a table with its
 * header row, a list with correct numbering and nesting, a blockquote with its
 * border, and a code fence as one card. Reference-link definitions resolve
 * because the definition and its use were parsed together, not as two
 * independent documents.
 *
 * Bounding is about MOUNTED DOM only. The authoritative source string and the
 * parsed tree stay in JavaScript state at full fidelity.
 */
import type { Element, ElementContent, Root, RootContent } from 'hast'
import type { Root as MdastRoot, Nodes as MdastNodes, Link } from 'mdast'
import type { Position } from 'unist'
import type { ReactNode } from 'react'
import { toJsxRuntime, type Components } from 'hast-util-to-jsx-runtime'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'
import { defaultUrlTransform } from 'react-markdown'
import { localFileUrlPath } from '../../shared/localFileUrl.js'
import { isInlineFilePath, workspaceFileHref } from './transcriptFileLinks.js'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified, type PluggableList } from 'unified'

/** Line ceiling for one mounted leaf. */
export const MAX_MARKDOWN_LEAF_LINES = 200
/** Character ceiling for one mounted leaf. */
export const MAX_MARKDOWN_LEAF_CHARACTERS = 12_000
/** Mounted-children ceiling for one semantic parent's leaf. */
export const MAX_MARKDOWN_LEAF_CHILDREN = 200
/**
 * Element ceiling for one mounted leaf.
 *
 * Lines and characters both measure TEXT, so a child that is element-dense and
 * text-sparse weighed nothing and was buffered whole: fifty thousand empty
 * anchors on one source line produced one leaf and fifty thousand mounted
 * nodes. This is the dimension those inputs are dense in.
 */
export const MAX_MARKDOWN_LEAF_ELEMENTS = 400
/** Leaf ceiling for one mounted window. */
export const MAX_MOUNTED_MARKDOWN_LEAVES = 120
/**
 * Element ceiling for one mounted window. Element-dense content can be far
 * shorter than it is expensive, so the leaf ceiling alone would still admit
 * `MAX_MOUNTED_MARKDOWN_LEAVES` dense leaves into a viewport that estimates
 * them at one row each.
 */
export const MAX_MOUNTED_MARKDOWN_ELEMENTS = 4_000
/**
 * Retained-ancestor ceiling. A linear nesting chain cannot be windowed at all,
 * because every one of its levels is an ancestor of the content: five thousand
 * nested blockquotes are five thousand mounted nodes however the body is cut.
 * Past this depth the tail is truncated instead of retained.
 */
export const MAX_MARKDOWN_WRAPPER_DEPTH = 24
/**
 * Element ceiling for a retained wrapper's sticky prefix. The prefix re-mounts
 * with every unit that shows any part of its parent, so a table with ten
 * thousand header cells charged them to every window.
 */
export const MAX_MARKDOWN_WRAPPER_PREFIX_ELEMENTS = 200
/**
 * Retained measured runs. A key names a contiguous RUN of leaves, so scrolling
 * one group mints a new key per distinct run the window ever framed: pruning
 * drops runs whose content changed, but an unchanged group keeps every run it
 * has ever shown, which is quadratic in its leaf count.
 */
export const MAX_RETAINED_MARKDOWN_MEASUREMENTS = MAX_MOUNTED_MARKDOWN_LEAVES * 3

export type MarkdownLeafKind = 'block' | 'code' | 'atomic-text'

/** Tag-name to component overrides, applied to every mounted range alike. */
export type MarkdownComponents = Components

/**
 * One retained semantic ancestor. `prefix` holds children that must stay with
 * every chunk of the parent rather than being windowed away, which is how a
 * table body keeps its `<thead>` at any scroll position.
 */
export type MarkdownLeafWrapper = {
  /**
   * Tree path of the element this wrapper was cut from. Two leaves are inside
   * the SAME wrapper when the ids match, which survives the cloning
   * `withOrderedStart` does to carry an ordered list's running number.
   */
  id: string
  element: Element
  prefix: readonly ElementContent[]
}

export type MarkdownRenderLeaf = {
  id: string
  /** Consecutive leaves sharing this render inside ONE semantic wrapper. */
  groupId: string
  /**
   * The outermost retained wrapper's group, or `groupId` when nothing is
   * retained. Leaves of one top-level container share it however deeply the
   * container was recursed into, which is what folds a table whose body was
   * interrupted by an oversized row back into ONE table.
   */
  unitId: string
  kind: MarkdownLeafKind
  wrappers: readonly MarkdownLeafWrapper[]
  children: readonly ElementContent[]
  /** Disclosed plain-text chunk; empty for every kind but `atomic-text`. */
  text: string
  /** Complete fence source for the group's single copy action. */
  codeSource: string
  codeStartOffset?: number
  codeContentOffset?: number
  codeLanguage: string
  /**
   * True while this leaf's fence has opened but not closed. The card is up
   * from the opening delimiter on, so its copy action has to say that what it
   * would copy is not finished yet.
   */
  codeOpen: boolean
  /** Content revision. Never part of a React key. */
  characters: number
  lines: number
  /** Upper bound on this leaf's mounted elements, retained ancestors included. */
  elements: number
  estimatedHeight: number
}

/** A merged run of consecutive same-group leaves: what actually mounts. */
export type MountedMarkdownLeaf = {
  /** React key: source identity plus semantic kind, no content revision. */
  key: string
  /** Height-cache key: identity AND content revision. */
  measurementKey: string
  kind: MarkdownLeafKind
  /** Ready to render, semantic ancestors applied. */
  tree: Root
  /** The mounted children alone, without the retained ancestors. */
  content: Root
  text: string
  codeContentLength?: number
  codeSource: string
  codeStartOffset?: number
  codeContentOffset?: number
  codeLanguage: string
  codeOpen: boolean
}

export type MarkdownLeafWindow = {
  start: number
  end: number
  topSpacerHeight: number
  bottomSpacerHeight: number
}

/**
 * Holds reusable settled Markdown while one body streams. The complete source
 * is still parsed whenever syntax could change document-wide meaning.
 */
export type MarkdownPlanCache = {
  current: {
    body: string
    tree: Root
    rehypePlugins: PluggableList
    allowPlainTextAppend: boolean
    recognizeCallouts: boolean
    math: boolean
    /** Set when the source from this boundary to the end may be re-read alone. */
    trailingBlock: TrailingBlock | null
  } | null
}

/**
 * Start of the line holding the first top-level block that may still change,
 * its 1-based line number, and how many root children of the transformed tree
 * come before it.
 */
type TrailingBlock = { lineStart: number; line: number; settledChildren: number }

export function createMarkdownPlanCache(): MarkdownPlanCache {
  return { current: null }
}

const NO_PLUGINS: PluggableList = []
const processors = new WeakMap<PluggableList, ReturnType<typeof buildProcessor>>()
const mathProcessors = new WeakMap<PluggableList, ReturnType<typeof buildProcessor>>()

function buildProcessor(rehypePlugins: PluggableList, math: boolean) {
  // Same shape react-markdown builds: raw HTML is admitted as `raw` nodes here
  // and demoted to literal text below, which is what keeps HTML disabled while
  // still showing the author what they wrote.
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
  // Single dollars collide with ordinary currency (`$5 and $10` becomes math).
  // Codex-style backslash delimiters are normalized to paired dollars below,
  // and explicit `$$...$$` remains available for Markdown-authored math.
  if (math) processor.use(remarkMath, { singleDollarTextMath: false })
  return processor
    .use(() => (tree: MdastRoot) => {
      const visit = (node: MdastNodes): void => {
        // Validate before mdast-to-hast repairs malformed percent escapes.
        if ('url' in node && /^file:/i.test(node.url) && localFileUrlPath(node.url) === null) node.url = ''
        if ('children' in node) node.children.forEach(visit)
      }
      visit(tree)
    })
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypePlugins)
}

function markdownProcessor(rehypePlugins: PluggableList, math: boolean) {
  const cache = math ? mathProcessors : processors
  const cached = cache.get(rehypePlugins)
  if (cached !== undefined) return cached
  const created = buildProcessor(rehypePlugins, math)
  cache.set(rehypePlugins, created)
  return created
}

/**
 * Parses the complete source once and cuts the resulting document into bounded
 * leaves.
 */
export function planMarkdownLeaves(
  sourceId: string,
  source: string,
  options?: {
    rehypePlugins?: PluggableList
    /** Caller confirms its rehype plugins leave syntax-free text paragraphs unchanged. */
    allowPlainTextAppend?: boolean
    cache?: MarkdownPlanCache
    recognizeCallouts?: boolean
    math?: boolean
    streamingLinks?: boolean
  },
): MarkdownRenderLeaf[] {
  const math = options?.math ?? false
  const markdownSource = math
    ? normalizeLatexMathDelimiters(source)
    : source
  const processor = markdownProcessor(options?.rehypePlugins ?? NO_PLUGINS, math)
  const rehypePlugins = options?.rehypePlugins ?? NO_PLUGINS
  const allowPlainTextAppend = options?.allowPlainTextAppend ?? rehypePlugins.length === 0
  const recognizeCallouts = options?.recognizeCallouts ?? false
  const cached = options?.cache?.current
  let tree: Root | undefined
  let tailOffset: number | null = null

  // A common streaming shape is one uninterrupted plain-text paragraph. It
  // has no document-wide Markdown state (references, block boundaries, tables,
  // math, or fences), so extend its already parsed HAST text leaf directly.
  // Any syntax marker, newline, mode change, or non-prefix edit falls through
  // to the full-document parser below. This is deliberately narrower than
  // parsing arbitrary chunks: Markdown's reference definitions and block
  // constructs can change how earlier source is interpreted.
  const suffix = cached && markdownSource.startsWith(cached.body)
    ? markdownSource.slice(cached.body.length)
    : ''
  if (
    cached !== null && cached !== undefined &&
    cached.rehypePlugins === rehypePlugins &&
    cached.allowPlainTextAppend === allowPlainTextAppend &&
    allowPlainTextAppend &&
    cached.recognizeCallouts === recognizeCallouts &&
    cached.math === math &&
    markdownSource.length > cached.body.length && suffix.length > 0 &&
    isPlainParagraphAppend(cached.body, suffix, cached.tree)
  ) {
    const children = [...cached.tree.children]
    const lastIndex = children.length - 1
    const paragraph = children[lastIndex]
    if (paragraph?.type === 'element') {
      const paragraphChildren = [...paragraph.children]
      const textIndex = paragraphChildren.length - 1
      const text = paragraphChildren[textIndex]
      if (text?.type === 'text') {
        // Markdown omits final spaces from the text node, but the paragraph
        // still spans them. The next word makes the old spaces visible.
        const addedText = cached.body.slice(cached.body.trimEnd().length) + suffix.trimEnd()
        paragraphChildren[textIndex] = {
          ...text,
          value: text.value + addedText,
          position: extendNodePosition(text.position, addedText.length),
        }
        children[lastIndex] = {
          ...paragraph,
          children: paragraphChildren,
          position: extendNodePosition(paragraph.position, suffix.length),
        }
        tree = {
          ...cached.tree,
          children,
          position: extendNodePosition(cached.tree.position, suffix.length),
        }
        tailOffset = null
        if (options?.cache && tree) options.cache.current = { ...cached, body: markdownSource, tree }
      }
    }
  }

  // A streamed reply grows at its tail. Blocks that ended before a blank line
  // stay settled when nothing after them can join them: not a list or indented
  // code block, which can take in a later block, and no definition or footnote,
  // which links blocks across the document. Re-read from the first unsettled
  // block to the end as its own document and keep every block before it. A
  // whole list is re-read, so a list turning loose stays correct. A definition,
  // footnote or open fence in the re-read text takes the full parse below.
  if (
    tree === undefined &&
    cached !== null && cached !== undefined &&
    cached.trailingBlock !== null &&
    cached.rehypePlugins === rehypePlugins &&
    cached.allowPlainTextAppend === allowPlainTextAppend &&
    cached.recognizeCallouts === recognizeCallouts &&
    cached.math === math &&
    markdownSource.length > cached.body.length &&
    markdownSource.startsWith(cached.body)
  ) {
    const reparsed = reparseTrailingBlocks(
      processor, markdownSource, source, cached.trailingBlock, math, recognizeCallouts,
    )
    if (reparsed !== null) {
      tree = {
        ...cached.tree,
        children: [...cached.tree.children.slice(0, cached.trailingBlock.settledChildren), ...reparsed.tree.children],
        position: reparsed.tree.position,
      }
      if (options?.cache) {
        options.cache.current = { ...cached, body: markdownSource, tree, trailingBlock: reparsed.trailingBlock }
      }
    }
  }

  // Fast path while a fence is open. The cached body ends exactly at that
  // fence, so the remainder can be read on its own: if it is still nothing but
  // an unterminated fence, no settled block can have changed and the parsed
  // prefix stands. Every other case reparses the whole document. The remainder
  // must start a line: a fence marker appended mid-line is paragraph text.
  const appendedToOpenFence = tree === undefined &&
    cached !== null &&
    cached !== undefined &&
    cached.rehypePlugins === rehypePlugins &&
    cached.allowPlainTextAppend === allowPlainTextAppend &&
    cached.recognizeCallouts === recognizeCallouts &&
    cached.math === math &&
    markdownSource.length > cached.body.length &&
    markdownSource.startsWith(cached.body) &&
    (cached.body.length === 0 || cached.body.endsWith('\n')) &&
    isWholeUnterminatedFence(
      processor,
      markdownSource.slice(cached.body.length),
    )

  if (tree !== undefined) {
    // Plain paragraph fast path above already extended this settled tree.
  } else if (appendedToOpenFence) {
    tree = cached.tree
    tailOffset = cached.body.length
  } else {
    const mdast = processor.parse(markdownSource)
    if (math) markBracketDisplayMath(mdast, source)
    tailOffset = findUnterminatedFence(mdast, markdownSource)
    const body =
      tailOffset === null
        ? markdownSource
        : markdownSource.slice(0, tailOffset)
    if (
      cached !== null &&
      cached !== undefined &&
      cached.body === body &&
      cached.rehypePlugins === rehypePlugins &&
      cached.allowPlainTextAppend === allowPlainTextAppend &&
      cached.recognizeCallouts === recognizeCallouts &&
      cached.math === math
    ) {
      tree = cached.tree
    } else {
      const bodyTree =
        body === markdownSource ? mdast : processor.parse(body)
      if (math && body !== markdownSource) {
        markBracketDisplayMath(bodyTree, source.slice(0, body.length))
      }
      tree = processor.runSync(bodyTree)
      normalizeTree(tree, recognizeCallouts)
    }
    // Only a settled prefix is worth holding: while a fence is open the body is
    // constant across tokens, and the entry is replaced outright on settlement.
    if (options?.cache !== undefined) {
      const trailingBlock = tailOffset === null ? findTrailingBlock(mdast, markdownSource, tree) : null
      options.cache.current =
        tailOffset !== null || trailingBlock !== null || isPlainParagraphAppendable(markdownSource, tree)
          ? {
            body: tailOffset !== null ? body : markdownSource,
            tree, rehypePlugins, allowPlainTextAppend, recognizeCallouts, math, trailingBlock,
          }
          : null
    }
  }

  // Presentation-only nodes must never enter the settled-prefix cache.
  if (options?.streamingLinks && tailOffset === null && markdownSource.includes('[')) {
    tree = pendingLinkTree(processor, markdownSource, source, math, recognizeCallouts, tree) ?? tree
  }
  const state: PlanState = { sourceId, leaves: [] }
  const roots: ElementContent[] = []
  for (const child of tree.children) {
    if (child.type !== 'doctype') roots.push(child)
  }
  planChildren(roots, [], '', state)

  if (tailOffset !== null) {
    planOpenFence(markdownSource.slice(tailOffset), 'tail', state)
  }

  return state.leaves
}

function pendingLinkTree(
  processor: ReturnType<typeof markdownProcessor>,
  source: string,
  originalSource: string,
  math: boolean,
  recognizeCallouts: boolean,
  settled: Root,
): Root | null {
  // These suffixes are probes only. Remark decides whether a candidate is a
  // link rather than escaped text, an image, inline code, or fenced code.
  // Descend through the final containers, not through inline formatting. A
  // large list can have a tiny final paragraph that is still cheap to probe.
  const containers = ['ul', 'ol', 'li', 'blockquote', 'table', 'thead', 'tbody', 'tr']
  let block = [...settled.children].reverse().find(child => child.type === 'element')
  while (block?.type === 'element' && containers.includes(block.tagName)) {
    const last = [...block.children].reverse().find(child =>
      child.type === 'element' && (child.position || child.children.length > 0) ||
      child.type === 'text' && child.value.trim() !== '')
    if (last?.type !== 'element' || ![...containers, 'p', 'td', 'th'].includes(last.tagName)) break
    block = last
  }
  if (block?.type !== 'element' || !['p', 'li', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(block.tagName)) return null
  const first = block.children.find(child => child.position)?.position?.start
  if (first?.offset === undefined) return null
  const offset = first.offset
  if (source.length - offset > MAX_MARKDOWN_LEAF_CHARACTERS) return null
  const wholeSource = source
  // Probe inline content as a standalone paragraph. Remove only container
  // indentation on continuation lines, keeping an exact source-offset map.
  const offsets: number[] = []
  const characters: string[] = []
  let atLineStart = false
  for (let index = offset; index < wholeSource.length; index++) {
    if (atLineStart) {
      let removed = 0
      while (removed < first.column - 1 && /[ \t>]/.test(wholeSource[index] ?? '') && index < wholeSource.length) {
        index++
        removed++
      }
      atLineStart = false
      if (index === wholeSource.length) break
    }
    characters.push(wholeSource[index]!)
    offsets.push(index)
    atLineStart = wholeSource[index] === '\n'
  }
  offsets.push(wholeSource.length)
  source = characters.join('')
  const localOffsets = new Map(offsets.map((absolute, local) => [absolute, local]))
  const candidates: number[] = []
  function collect(node: Root | RootContent | ElementContent): void {
    if (node.type === 'element' && ['a', 'code', 'pre', 'img', 'math'].includes(node.tagName)) return
    if (node.type === 'text' && node.position?.start.offset !== undefined && node.position.end.offset !== undefined) {
      const from = node.position.start.offset
      const raw = wholeSource.slice(from, node.position.end.offset)
      for (let index = raw.indexOf('['); index >= 0; index = raw.indexOf('[', index + 1)) {
        const local = localOffsets.get(from + index)
        if (local !== undefined) candidates.push(local)
      }
    }
    if ('children' in node) for (const child of node.children) collect(child)
  }
  collect(block)
  // Pathological bracket runs must not multiply parser work per token.
  let probes = 0
  for (const start of candidates.slice(-8)) {
    const delimiter = source.indexOf('](', start)
    const destination = delimiter < 0 ? null : source.slice(delimiter + 2)
    let destinationStart = delimiter + 2
    while (/\s/.test(source[destinationStart] ?? '') && destinationStart < source.length) destinationStart++
    let destinationEnd = destinationStart
    const angleDestination = source[destinationStart] === '<'
    let parentheses = 0
    // Remark validates the grammar. This scan only keeps the raw URL separate
    // from its optional title, so presentation never includes title syntax.
    while (destinationEnd < source.length) {
      const char = source[destinationEnd]!
      if (char === '\\') {
        destinationEnd = Math.min(source.length, destinationEnd + 2)
        continue
      }
      if (angleDestination) {
        destinationEnd++
        if (char === '>') break
        continue
      }
      if (/\s/.test(char) || char === ')' && parentheses === 0) break
      if (char === '(') parentheses++
      if (char === ')') parentheses--
      destinationEnd++
    }
    const suffixes = destination === null
      ? Array.from(
        { length: Math.min(32, source.slice(start).match(/\[/g)?.length ?? 1) },
        (_, index) => `${']'.repeat(index + 1)}(cat-code-pending-label)`,
      )
      : Array.from(
        { length: Math.min(32, (destination.match(/\(/g)?.length ?? 0) + 1) },
        (_, index) => ')'.repeat(index + 1),
      )
    if (destination !== null && angleDestination) suffixes.unshift('>)')
    const titleDelimiter = source.slice(destinationEnd).trimStart()[0]
    if (destination !== null && (titleDelimiter === '"' || titleDelimiter === "'")) suffixes.push(`${titleDelimiter})`)
    const incompleteEscape = ((source.match(/\\+$/)?.[0].length ?? 0) % 2) === 1
    for (const closing of suffixes) {
      const suffix = incompleteEscape ? `\\${closing}` : closing
      if (++probes > 32) return null
      const mdast = processor.parse(source + suffix)
      let pending: Link | undefined
      function find(node: MdastNodes): void {
        if (
          node.type === 'link' && node.position?.start.offset === start &&
          node.position.end.offset === source.length + suffix.length
        ) pending = node
        if ('children' in node) for (const child of node.children) find(child)
      }
      find(mdast)
      if (!pending) continue
      if (destination !== null) {
        const labelEnd = pending.children.at(-1)?.position?.end.offset ?? start + 1
        if (labelEnd > delimiter || source.slice(labelEnd, delimiter).includes(']')) continue
        pending.data = {
          ...pending.data,
          hProperties: {
            // A separator proves that an otherwise ambiguous URL cannot grow into a scheme.
            dataPendingDestination: wholeSource.slice(
              offsets[destinationStart]!,
              offsets[destinationEnd + (/\s/.test(source[destinationEnd] ?? '') ? 1 : 0)]!,
            ),
          },
        }
      } else {
        // Preserve literal label syntax and shield it from bare-path plugins.
        Object.assign(pending, {
          type: 'emphasis',
          children: [{
            type: 'text',
            value: source.slice(start),
            position: pending.position && {
              start: { ...pending.position.start },
              end: { ...pending.position.end },
            },
          }],
          data: { hName: 'span', hProperties: { dataPendingLabel: true } },
        })
      }
      const lines = source.split('\n')
      const end = { offset: source.length, line: lines.length, column: lines.at(-1)!.length + 1 }
      function clip(node: MdastNodes): void {
        if (node.position && (node.position.end.offset ?? 0) > source.length) node.position.end = { ...end }
        if ('children' in node) for (const child of node.children) clip(child)
      }
      clip(mdast)
      const lineStarts = [offset - first.column + 1]
      for (let index = offset; index < wholeSource.length; index++) {
        if (wholeSource[index] === '\n') lineStarts.push(index + 1)
      }
      function restore(node: MdastNodes): void {
        if (node.position) {
          for (const point of [node.position.start, node.position.end]) {
            const absolute = offsets[point.offset ?? 0] ?? wholeSource.length
            let line = lineStarts.length - 1
            while (line > 0 && lineStarts[line]! > absolute) line--
            point.offset = absolute
            point.line = first!.line + line
            point.column = absolute - lineStarts[line]! + 1
          }
        }
        if ('children' in node) for (const child of node.children) restore(child)
      }
      restore(mdast)
      if (math) markBracketDisplayMath(mdast, originalSource)
      const tree = processor.runSync(mdast)
      normalizeTree(tree, recognizeCallouts)
      let replacement: Element | undefined
      let prefix: ElementContent | undefined
      function locate(node: Root | Element): void {
        for (let index = 0; index < node.children.length; index++) {
          const child = node.children[index]
          if (child?.type !== 'element') continue
          if (child.position?.start.offset === offsets[start] &&
            (child.properties.dataPendingDestination !== undefined || child.properties.dataPendingLabel)) {
            replacement = child
            const previous = node.children[index - 1]
            if (previous?.type === 'text') prefix = previous
          } else locate(child)
        }
      }
      locate(tree)
      if (!replacement) return null
      const pendingNode = replacement
      function graft<T extends Root | Element>(node: T): T {
        const target = offsets[start]!
        if (node.position && (
          (node.position.start.offset ?? 0) > target ||
          (node.position.end.offset ?? wholeSource.length) <= target
        )) return node
        const children = []
        for (const child of node.children) {
          const from = child.position?.start.offset
          const to = child.position?.end.offset
          if (child.type === 'text' && from !== undefined && to !== undefined &&
            from <= offsets[start]! && to > offsets[start]!) {
            if (prefix?.type === 'text' && prefix.position) {
              if (prefix.position.start.offset === from) children.push(prefix)
              else {
                // A reference resolved in the original document may be plain
                // text in the isolated probe. Preserve only the original text
                // node's suffix of that probe prefix.
                for (let length = child.value.length; length > 0; length--) {
                  if (prefix.value.endsWith(child.value.slice(0, length))) {
                    children.push({
                      ...child,
                      value: child.value.slice(0, length),
                      position: { start: child.position!.start, end: prefix.position.end },
                    })
                    break
                  }
                }
              }
            }
            children.push(pendingNode)
            return { ...node, children } as T
          }
          children.push(child.type === 'element' ? graft(child) : child)
        }
        return { ...node, children } as T
      }
      return graft(settled)
    }
  }
  return null
}

type PendingLatexDelimiter = {
  close: ')' | ']'
  opener: '(' | '['
  outputIndex: number
}

/**
 * `remark-math` follows dollar-delimited Markdown, while model output commonly
 * uses LaTeX's `\(...\)` and `\[...\]`. Convert complete pairs to the
 * equivalent two-dollar form without changing source length, and never rewrite
 * code spans or fenced code where delimiters are literal examples.
 */
export function normalizeLatexMathDelimiters(source: string): string {
  const output: string[] = []
  let index = 0
  let lineStart = true
  let inlineTicks = 0
  let fence: { marker: '`' | '~'; length: number } | null = null
  let pending: PendingLatexDelimiter | null = null

  const revertPending = () => {
    if (pending === null) return
    output[pending.outputIndex] = '\\'
    output[pending.outputIndex + 1] = pending.opener
    pending = null
  }

  while (index < source.length) {
    if (lineStart && inlineTicks === 0) {
      const newline = source.indexOf('\n', index)
      const lineEnd = newline === -1 ? source.length : newline
      const line = source.slice(index, lineEnd)
      const fenceMatch = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line)

      if (fence !== null) {
        if (fenceMatch !== null) {
          const run = fenceMatch[2]
          const marker = run[0] as '`' | '~'
          if (
            marker === fence.marker &&
            run.length >= fence.length &&
            fenceMatch[3].trim().length === 0
          ) {
            fence = null
          }
        }
        revertPending()
        const throughNewline = newline === -1 ? lineEnd : lineEnd + 1
        output.push(source.slice(index, throughNewline))
        index = throughNewline
        lineStart = true
        continue
      }

      if (fenceMatch !== null) {
        const run = fenceMatch[2]
        fence = {
          marker: run[0] as '`' | '~',
          length: run.length,
        }
        revertPending()
        const throughNewline = newline === -1 ? lineEnd : lineEnd + 1
        output.push(source.slice(index, throughNewline))
        index = throughNewline
        lineStart = true
        continue
      }

      lineStart = false
    }

    const char = source[index]
    if (char === '\n') {
      if (pending?.close === ')') revertPending()
      output.push(char)
      index += 1
      lineStart = true
      continue
    }

    if (char === '`') {
      let runEnd = index + 1
      while (source[runEnd] === '`') runEnd += 1
      const runLength = runEnd - index
      if (inlineTicks === 0) {
        revertPending()
        inlineTicks = runLength
      } else if (runLength === inlineTicks) {
        inlineTicks = 0
      }
      output.push(source.slice(index, runEnd))
      index = runEnd
      continue
    }

    const next = source[index + 1]
    if (
      inlineTicks === 0 &&
      char === '\\' &&
      (next === '(' || next === ')' || next === '[' || next === ']') &&
      isUnescapedBackslash(source, index)
    ) {
      if (pending === null && (next === '(' || next === '[')) {
        const outputIndex = output.length
        output.push('$', '$')
        pending = {
          close: next === '(' ? ')' : ']',
          opener: next,
          outputIndex,
        }
        index += 2
        continue
      }
      if (pending !== null && next === pending.close) {
        output.push('$', '$')
        pending = null
        index += 2
        continue
      }
    }

    output.push(char)
    index += 1
  }

  revertPending()
  return output.join('')
}

function isUnescapedBackslash(source: string, index: number): boolean {
  let preceding = 0
  for (let cursor = index - 1; cursor >= 0 && source[cursor] === '\\'; cursor -= 1) {
    preceding += 1
  }
  return preceding % 2 === 0
}

/**
 * Paired dollars on one line are inline math to `remark-math`. When those same
 * source offsets came from LaTeX's `\[...\]`, retain the author's display
 * intent by changing only the generated math class before HAST conversion.
 */
function markBracketDisplayMath(tree: MdastRoot, source: string): void {
  type Node = {
    type: string
    data?: {
      hProperties?: Record<string, unknown>
      [key: string]: unknown
    }
    position?: {
      start: { offset?: number }
      end: { offset?: number }
    }
    children?: Node[]
  }

  const visit = (node: Node) => {
    if (node.type === 'inlineMath') {
      const start = node.position?.start.offset
      const end = node.position?.end.offset
      if (
        start !== undefined &&
        end !== undefined &&
        source.startsWith('\\[', start) &&
        source.slice(start, end).endsWith('\\]')
      ) {
        node.data = {
          ...node.data,
          hProperties: {
            ...node.data?.hProperties,
            className: ['language-math', 'math-display'],
          },
        }
      }
    }
    for (const child of node.children ?? []) visit(child)
  }

  visit(tree as unknown as Node)
}

/**
 * Bounded plain-text leaves for a document the parser could not read at all, so
 * its author still sees the text they wrote.
 */
export function planPlainTextLeaves(
  sourceId: string,
  source: string,
  classNames?: string[],
): MarkdownRenderLeaf[] {
  const state: PlanState = { sourceId, leaves: [] }
  planPlainText(source, 'text', state, classNames)
  return state.leaves
}

function planPlainText(
  value: string,
  path: string,
  state: PlanState,
  classNames: string[] = [
    'whitespace-pre-wrap',
    'break-words',
    'font-mono',
    'text-xs',
    'text-text-muted',
  ],
): void {
  const wrapper: MarkdownLeafWrapper = {
    id: `${path}#text`,
    element: {
      type: 'element',
      tagName: 'div',
      properties: { className: classNames },
      children: [],
    },
    prefix: [],
  }
  planChildren([{ type: 'text', value }], [wrapper], path, state)
}

/**
 * Qualifies a measured height by mounted identity and content revision
 * together. A streamed leaf keeps its id while its content grows, so an id-only
 * key would retain a height measured for shorter content.
 */
export function markdownMeasurementKey(leaf: MarkdownRenderLeaf): string {
  return markdownUnitKey([leaf])
}

function markdownUnitKey(members: readonly MarkdownRenderLeaf[]): string {
  let characters = 0
  for (const member of members) characters += member.characters
  return `${members[0].id}#${members.length}#${characters}`
}

/**
 * Resolves heights measured against merged mounted units back onto the plan's
 * individual leaves, and reports which cache entries still describe a run that
 * exists in the current plan. Everything else has left the plan and is pruned.
 */
export function resolveMarkdownMeasurements(
  leaves: readonly MarkdownRenderLeaf[],
  unitHeights: ReadonlyMap<string, number>,
): { heights: Map<string, number>; live: Set<string> } {
  const heights = new Map<string, number>()
  const live = new Set<string>()
  if (unitHeights.size === 0) return { heights, live }

  const positions = new Map<string, number>()
  for (let index = 0; index < leaves.length; index += 1) {
    positions.set(leaves[index].id, index)
  }

  for (const [key, height] of unitHeights) {
    const decoded = decodeUnitKey(key)
    if (decoded === null) continue
    const start = positions.get(decoded.id)
    if (start === undefined) continue
    const end = start + decoded.count
    if (end > leaves.length) continue

    let characters = 0
    let estimated = 0
    let sameUnit = true
    for (let index = start; index < end; index += 1) {
      const leaf = leaves[index]
      if (leaf.unitId !== leaves[start].unitId) sameUnit = false
      characters += leaf.characters
      estimated += leaf.estimatedHeight
    }
    if (!sameUnit || characters !== decoded.characters) continue

    live.add(key)
    const total = estimated > 0 ? estimated : 1
    let cumulativeEstimate = 0
    let allocated = 0
    for (let index = start; index < end; index += 1) {
      const leaf = leaves[index]
      cumulativeEstimate += leaf.estimatedHeight
      const cumulativeHeight = index === end - 1 ? height : height * cumulativeEstimate / total
      heights.set(leaf.id, cumulativeHeight - allocated)
      allocated = cumulativeHeight
    }
  }

  return { heights, live }
}

function decodeUnitKey(
  key: string,
): { id: string; count: number; characters: number } | null {
  const second = key.lastIndexOf('#')
  if (second <= 0) return null
  const first = key.lastIndexOf('#', second - 1)
  if (first <= 0) return null
  const count = Number(key.slice(first + 1, second))
  const characters = Number(key.slice(second + 1))
  if (!Number.isInteger(count) || count < 1) return null
  if (!Number.isInteger(characters) || characters < 0) return null
  return { id: key.slice(0, first), count, characters }
}

/**
 * Selects a bounded range using estimated leaf heights. Browser measurement can
 * replace the estimates without changing the leaf identities.
 */
export function selectMarkdownLeafWindow(
  leaves: readonly MarkdownRenderLeaf[],
  scrollOffset: number,
  viewportHeight: number,
  overscan: number = 800,
  maxMountedLeaves: number = MAX_MOUNTED_MARKDOWN_LEAVES,
): MarkdownLeafWindow {
  if (leaves.length === 0) {
    return { start: 0, end: 0, topSpacerHeight: 0, bottomSpacerHeight: 0 }
  }

  const startOffset = Math.max(0, scrollOffset - overscan)
  const endOffset = Math.max(startOffset, scrollOffset + viewportHeight + overscan)
  let offset = 0
  let start = 0
  while (start < leaves.length && offset + leaves[start].estimatedHeight < startOffset) {
    offset += leaves[start].estimatedHeight
    start += 1
  }

  let end = start
  let covered = offset
  let elements = 0
  while (end < leaves.length && covered < endOffset && end - start < maxMountedLeaves) {
    // Element-dense content is charged nothing by the height estimate, so the
    // leaf count alone would let a viewport's worth of one-row leaves mount
    // tens of thousands of nodes.
    if (end > start && elements + leaves[end].elements > MAX_MOUNTED_MARKDOWN_ELEMENTS) break
    covered += leaves[end].estimatedHeight
    elements += leaves[end].elements
    end += 1
  }

  if (end === start) end = Math.min(start + 1, leaves.length)
  const topSpacerHeight = sumHeights(leaves, 0, start)
  const bottomSpacerHeight = sumHeights(leaves, end, leaves.length)
  return { start, end, topSpacerHeight, bottomSpacerHeight }
}

/**
 * Folds the selected range into the units that actually mount. Consecutive
 * leaves of one semantic parent share ONE wrapper, so a windowed fence stays a
 * single card and a windowed table stays a single table.
 */
export function mergeMountedMarkdownLeaves(
  leaves: readonly MarkdownRenderLeaf[],
  start: number,
  end: number,
): MountedMarkdownLeaf[] {
  const units: MountedMarkdownLeaf[] = []
  let index = Math.max(0, start)
  const limit = Math.min(end, leaves.length)

  while (index < limit) {
    const first = leaves[index]
    let last = index
    while (last + 1 < limit && leaves[last + 1].unitId === first.unitId) last += 1

    const members = leaves.slice(index, last + 1)
    const children: ElementContent[] = []
    let text = ''
    for (const member of members) {
      for (const child of member.children) children.push(child)
      text += member.text
    }

    units.push({
      key: first.id,
      measurementKey: markdownUnitKey(members),
      kind: first.kind,
      tree: { type: 'root', children: foldWrappers(members, 0) },
      content: { type: 'root', children },
      text,
      codeSource: first.codeSource,
      codeStartOffset: first.codeStartOffset,
      codeContentOffset: first.codeContentOffset,
      codeContentLength: first.kind === 'code' ? children.map(textOf).join('').length : undefined,
      codeLanguage: first.codeLanguage,
      codeOpen: first.codeOpen,
    })
    index = last + 1
  }

  return units
}

const arrivalJsx = arrivalKeyedJsx(jsx)
const arrivalJsxs = arrivalKeyedJsx(jsxs)

/** Renders a hast tree through the caller's own component overrides. */
export function renderMarkdownTree(tree: Root, components?: Components): ReactNode {
  return toJsxRuntime(tree, {
    Fragment,
    components,
    ignoreInvalidStyle: true,
    jsx: arrivalJsx,
    jsxs: arrivalJsxs,
    passKeys: true,
    passNode: true,
  })
}

// HAST normally keys spans by sibling index. Removing a settled arrival span
// would then transfer its animation to a different word. Consume the source
// key here, before React reconciles, without adding an attribute to the DOM.
function arrivalKeyedJsx(factory: typeof jsx): typeof jsx {
  return (type, props, key) => {
    if (typeof props !== 'object' || props === null || !('data-prose-arrival-key' in props)) {
      return factory(type, props, key)
    }
    const arrivalKey = props['data-prose-arrival-key']
    if (typeof arrivalKey !== 'string') return factory(type, props, key)
    const { 'data-prose-arrival-key': _arrivalKey, ...rest } = props
    return factory(type, rest, arrivalKey)
  }
}

/* ── planning ──────────────────────────────────────────────────────────────── */

type PlanState = { sourceId: string; leaves: MarkdownRenderLeaf[] }

type Weight = { lines: number; characters: number; elements: number }

/**
 * Containers whose inter-child whitespace carries no meaning. Dropping it stops
 * a lone `"\n"` between `<thead>` and `<tbody>` from becoming its own leaf.
 */
const BLOCK_CONTAINERS = new Set([
  'aside',
  'blockquote',
  'details',
  'div',
  'dl',
  'li',
  'ol',
  'section',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'ul',
])

/**
 * Elements that start their own line. Whitespace between two of these is hast
 * serialization filler; whitespace next to anything else is a word separator.
 */
const BLOCK_LEVEL_TAGS = new Set([
  ...BLOCK_CONTAINERS,
  'dd',
  'dt',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'p',
  'pre',
  'td',
  'th',
])

/** Table parts that belong to every chunk of the body, not to one of them. */
const TABLE_STICKY = new Set(['caption', 'colgroup', 'thead'])

function planChildren(
  children: readonly ElementContent[],
  wrappers: readonly MarkdownLeafWrapper[],
  path: string,
  state: PlanState,
  parentUnitId?: string,
): void {
  const usable = usableChildren(children, wrappers)
  const groupId = `${state.sourceId}:${path === '' ? 'root' : path}`
  // The outermost wrapper's own group names the mounted unit. A recursion that
  // adds the FIRST wrapper starts a new unit; deeper ones inherit it.
  const unitId = parentUnitId ?? groupId
  const nestedUnitId = wrappers.length === 0 ? undefined : unitId
  const wrapperElements = countWrapperElements(wrappers)
  let buffer: ElementContent[] = []
  let bufferLines = 0
  let bufferCharacters = 0
  let bufferElements = 0
  let bufferStart = 0
  let chunkIndex = 0

  const push = (
    leafChildren: readonly ElementContent[],
    firstIndex: number,
    lines: number,
    characters: number,
    elements: number,
  ): void => {
    state.leaves.push({
      id: `${groupId}:${chunkIndex}`,
      groupId,
      unitId,
      kind: 'block',
      wrappers: withOrderedStart(wrappers, usable, firstIndex),
      children: leafChildren,
      text: '',
      codeSource: '',
      codeLanguage: '',
      codeOpen: false,
      characters,
      lines,
      elements: elements + wrapperElements,
      estimatedHeight: estimateHeight(lines, characters),
    })
    chunkIndex += 1
  }

  const flush = (): void => {
    if (buffer.length === 0) return
    push(buffer, bufferStart, bufferLines, bufferCharacters, bufferElements)
    buffer = []
    bufferLines = 0
    bufferCharacters = 0
    bufferElements = 0
  }

  for (let index = 0; index < usable.length; index += 1) {
    const child = usable[index]

    const weight = weigh(child)
    const oversized =
      weight.lines > MAX_MARKDOWN_LEAF_LINES ||
      weight.characters > MAX_MARKDOWN_LEAF_CHARACTERS ||
      weight.elements > MAX_MARKDOWN_LEAF_ELEMENTS

    if (oversized) {
      flush()
      // A fence too long to mount whole becomes its own group, so however many
      // chunks the window takes they fold back into ONE card. A fence that fits
      // stays an ordinary child and keeps rendering through the caller's own
      // `pre`/`code` overrides.
      if (wrappers.length === 0 && isCodeBlock(child)) {
        planCodeBlock(child, wrappers, `${path}/${index}`, state)
        continue
      }
      if (child.type === 'text') {
        for (const slice of sliceBoundedText(child.value)) {
          push([{ type: 'text', value: slice }], index, countBreaks(slice), slice.length, 0)
        }
        continue
      }
      if (child.type === 'element') {
        if (wrappers.length === 0 && !hasElementChild(child)) {
          planAtomicProse(child, `${path}/${index}`, state)
          continue
        }
        // A chain deeper than any reader can follow is dense in nesting rather
        // than in siblings, so recursing one more level would retain a wrapper
        // instead of windowing anything. Mount what fits and stop.
        const exhausted =
          wrappers.length >= MAX_MARKDOWN_WRAPPER_DEPTH &&
          weight.elements > MAX_MARKDOWN_LEAF_ELEMENTS
        if (child.children.length > 0 && !exhausted) {
          const { wrapper, rest } = splitWrapper(child, `${path}/${index}`)
          planChildren(
            rest,
            [...withOrderedStart(wrappers, usable, index), wrapper],
            `${path}/${index}`,
            state,
            nestedUnitId,
          )
          continue
        }
        if (weight.elements > MAX_MARKDOWN_LEAF_ELEMENTS) {
          const bounded = boundElements([child], MAX_MARKDOWN_LEAF_ELEMENTS)
          push(bounded, index, weight.lines, weight.characters, countElementList(bounded))
          continue
        }
      }
      push([child], index, weight.lines, weight.characters, weight.elements)
      continue
    }

    if (
      buffer.length > 0 &&
      (buffer.length + 1 > MAX_MARKDOWN_LEAF_CHILDREN ||
        bufferLines + weight.lines > MAX_MARKDOWN_LEAF_LINES ||
        bufferCharacters + weight.characters > MAX_MARKDOWN_LEAF_CHARACTERS ||
        bufferElements + weight.elements > MAX_MARKDOWN_LEAF_ELEMENTS)
    ) {
      flush()
    }
    if (buffer.length === 0) bufferStart = index
    buffer.push(child)
    bufferLines += weight.lines
    bufferCharacters += weight.characters
    bufferElements += weight.elements
  }

  flush()
}

/**
 * A fence always gets its own group, so however many chunks the window mounts
 * they fold back into ONE card whose copy action carries the whole fence.
 */
function planCodeBlock(
  pre: Element,
  wrappers: readonly MarkdownLeafWrapper[],
  path: string,
  state: PlanState,
): void {
  const code = pre.children.find(
    (child): child is Element => child.type === 'element' && child.tagName === 'code',
  )
  if (code === undefined) return

  const raw = textOf(code)
  const codeSource = raw.endsWith('\n') ? raw.slice(0, -1) : raw
  const codeLanguage = languageOf(code)
  const before = state.leaves.length

  planChildren(
    code.children,
    [
      ...wrappers,
      { id: `${path}#pre`, element: { ...pre, children: [] }, prefix: [] },
      { id: `${path}#code`, element: { ...code, children: [] }, prefix: [] },
    ],
    path,
    state,
  )

  let codeContentOffset = 0
  for (let index = before; index < state.leaves.length; index += 1) {
    const leaf = state.leaves[index]
    leaf.kind = 'code'
    leaf.codeSource = codeSource
    leaf.codeStartOffset = pre.position?.start.offset
    leaf.codeContentOffset = codeContentOffset
    codeContentOffset += leaf.children.map(textOf).join('').length
    leaf.codeLanguage = codeLanguage
    if (index === before) leaf.estimatedHeight += 56
  }
}

/**
 * The tail of a fence that has opened but not closed yet. It is planned as the
 * code block it is already becoming, so the card frame arrives with the opening
 * delimiter rather than with the closing one. The delimiter line itself is not
 * body text: its language goes to the card's chip instead.
 *
 * Nothing here is highlighted. Tokens land in the card as raw text and gain
 * their colors from the ordinary parse when the fence settles, which keeps the
 * per-token cost of a streaming fence at one text node.
 */
function planOpenFence(tail: string, path: string, state: PlanState): void {
  const firstBreak = tail.indexOf('\n')
  const language = fenceLanguage(firstBreak === -1 ? tail : tail.slice(0, firstBreak))
  const code: Element = {
    type: 'element',
    tagName: 'code',
    properties: language === '' ? {} : { className: [`language-${language}`] },
    // Always one child, empty body included: a fence whose first line has not
    // finished arriving has still opened, and its card is what says so.
    children: [{ type: 'text', value: firstBreak === -1 ? '' : tail.slice(firstBreak + 1) }],
  }
  const before = state.leaves.length
  planCodeBlock(
    { type: 'element', tagName: 'pre', properties: {}, children: [code] },
    [],
    path,
    state,
  )
  for (let index = before; index < state.leaves.length; index += 1) {
    state.leaves[index].codeOpen = true
  }
}

/**
 * A top-level block whose bulk is one unbroken run of text has no semantic
 * children to window, so it goes to the disclosed bounded viewer instead of
 * handing the layout engine one enormous wrapping text node.
 */
function planAtomicProse(element: Element, path: string, state: PlanState): void {
  const groupId = `${state.sourceId}:${path}`
  const value = textOf(element)
  let chunkIndex = 0
  for (const slice of sliceBoundedText(value)) {
    state.leaves.push({
      id: `${groupId}:${chunkIndex}`,
      groupId,
      unitId: groupId,
      kind: 'atomic-text',
      wrappers: [],
      children: [],
      text: slice,
      codeSource: '',
      codeLanguage: '',
      codeOpen: false,
      characters: slice.length,
      lines: countBreaks(slice),
      elements: 0,
      estimatedHeight: estimateHeight(countBreaks(slice), slice.length),
    })
    chunkIndex += 1
  }
}

function usableChildren(
  children: readonly ElementContent[],
  wrappers: readonly MarkdownLeafWrapper[],
): readonly ElementContent[] {
  const parent = wrappers.length === 0 ? null : wrappers[wrappers.length - 1].element
  if (parent !== null && !BLOCK_CONTAINERS.has(parent.tagName)) return children
  // Whitespace between two block siblings is hast's serialization filler and is
  // safe to drop. The identical-looking node between two inline siblings is a
  // word separator: dropping it renders `*a* *b*` as `ab`, deleting text the
  // author wrote. Only the filler case is droppable.
  const kept = children.filter((child, index) => {
    if (child.type !== 'text' || child.value.trim() !== '') return true
    return !isBlockBoundary(children, index)
  })
  return kept.length === children.length ? children : kept
}

/** True when nothing inline sits on either side of `index`. */
function isBlockBoundary(children: readonly ElementContent[], index: number): boolean {
  return isBlockSideOrEdge(children, index, -1) && isBlockSideOrEdge(children, index, 1)
}

function isBlockSideOrEdge(
  children: readonly ElementContent[],
  index: number,
  step: number,
): boolean {
  for (let at = index + step; at >= 0 && at < children.length; at += step) {
    const sibling = children[at]
    if (sibling.type === 'text') {
      if (sibling.value.trim() === '') continue
      return false
    }
    if (sibling.type !== 'element') continue
    return BLOCK_LEVEL_TAGS.has(sibling.tagName)
  }
  return true
}

function splitWrapper(
  element: Element,
  id: string,
): {
  wrapper: MarkdownLeafWrapper
  rest: ElementContent[]
} {
  if (element.tagName !== 'table') {
    return {
      wrapper: { id, element: { ...element, children: [] }, prefix: [] },
      rest: element.children,
    }
  }
  const sticky: ElementContent[] = []
  const rest: ElementContent[] = []
  for (const child of element.children) {
    if (child.type === 'element' && TABLE_STICKY.has(child.tagName)) sticky.push(child)
    else rest.push(child)
  }
  // The header travels with EVERY chunk of the body, so its cost is charged
  // once per mounted unit rather than once per document.
  const prefix =
    countElementList(sticky) <= MAX_MARKDOWN_WRAPPER_PREFIX_ELEMENTS
      ? sticky
      : boundElements(sticky, MAX_MARKDOWN_WRAPPER_PREFIX_ELEMENTS)
  return { wrapper: { id, element: { ...element, children: [] }, prefix }, rest }
}

/**
 * An ordered list cut mid-body must not restart at 1: each chunk's retained
 * `<ol>` declares the number its first mounted item actually carries.
 */
function withOrderedStart(
  wrappers: readonly MarkdownLeafWrapper[],
  children: readonly ElementContent[],
  firstIndex: number,
): readonly MarkdownLeafWrapper[] {
  if (wrappers.length === 0) return wrappers
  const last = wrappers[wrappers.length - 1]
  if (last.element.tagName !== 'ol') return wrappers

  let offset = 0
  for (let index = 0; index < firstIndex && index < children.length; index += 1) {
    const child = children[index]
    if (child.type === 'element' && child.tagName === 'li') offset += 1
  }
  if (offset === 0) return wrappers

  const declared = last.element.properties?.start
  const base = typeof declared === 'number' ? declared : 1
  return [
    ...wrappers.slice(0, -1),
    {
      ...last,
      element: {
        ...last.element,
        properties: { ...last.element.properties, start: base + offset },
      },
    },
  ]
}

/**
 * Rebuilds one mounted unit by nesting its leaves back under the wrappers they
 * were cut from, level by level.
 *
 * Folding each leaf's chain on its own instead would re-emit the whole chain
 * per leaf: a table body interrupted by an oversized row emits leaves at three
 * different depths, which used to render as three stacked tables, each paying
 * for the sticky header again.
 */
function foldWrappers(
  members: readonly MarkdownRenderLeaf[],
  depth: number,
): ElementContent[] {
  const content: ElementContent[] = []
  let index = 0

  while (index < members.length) {
    const leaf = members[index]
    if (leaf.wrappers.length <= depth) {
      for (const child of leaf.children) content.push(child)
      index += 1
      continue
    }

    const wrapper = leaf.wrappers[depth]
    let last = index
    while (
      last + 1 < members.length &&
      members[last + 1].wrappers.length > depth &&
      members[last + 1].wrappers[depth].id === wrapper.id
    ) {
      last += 1
    }

    content.push({
      ...wrapper.element,
      children: [...wrapper.prefix, ...foldWrappers(members.slice(index, last + 1), depth + 1)],
    })
    index = last + 1
  }

  return content
}

/* ── tree normalization ────────────────────────────────────────────────────── */

/**
 * Raw HTML stays disabled: every `raw` node becomes the literal text the author
 * wrote, exactly as react-markdown demotes it. URL-bearing properties go
 * through react-markdown's own transform, so a `javascript:` href is emptied
 * here rather than reaching the DOM.
 */
function normalizeTree(
  node: Root | RootContent,
  recognizeCallouts: boolean,
): void {
  if (node.type !== 'root' && node.type !== 'element') return
  if (node.type === 'element') {
    if (recognizeCallouts) normalizeCallout(node)
    for (const key of ['href', 'src']) {
      if (!Object.hasOwn(node.properties, key)) continue
      const url = String(node.properties[key] ?? '')
      const transformed = key === 'href' && localFileUrlPath(url) !== null ? url : defaultUrlTransform(url)
      // A filename followed by :line looks like a URI scheme to the generic
      // transform. Make the local-path syntax explicitly relative.
      node.properties[key] = key === 'href' && transformed === '' && /:\d+(?::\d+)?$/.test(url) &&
        isInlineFilePath(url) && workspaceFileHref(url) !== null ? `./${url}` : transformed
    }
  }
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index]
    if (child.type === 'raw') {
      node.children[index] = { type: 'text', value: child.value }
      continue
    }
    normalizeTree(child, recognizeCallouts)
  }
}

const CALLOUT_MARKER =
  /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][\t ]*(?:\n|$)/

/**
 * GitHub-style alerts are ordinary CommonMark blockquotes whose first line is a
 * reserved marker. Promote only that already-parsed shape, then remove only the
 * marker from its first paragraph. Unknown markers and malformed fences stay
 * exactly as the Markdown parser interpreted them.
 */
function normalizeCallout(element: Element): void {
  if (element.tagName !== 'blockquote') return

  const paragraphIndex = element.children.findIndex(
    child =>
      child.type === 'element' &&
      child.tagName === 'p',
  )
  if (paragraphIndex < 0) return

  for (let index = 0; index < paragraphIndex; index += 1) {
    const child = element.children[index]
    if (child.type !== 'text' || child.value.trim() !== '') return
  }

  const paragraph = element.children[paragraphIndex]
  if (paragraph.type !== 'element') return
  const first = paragraph.children[0]
  if (first?.type !== 'text') return

  const match = CALLOUT_MARKER.exec(first.value)
  if (match === null) return

  const kind = calloutKind(match[1])
  if (kind === null) return

  element.tagName = 'aside'
  element.properties = {
    ...element.properties,
    className: ['md-callout'],
    dataCalloutKind: kind,
  }

  first.value = first.value.slice(match[0].length)
  if (first.value.length === 0) paragraph.children.shift()
  if (paragraph.children.length === 0) element.children.splice(paragraphIndex, 1)
}

function calloutKind(marker: string): string | null {
  switch (marker) {
    case 'NOTE':
      return 'note'
    case 'TIP':
      return 'tip'
    case 'IMPORTANT':
      return 'important'
    case 'WARNING':
      return 'warning'
    case 'CAUTION':
      return 'caution'
    default:
      return null
  }
}

/* ── streaming ─────────────────────────────────────────────────────────────── */

/**
 * Offset of a trailing fence that has no closing delimiter yet, or null.
 *
 * CommonMark closes an open fence at end of document, so the parser hands back
 * a finished code block for text the model is still writing. Classifying the
 * already-parsed node's own slice (never re-parsing the source) tells the two
 * apart: a closed fence's slice ends with its delimiter, an open one's ends
 * with the code itself.
 */
function findUnterminatedFence(mdast: MdastRoot, source: string): number | null {
  const last = mdast.children[mdast.children.length - 1]
  if (last === undefined || last.type !== 'code') return null
  const start = last.position?.start.offset
  const end = last.position?.end.offset
  if (start === undefined || end === undefined) return null
  if (source.slice(end).trim() !== '') return null

  const raw = source.slice(start, end)
  if (fenceRunLength(raw) === 0) return null

  const firstBreak = raw.indexOf('\n')
  if (firstBreak === -1) return start
  const body = raw.slice(firstBreak + 1)
  const trimmed = body.endsWith('\n') ? body.slice(0, -1) : body
  return trimmed === last.value ? start : null
}

/** Whether a slice is one unterminated fence and nothing else. */
function isWholeUnterminatedFence(
  processor: ReturnType<typeof markdownProcessor>,
  tail: string,
): boolean {
  const mdast = processor.parse(tail)
  return mdast.children.length === 1 && findUnterminatedFence(mdast, tail) === 0
}

type PositionedNode = {
  type: string
  position?: { start: { line: number; offset?: number }; end: { line: number; offset?: number } }
  children?: PositionedNode[]
}

/**
 * Definitions resolve uses anywhere in the document, in either direction, and
 * footnote references renumber and rewrite the generated footnote section. A
 * document holding any of them never re-reads one block alone.
 */
function hasCrossBlockReference(node: PositionedNode): boolean {
  if (node.type === 'definition' || node.type === 'footnoteDefinition' || node.type === 'footnoteReference') return true
  return node.children?.some(hasCrossBlockReference) ?? false
}

/** Whether the line before `lineStart` is blank. */
function followsBlankLine(source: string, lineStart: number): boolean {
  if (lineStart === 0) return false
  const previousLineStart = source.lastIndexOf('\n', lineStart - 2) + 1
  return /^[ \t\r]*$/.test(source.slice(previousLineStart, lineStart - 1))
}

/**
 * Whether each top-level block became exactly one root child, newline-separated.
 * Plugins may replace a block's element (KaTeX does, without positions), so the
 * settled prefix is cut by this count rather than by source positions.
 */
function hasOneChildPerBlock(tree: Root, blocks: number): boolean {
  return tree.children.length === blocks * 2 - 1 &&
    tree.children.every((child, index) =>
      index % 2 === 0 || (child.type === 'text' && child.value === '\n'))
}

/**
 * A list item or indented code block can take in a later block across a blank
 * line. While the first line of the block after it is still arriving, `6` can
 * become `6. item` and join the list above, so that list is not settled yet.
 */
function canAbsorbFollowingBlock(node: MdastRoot['children'][number], source: string): boolean {
  if (node.type === 'list') return true
  if (node.type !== 'code') return false
  const start = node.position?.start.offset
  return start === undefined || fenceRunLength(source.slice(start)) === 0
}

/**
 * The latest top-level block that starts after a blank line and whose previous
 * block cannot take it in, as an index into `blocks`; null when there is none.
 */
function latestSettledBoundary(blocks: MdastRoot['children'], source: string): { index: number; lineStart: number } | null {
  // This boundary search splits lines only at LF, while remark-parse also
  // advances block positions across lone CR characters.
  if (/(^|[^\r])\r(?!\n)/.test(source)) return null
  for (let index = blocks.length - 1; index > 0; index -= 1) {
    const start = blocks[index]!.position?.start.offset
    if (start === undefined) return null
    const lineStart = source.lastIndexOf('\n', start - 1) + 1
    if (followsBlankLine(source, lineStart) && !canAbsorbFollowingBlock(blocks[index - 1]!, source)) {
      return { index, lineStart }
    }
  }
  return null
}

/** Where the full document's re-readable tail starts, when no reference ties blocks together. */
function findTrailingBlock(mdast: MdastRoot, source: string, tree: Root): TrailingBlock | null {
  const blocks = mdast.children.length
  if (hasCrossBlockReference(mdast as PositionedNode) || !hasOneChildPerBlock(tree, blocks)) return null
  const boundary = latestSettledBoundary(mdast.children, source)
  if (boundary === null) return null
  return {
    lineStart: boundary.lineStart,
    line: mdast.children[boundary.index]!.position!.start.line,
    settledChildren: boundary.index * 2,
  }
}

/**
 * Parses from `block` to the end as its own document, positioned as in the
 * whole source, and finds the boundary for the next update. Null when the
 * re-read text needs the whole document: a reference, or an open fence, which
 * the full path plans separately.
 */
function reparseTrailingBlocks(
  processor: ReturnType<typeof markdownProcessor>,
  markdownSource: string,
  source: string,
  block: TrailingBlock,
  math: boolean,
  recognizeCallouts: boolean,
): { tree: Root; trailingBlock: TrailingBlock } | null {
  const slice = markdownSource.slice(block.lineStart)
  // A leading BOM is stripped at the start of a standalone parse, but is
  // ordinary content at this position in the complete document.
  if (slice.startsWith('\uFEFF')) return null
  const mdast = processor.parse(slice)
  const blocks = mdast.children.length
  if (blocks === 0) return null
  if (hasCrossBlockReference(mdast as PositionedNode) || findUnterminatedFence(mdast, slice) !== null) return null
  if (math) markBracketDisplayMath(mdast, source.slice(block.lineStart))
  const boundary = latestSettledBoundary(mdast.children, slice)
  const trailingBlock = boundary === null
    ? block
    : {
      lineStart: block.lineStart + boundary.lineStart,
      line: block.line + mdast.children[boundary.index]!.position!.start.line - 1,
      settledChildren: block.settledChildren + boundary.index * 2,
    }
  shiftPositions(mdast as PositionedNode, block.line - 1, block.lineStart)
  const tree = processor.runSync(mdast)
  normalizeTree(tree, recognizeCallouts)
  if (!hasOneChildPerBlock(tree, blocks)) return null
  return { tree, trailingBlock }
}

/** The line starts at column 1 in both parses, so only lines and offsets move. */
function shiftPositions(node: PositionedNode, lines: number, offset: number): void {
  if (node.position) {
    for (const point of [node.position.start, node.position.end]) {
      point.line += lines
      if (point.offset !== undefined) point.offset += offset
    }
  }
  for (const child of node.children ?? []) shiftPositions(child, lines, offset)
}

/**
 * The language word an opening delimiter declares, or empty.
 *
 * Only a bare word qualifies, which is the same shape the settled fence's own
 * `language-` class carries: the chip then reads identically before and after
 * the fence closes, instead of changing under the reader on settlement.
 */
function fenceLanguage(openingLine: string): string {
  const trimmed = openingLine.trimStart()
  const marker = trimmed[0]
  if (marker !== '`' && marker !== '~') return ''
  let index = 0
  while (trimmed[index] === marker) index += 1
  const info = trimmed.slice(index).trim()
  const word = /^\w+/.exec(info)
  return word === null ? '' : word[0]
}

/** Length of an opening fence run, or 0 when the slice does not open one. */
function fenceRunLength(raw: string): number {
  let index = 0
  while (index < 3 && raw[index] === ' ') index += 1
  const marker = raw[index]
  if (marker !== '`' && marker !== '~') return 0
  let run = 0
  while (raw[index + run] === marker) run += 1
  return run >= 3 ? run : 0
}

const PLAIN_STREAM_TEXT = /^[\p{L}\p{N} ,.;:!?]+$/u

function isPlainParagraphText(source: string): boolean {
  if (!source || !/^[\p{L}]/u.test(source) || !PLAIN_STREAM_TEXT.test(source)) return false
  const text = source.trimEnd()
  if (/\bwww\.$/i.test(text)) return false
  const withoutSentenceEnd = text.endsWith('.') ? text.slice(0, -1) : text
  return !withoutSentenceEnd.includes('.')
}

function isPlainParagraphAppend(body: string, suffix: string, tree: Root): boolean {
  if (!/^ ?[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*(?:[.,!?])? *$/u.test(suffix)) return false
  // GFM can recognize a link as soon as the final period arrives.
  if (suffix.includes('.') && /www\.$/i.test(body.slice(-3) + suffix.trimEnd())) return false
  const lastBlockStart = Math.max(body.lastIndexOf('\n\n'), body.lastIndexOf('\r\n\r\n'))
  const lastBlock = body.slice(lastBlockStart < 0 ? 0 : lastBlockStart + (body.startsWith('\r\n\r\n', lastBlockStart) ? 4 : 2))
  if (!isPlainParagraphText(lastBlock)) return false
  const paragraph = [...tree.children].reverse().find(child => child.type === 'element')
  return paragraph?.type === 'element' &&
    paragraph.tagName === 'p' && paragraph.children.length === 1 &&
    paragraph.children[0]?.type === 'text'
}

function isPlainParagraphAppendable(source: string, tree: Root): boolean {
  return isPlainParagraphAppend(source, ' x', tree)
}

function extendNodePosition(position: Position | undefined, length: number): Position | undefined {
  if (!position) return position
  return {
    ...position,
    end: {
      ...position.end,
      column: position.end.column + length,
      ...(position.end.offset === undefined ? {} : { offset: position.end.offset + length }),
    },
  }
}

/* ── measurement ───────────────────────────────────────────────────────────── */

function weigh(node: ElementContent): Weight {
  const characters = countCharacters(node)
  const breaks = countBreaks(textOf(node))
  const start = node.position?.start.line
  const end = node.position?.end.line
  const spanned = start === undefined || end === undefined ? 0 : Math.max(1, end - start + 1)
  return { lines: Math.max(spanned, breaks), characters, elements: countElements(node) }
}

function countCharacters(node: ElementContent): number {
  if (node.type === 'text' || node.type === 'raw') return node.value.length
  if (node.type !== 'element') return 0
  let total = 0
  for (const child of node.children) total += countCharacters(child)
  return total
}

/** Elements this node mounts, itself included. Text nodes cost nothing here. */
function countElements(node: ElementContent): number {
  if (node.type !== 'element') return 0
  let total = 1
  for (const child of node.children) total += countElements(child)
  return total
}

function countElementList(nodes: readonly ElementContent[]): number {
  let total = 0
  for (const node of nodes) total += countElements(node)
  return total
}

/**
 * Every retained wrapper and its sticky prefix mounts with each unit, so the
 * chain is charged to the leaves that pull it in. Over-counting inside one unit
 * is deliberate: the window budget must bound mounted nodes from above.
 */
function countWrapperElements(wrappers: readonly MarkdownLeafWrapper[]): number {
  let total = 0
  for (const wrapper of wrappers) total += 1 + countElementList(wrapper.prefix)
  return total
}

/**
 * A copy of `nodes` cut to at most `budget` mounted elements, depth first, so
 * the structure that survives is still the structure the author opened.
 */
function boundElements(
  nodes: readonly ElementContent[],
  budget: number,
): ElementContent[] {
  let remaining = budget
  const walk = (list: readonly ElementContent[]): ElementContent[] => {
    const kept: ElementContent[] = []
    for (const node of list) {
      if (remaining <= 0) break
      if (node.type !== 'element') {
        kept.push(node)
        continue
      }
      remaining -= 1
      kept.push({ ...node, children: walk(node.children) })
    }
    return kept
  }
  return walk(nodes)
}

/** Cuts one unbroken run of text at whichever ceiling it reaches first. */
function sliceBoundedText(value: string): string[] {
  const slices: string[] = []
  let start = 0
  while (start < value.length) {
    let end = Math.min(start + MAX_MARKDOWN_LEAF_CHARACTERS, value.length)
    let breaks = 0
    for (let index = start; index < end; index += 1) {
      if (value.charCodeAt(index) !== 10) continue
      breaks += 1
      if (breaks >= MAX_MARKDOWN_LEAF_LINES) {
        end = index + 1
        break
      }
    }
    slices.push(value.slice(start, end))
    start = end
  }
  return slices
}

function countBreaks(value: string): number {
  let total = 0
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 10) total += 1
  }
  return total
}

function textOf(node: ElementContent): string {
  if (node.type === 'text' || node.type === 'raw') return node.value
  if (node.type !== 'element') return ''
  let total = ''
  for (const child of node.children) total += textOf(child)
  return total
}

function hasElementChild(element: Element): boolean {
  return element.children.some(child => child.type === 'element')
}

function isCodeBlock(node: ElementContent): node is Element {
  return (
    node.type === 'element' &&
    node.tagName === 'pre' &&
    node.children.some(child => child.type === 'element' && child.tagName === 'code')
  )
}

function languageOf(code: Element): string {
  const className = code.properties?.className
  if (!Array.isArray(className)) return ''
  for (const entry of className) {
    const name = String(entry)
    if (name.startsWith('language-')) return name.slice('language-'.length)
  }
  return ''
}

function estimateHeight(lines: number, characters: number): number {
  const wrapped = Math.ceil(characters / 120)
  return Math.max(lines, wrapped, 1) * 24
}

function sumHeights(
  leaves: readonly MarkdownRenderLeaf[],
  start: number,
  end: number,
): number {
  let total = 0
  for (let index = start; index < end; index += 1) total += leaves[index].estimatedHeight
  return total
}

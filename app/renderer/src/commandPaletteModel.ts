/**
 * CommandPalette model (P3-7) — the pure item catalog + fuzzy filter the ⌘K
 * palette renders. No React here so the action inventory and ranking are
 * unit-testable in isolation.
 *
 * Every item is a REAL action wired to an existing App handler or host-API call
 * (SECURITY-MINIMUM: the palette adds no capability — it only invokes the same
 * host methods the TabBar/Sidebar already expose). There are NO mocked entries
 * and NO dead rows: an action only appears when it can actually run in the
 * current shell state, and session rows come straight from the live ∪ restorable
 * roster (`selectShellDescriptors` — the same `SessionDescriptor` source the
 * Sidebar reads). Each row's status chip is derived from the shared
 * `sessionStatusVisual` (audit §I.2). Session search is a filter over those
 * rows' identity fields.
 */

import type { SessionDescriptor } from '../../shared/hostApi.js'
import type { SessionId, SlashCatalogEntry } from '../../shared/protocol.js'
import { sessionStatusVisual } from './sessionStatusVisual.js'
import type { TabTone } from './tabStatus.js'
import { tabLabel } from './tabBarModel.js'
import type { PaneFileEntry } from './transcriptPaneFiles.js'

export type PaletteItemKind = 'action' | 'session' | 'file'

export type PaletteItem = {
  id: string
  kind: PaletteItemKind
  /** Section header the item renders under ('Actions' | 'Sessions'). */
  group: string
  label: string
  /** Right-aligned context: a shortcut for actions, the cwd for sessions. */
  detail?: string
  /** Session status label (e.g. 'live', 'crashed'); drives the row's chip. */
  state?: string
  /** Session status tone for the dot/chip; absent for actions. */
  tone?: TabTone
  /** AX name: for sessions, identity + state (GUI-VERIFICATION honesty rule 3). */
  ariaLabel: string
  /** Extra searchable text (cwd, engine id, synonyms) folded into filtering. */
  keywords: string
  /** Original item id when this is the session-local Recent projection. */
  recentOf?: string
  run: () => void
}

export type PalettePage = 'chat' | 'sessions' | 'goals' | 'accounts' | 'usage' | 'settings'

export type PaletteHandlers = {
  newSession: () => void
  closeActiveSession: () => void
  restartActiveSession: () => void
  copyActiveTranscript: () => void
  inspectScripts?: () => void
  selectLiveSession: (sessionId: SessionId) => void
  restoreSession: (sessionId: SessionId) => void
  openTasks: () => void
  navigatePage: (page: PalettePage) => void
  openFile?: (path: string, external: boolean) => void
}

export type PaletteInput = {
  rows: SessionDescriptor[]
  activeSessionId: SessionId | null
  /** Active sidecar's real slash catalog; navigation rows are never mocked. */
  slashCatalog?: readonly SlashCatalogEntry[]
  /** Most-recently invoked real palette item ids, newest first. */
  recentItemIds?: readonly string[]
  files?: readonly PaneFileEntry[]
  handlers: PaletteHandlers
}

/**
 * Palette-only. P4-33 tried to reuse this for the COMPOSER's slash picker (the
 * prototype's `onCommandRoute`) and reverted: in the palette, picking a row means
 * "take me there", but in the composer it means "run this command", and every
 * command reachable there has a real engine implementation to run. See the
 * ledger row for §06 `onCommandRoute`.
 */
const PAGE_NAV_BY_COMMAND: Readonly<Record<string, PalettePage>> = {
  accounts: 'accounts',
  'switch-account': 'accounts',
  cost: 'accounts',
  usage: 'accounts',
  stats: 'accounts',
  resume: 'sessions',
  goals: 'goals',
  tasks: 'chat',
  bashes: 'chat',
  agents: 'settings',
  permissions: 'settings',
  mcp: 'settings',
  skills: 'settings',
  config: 'settings',
  doctor: 'settings',
  status: 'settings',
}

/**
 * Build the palette's action + session inventory for the current shell state.
 * Actions that need an active session (close/restart/copy) are omitted when
 * there is none, so a disabled/no-op row can never appear.
 */
export function buildPaletteItems(input: PaletteInput): PaletteItem[] {
  const {
    rows,
    activeSessionId,
    slashCatalog = [],
    recentItemIds = [],
    handlers,
  } = input
  const items: PaletteItem[] = []

  items.push({
    id: 'action:new-session',
    kind: 'action',
    group: 'Actions',
    label: 'New session',
    detail: '⌘T',
    ariaLabel: 'New session',
    keywords: 'create open tab new',
    run: handlers.newSession,
  })

  if (activeSessionId) {
    items.push({
      id: 'action:close-active',
      kind: 'action',
      group: 'Actions',
      label: 'Close active session',
      detail: '⌘W',
      ariaLabel: 'Close active session',
      keywords: 'close active tab',
      run: handlers.closeActiveSession,
    })
    items.push({
      id: 'action:restart-active',
      kind: 'action',
      group: 'Actions',
      label: 'Restart active session',
      ariaLabel: 'Restart active session',
      keywords: 'restart respawn reload active',
      run: handlers.restartActiveSession,
    })
    items.push({
      id: 'action:copy-active',
      kind: 'action',
      group: 'Actions',
      label: 'Copy active transcript for LLM',
      ariaLabel: 'Copy active transcript for LLM',
      keywords: 'copy transcript export clipboard llm',
      run: handlers.copyActiveTranscript,
    })
    if (handlers.inspectScripts) items.push({
      id: 'action:inspect-scripts',
      kind: 'action',
      group: 'Actions',
      label: 'Inspect Scripts',
      ariaLabel: 'Inspect Scripts',
      keywords: 'script code source output receipt transcript history',
      run: handlers.inspectScripts,
    })
  }

  items.push({
    id: 'action:open-tasks',
    kind: 'action',
    group: 'Actions',
    label: 'Background tasks',
    ariaLabel: 'Background tasks',
    keywords: 'tasks background bash agent dream teammate workflow monitor /tasks',
    run: handlers.openTasks,
  })

  for (const descriptor of rows) {
    const id = descriptor.appSessionId
    const title = tabLabel(descriptor)
    const restorable = descriptor.restorable
    // Same status vocabulary the Sidebar/TabBar paint (audit §I.2). A palette
    // row is always a registry row, so `inRegistry` is true.
    const { label, tone } = sessionStatusVisual(
      descriptor.status,
      restorable,
      true,
      descriptor.parked,
    )
    items.push({
      id: `session:${id}`,
      kind: 'session',
      group: 'Sessions',
      label: title,
      detail: descriptor.cwd,
      state: label,
      tone,
      ariaLabel: `session ${title}, ${label}${
        restorable ? ', restorable' : ''
      }`,
      keywords: `${descriptor.cwd} ${descriptor.engineSessionId ?? ''} ${label}`,
      // A restorable row re-spawns via restoreSession; a live row focuses its
      // tab — exactly the Sidebar's activate() split.
      run: () =>
        restorable
          ? handlers.restoreSession(id)
          : handlers.selectLiveSession(id),
    })
  }

  const seenCommands = new Set<string>()
  for (const entry of slashCatalog) {
    const name = entry.name.replace(/^\/+/, '')
    const page = PAGE_NAV_BY_COMMAND[name]
    if (!page || seenCommands.has(name)) continue
    seenCommands.add(name)
    items.push({
      id: `command:/${name}`,
      kind: 'action',
      group: 'Commands',
      label: `/${name}`,
      detail: entry.argumentHint,
      ariaLabel: `Navigate with /${name}`,
      keywords: `${entry.description} ${entry.argumentHint ?? ''} navigate ${page}`,
      run: () => handlers.navigatePage(page),
    })
  }

  if (handlers.openFile) for (const file of input.files ?? []) items.push({
    id: `file:${file.key}`, kind: 'file', group: 'Files', label: `${file.filename}${file.external ? ' ↗' : ''}`,
    detail: file.parent, ariaLabel: `Open ${file.path}`, keywords: file.path,
    run: () => handlers.openFile?.(file.path, file.external),
  })

  // Cosmetic recents stay session-local renderer state: a projection of real
  // invocations, never a fabricated fixture or persistence layer. Like the
  // prototype, the Recent rows duplicate their canonical rows above a divider.
  const byId = new Map(items.map(item => [item.id, item]))
  const recentItems = recentItemIds.flatMap(id => {
    const item = byId.get(id)
    return item
      ? [{ ...item, id: `recent:${id}`, group: 'Recent', recentOf: id }]
      : []
  })
  return [...recentItems, ...items]
}

/**
 * Filter + rank items for a query (case-insensitive substring over the label
 * and folded keywords). Ranking: label-prefix, then label-substring, then a
 * keyword-only match; ties keep the input order (Actions before Sessions,
 * recency within Sessions). An empty query returns everything unchanged.
 */
export function filterPaletteItems(
  items: PaletteItem[],
  query: string,
): PaletteItem[] {
  const q = query.trim().toLowerCase()
  if (q.length === 0) return items.filter(item => item.kind !== 'file')

  const ranked: Array<{ item: PaletteItem; rank: number; order: number }> = []
  items.forEach((item, order) => {
    // Recent is an empty-query convenience section, not a duplicated search
    // result (the prototype's searching branch searches the canonical catalog).
    if (item.recentOf) return
    const label = item.label.toLowerCase()
    if (label.startsWith(q)) {
      ranked.push({ item, rank: 0, order })
    } else if (label.includes(q)) {
      ranked.push({ item, rank: 1, order })
    } else if (`${label} ${item.keywords.toLowerCase()}`.includes(q)) {
      ranked.push({ item, rank: 2, order })
    }
  })

  return ranked
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.order - b.order))
    .map(entry => entry.item)
}

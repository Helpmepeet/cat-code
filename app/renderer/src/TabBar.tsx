/**
 * TabBar — a mixed session/page strip. Presentational: session tabs receive
 * per-tab visual state, page tabs are renderer-only, and all host calls live in App.
 *
 * ARIA tab widget with roving tabindex: only the active tab is tabbable, arrows
 * move focus+selection between tabs, Enter/Space activate. This is an unmodified-
 * key handler scoped to a focused tab, so it never collides with the global
 * ⌘1..9 chords (App) or with typing in the prompt input.
 */

import {
  memo,
  useContext, useLayoutEffect, useRef, useState,
  type AnimationEventHandler, type KeyboardEvent,
} from 'react'
import { useEntranceLatch } from './entranceLatch.js'
import type { SessionDescriptor } from '../../shared/hostApi.js'
import type { SessionId } from '../../shared/protocol.js'
import {
  SESSION_ACTIONS_MENU_WIDTH,
  type SessionActionsAnchor,
} from './sessionActions.js'
import { tabLabel } from './tabBarModel.js'
import { basename } from './pathUtils.js'
import { HoverTooltip } from './hoverTooltip.js'
import { useHoverTooltip } from './useHoverTooltip.js'
import { targetKey, type NavigationTarget, type PageTab } from './pageTabNavigation.js'
import type { TabVisualState } from './tabStatus.js'
import { SESSION_WORK_MARK_LABEL, SessionWorkMarksContext } from './sessionWorkState.js'
import { WorkMarkGlyph } from './SessionWorkMarkGlyph.js'
import { ActionBranchIcon } from './SessionActionIcons.js'
import type { MacFullscreenLayout } from '../../shared/fullscreenLayout.js'
import {
  useTrafficLightWell,
  type FullscreenMediaQuery,
} from './windowChrome.js'

export type TabModel = {
  descriptor: SessionDescriptor
  visual: TabVisualState
  /** A peer brought this session into the strip and the user has not opened it since. */
  unopened?: boolean
}

export type TabBarEntry =
  | { kind: 'session'; model: TabModel }
  | { kind: 'page'; page: PageTab }

const PAGE_LABELS: Record<PageTab, string> = {
  scheduled: 'Scheduled',
  goals: 'Goals',
  accounts: 'Accounts',
  usage: 'Analytics',
  settings: 'Settings',
  sessions: 'Sessions',
}

export const TabBar = memo(function TabBar({
  tabs,
  navigationTabs,
  selectedTarget,
  activeSessionId,
  rosterReady = true,
  onSelect,
  onClose,
  onSelectTarget,
  onCloseTarget,
  onRestart,
  onNewTab,
  onOpenActions,
  actionsOpen = false,
  peek = false,
  peerPeekSessionId,
  overlay = false,
  fullscreenMedia,
}: {
  tabs: TabModel[]
  navigationTabs?: TabBarEntry[]
  selectedTarget?: NavigationTarget | null
  activeSessionId?: SessionId | null
  /** App's host roster snapshot has completed, including an empty roster. */
  rosterReady?: boolean
  onSelect: (sessionId: SessionId) => void
  onClose: (sessionId: SessionId) => void
  onSelectTarget?: (target: NavigationTarget) => void
  onCloseTarget?: (target: NavigationTarget) => void
  onRestart: (sessionId: SessionId) => void
  onNewTab: () => void
  /**
   * P4-6b — open the session-actions ⋯ overflow for the active tab (the
   * prototype's chat-header actions menu, whose title now lives in the TabBar).
   * Optional + additive: the ⋯ renders only when this is wired, so headless
   * TabBar tests that omit it are untouched. App owns the SessionActionsMenu +
   * MetadataInspector overlays; the tab only raises the anchor (the button rect).
   */
  onOpenActions?: (
    sessionId: SessionId,
    anchor: SessionActionsAnchor,
  ) => void
  actionsOpen?: boolean
  peek?: boolean
  peerPeekSessionId?: SessionId
  overlay?: boolean
  /** Injectable only so a test can drive the fullscreen subscription
   * (`windowChrome.ts`); the app never passes it. */
  fullscreenMedia?: FullscreenMediaQuery | null
}) {
  const entries: TabBarEntry[] = navigationTabs ??
    tabs.map(model => ({ kind: 'session', model }))
  const selected: NavigationTarget | null = navigationTabs
    ? selectedTarget ?? null
    : activeSessionId
      ? { kind: 'session', sessionId: activeSessionId }
      : null
  const selectTarget = (target: NavigationTarget) => {
    if (onSelectTarget) onSelectTarget(target)
    else if (target.kind === 'session') onSelect(target.sessionId)
  }
  const closeTarget = (target: NavigationTarget) => {
    if (onCloseTarget) onCloseTarget(target)
    else if (target.kind === 'session') onClose(target.sessionId)
  }
  // macOS hides the traffic lights in fullscreen, and the well is dead chrome
  // once they are gone.
  const reserveWell = useTrafficLightWell(fullscreenMedia)
  const [macFullscreen, setMacFullscreen] = useState<MacFullscreenLayout | null>(null)
  useLayoutEffect(() => window.catcode?.onMacFullscreenLayout?.(setMacFullscreen), [])
  useLayoutEffect(() => {
    if (macFullscreen?.leftSafeWidth == null) return
    const root = document.documentElement
    const { leftSafeWidth, notchTop, displayWidth } = macFullscreen
    root.dataset.macFullscreenNotch = ''
    // Viewport ratios keep the safe area aligned when renderer zoom changes.
    root.style.setProperty('--fullscreen-notch-left', `${leftSafeWidth / displayWidth * 100}vw`)
    root.style.setProperty('--fullscreen-notch-top', `${notchTop / displayWidth * 100}vw`)
    return () => {
      delete root.dataset.macFullscreenNotch
      root.style.removeProperty('--fullscreen-notch-left')
      root.style.removeProperty('--fullscreen-notch-top')
    }
  }, [macFullscreen])
  // Roving-tabindex focus targets — one entry per tab, so arrow keys can move
  // DOM focus to the neighbouring tab.
  const tabRefs = useRef<Array<HTMLDivElement | null>>([])
  const committedTabIds = useRef<Set<string> | null>(null)
  const hydrationCommitted = useRef(false)
  const freshTabs = new Set(
    entries.map(entry => targetKey(entryTarget(entry))).filter(key =>
      rosterReady && hydrationCommitted.current && !committedTabIds.current?.has(key),
    ),
  )
  const entrance = useEntranceLatch(freshTabs)

  // Exactly one tab is tabbable (roving tabindex): the active one, or the first
  // tab when nothing is active yet, so the tablist is always keyboard-reachable.
  const activeIndex = entries.findIndex(tab =>
    selected !== null && targetKey(entryTarget(tab)) === targetKey(selected),
  )
  const tabbableIndex = activeIndex >= 0 ? activeIndex : 0
  const peerPeekIndex = peerPeekSessionId === undefined ? -1 : entries.findIndex(entry =>
    entry.kind === 'session' && entry.model.descriptor.appSessionId === peerPeekSessionId,
  )

  useLayoutEffect(() => {
    committedTabIds.current = new Set(entries.map(entry => targetKey(entryTarget(entry))))
    if (rosterReady) hydrationCommitted.current = true
  }, [entries, rosterReady])

  useLayoutEffect(() => {
    if (activeIndex < 0) return
    tabRefs.current[activeIndex]?.scrollIntoView?.({
      inline: 'nearest',
      block: 'nearest',
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
    })
  }, [activeIndex, selected, macFullscreen])

  useLayoutEffect(() => {
    const tab = tabRefs.current[peerPeekIndex]
    const scroller = tab?.parentElement
    if (!tab || !scroller || actionsOpen || scroller.matches(':hover') ||
      scroller.contains(document.activeElement)) return
    // Pan only the strip, and never move tabs under an ongoing interaction.
    const bounds = tab.getBoundingClientRect()
    const viewport = scroller.getBoundingClientRect()
    const left = bounds.left < viewport.left ? bounds.left - viewport.left
      : Math.max(0, bounds.right - viewport.right)
    if (left === 0) return
    scroller.scrollBy?.({
      left,
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
    })
  }, [actionsOpen, peerPeekIndex, peerPeekSessionId])

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number) => {
    if (event.target !== event.currentTarget) return
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    const entry = entries[index]
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowLeft':
      case 'Home':
      case 'End': {
        if (entries.length === 0) return
        event.preventDefault()
        const target =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? entries.length - 1
              : event.key === 'ArrowRight'
                ? (index + 1) % entries.length
                : (index - 1 + entries.length) % entries.length
        const next = entries[target]
        if (next) selectTarget(entryTarget(next))
        tabRefs.current[target]?.focus()
        return
      }
      case 'Enter':
      case ' ': {
        if (!entry) return
        event.preventDefault()
        selectTarget(entryTarget(entry))
        return
      }
      default:
        return
    }
  }

  const strip = (
    <div
      /* The in-flow strip doubles as the title bar. In overlay mode the
       * wrapper keeps the traffic-light well draggable even when hidden. */
      className="relative z-10 flex h-10 shrink-0 items-stretch bg-shell-chrome [-webkit-app-region:drag]"
      /* Flow chrome, so glass thins it (`theme.css`). The marker is on the
       * element rather than on `bg-shell-chrome`, because that token also
       * grounds nine floating menus that must stay opaque over the
       * transcript. */
      data-window-chrome
      data-workspace-tab-bar
      role="tablist"
      aria-label="Workspace tabs"
    >
      {/* The traffic lights are drawn by macOS on top of the page, so this is
       * the one piece of the bar that has to be empty. 84 = the 12px
       * `trafficLightPosition` inset in `main.ts` + 52px of buttons + 20
       * clearance before the first tab — one measurement written twice, so a
       * change to that inset belongs here too. Two STATIC classes rather than an
       * interpolated width: an arbitrary-value class built at runtime silently
       * no-ops in this Tailwind setup (CLAUDE.md). */}
      <div
        className={reserveWell && !macFullscreen ? 'w-[84px] shrink-0' : 'w-0 shrink-0'}
        data-workspace-tab-well
        aria-hidden="true"
      />

      {macFullscreen ? (
        <button
          type="button"
          onClick={() => window.catcode.exitMacFullscreen?.()}
          title="Exit fullscreen (Control + Command + F)"
          className="shrink-0 px-3 text-xs text-text-muted hover:text-text-primary [-webkit-app-region:no-drag]"
        >
          Exit fullscreen
        </button>
      ) : null}

      {/* `-mb-px pb-px` extends the scroller one pixel past the bar. The active
       * tab's cover shadow paints that row over the content panel's top border
       * (`tabClass`); the scroller clips at its padding edge, so the row has to
       * be inside it, and the bar must not clip either (no `overflow-hidden`). */}
      <div className="-mb-px flex flex-1 items-stretch overflow-x-auto overflow-y-hidden pb-px [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {entries.map((entry, index) => entry.kind === 'page' ? (
          <PageTabButton
            key={targetKey(entryTarget(entry))}
            ref={element => {
              tabRefs.current[index] = element
              entrance.refFor(targetKey(entryTarget(entry)), 'animate-tab-in')(element)
            }}
            page={entry.page}
            index={index}
            arriving={entrance.active.has(targetKey(entryTarget(entry)))}
            onArrivalAnimationEnd={event => entrance.onAnimationEnd(targetKey(entryTarget(entry)), event)}
            active={selected?.kind === 'page' && selected.page === entry.page}
            beforeActive={index === activeIndex - 1}
            tabbable={index === tabbableIndex}
            onSelect={() => selectTarget(entryTarget(entry))}
            onClose={() => closeTarget(entryTarget(entry))}
            onKeyDown={event => onTabKeyDown(event, index)}
          />
        ) : (
          <Tab
            key={targetKey(entryTarget(entry))}
            ref={element => {
              tabRefs.current[index] = element
              entrance.refFor(targetKey(entryTarget(entry)), 'animate-tab-in')(element)
            }}
            tab={entry.model}
            index={index}
            isActive={selected?.kind === 'session' && entry.model.descriptor.appSessionId === selected.sessionId}
            arriving={entrance.active.has(targetKey(entryTarget(entry)))}
            onArrivalAnimationEnd={event =>
              entrance.onAnimationEnd(targetKey(entryTarget(entry)), event)
            }
            beforeActive={index === activeIndex - 1}
            isTabbable={index === tabbableIndex}
            onSelect={sessionId => selectTarget({ kind: 'session', sessionId })}
            onClose={sessionId => closeTarget({ kind: 'session', sessionId })}
            onRestart={onRestart}
            onOpenActions={onOpenActions}
            onKeyDown={event => onTabKeyDown(event, index)}
          />
        ))}

        <button
          className="flex w-10 shrink-0 items-center justify-center text-xl leading-none text-text-ghost transition-colors hover:text-accent [-webkit-app-region:no-drag]"
          onClick={onNewTab}
          title="New session  ⌘T"
          aria-label="New session"
          type="button"
        >
          +
        </button>
      </div>
    </div>
  )

  return (
    <div className="workspace-tab-reveal" data-overlay={overlay || undefined}
      data-actions-open={actionsOpen || undefined} data-peek={peek || undefined}>
      {strip}
      {reserveWell && !macFullscreen ? <div className="workspace-tab-drag-well" aria-hidden="true" /> : null}
    </div>
  )
})

function entryTarget(entry: TabBarEntry): NavigationTarget {
  return entry.kind === 'session'
    ? { kind: 'session', sessionId: entry.model.descriptor.appSessionId }
    : { kind: 'page', page: entry.page }
}

/**
 * A tab's frame treatment, shared by both renderers. Every tab keeps the same
 * top margin, radius and (transparent) border, so a label does not move when its
 * tab becomes active. The active tab is filled with the content panel's ground,
 * edged on top and sides by the panel's own edge, and covers the panel's top border
 * beneath it with a 1px shadow so the two read as one surface. An inactive tab
 * ends in a short divider instead, dropped on the tab just before the active one
 * because the active tab's edge already marks that boundary.
 * Static literals: an interpolated arbitrary class never emits.
 */
function tabClass(active: boolean, beforeActive: boolean): string {
  const base =
    'group relative mt-1.5 flex min-w-[90px] max-w-[256px] flex-1 cursor-pointer select-none items-center gap-1.5 rounded-t-lg border border-b-0 pl-3 pr-1.5 [-webkit-app-region:no-drag]'
  if (active) {
    return `${base} border-frame-edge bg-[var(--conversation-bg)] shadow-[0_1px_0_var(--conversation-bg)]`
  }
  const divider = beforeActive
    ? ''
    : " after:absolute after:right-0 after:top-1/2 after:-mt-[7px] after:h-[14px] after:w-px after:bg-frame-seam after:content-['']"
  return `${base} border-transparent hover:bg-white/[0.025]${divider}`
}

function PageTabButton({
  ref,
  page,
  index,
  arriving,
  onArrivalAnimationEnd,
  active,
  beforeActive,
  tabbable,
  onSelect,
  onClose,
  onKeyDown,
}: {
  ref: (element: HTMLDivElement | null) => void
  page: PageTab
  index: number
  arriving: boolean
  onArrivalAnimationEnd: AnimationEventHandler<HTMLDivElement>
  active: boolean
  beforeActive: boolean
  tabbable: boolean
  onSelect: () => void
  onClose: () => void
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
}) {
  const label = PAGE_LABELS[page]
  return (
    <div
      ref={ref}
      role="tab"
      aria-selected={active}
      aria-label={`${label} page`}
      title={`${label}${index < 9 ? `  ⌘${index + 1}` : ''}`}
      onAnimationEnd={onArrivalAnimationEnd}
      tabIndex={tabbable ? 0 : -1}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      className={`${tabClass(active, beforeActive)}${arriving ? ' animate-tab-in' : ''}`}
      data-window-active-tab={active ? '' : undefined}
    >
      <span className={`min-w-0 flex-1 truncate text-xs ${active ? 'text-text-primary' : 'text-text-subtle'}`}>{label}</span>
      <button
        type="button"
        title={`Close ${label}`}
        aria-label={`Close ${label} page`}
        className="flex h-[18px] w-[18px] shrink-0 items-center justify-center overflow-hidden rounded text-sm leading-none text-text-subtle/60 opacity-0 transition-[opacity,background-color,color] hover:bg-white/10 hover:text-text-primary group-hover:opacity-100 focus-visible:opacity-100"
        onKeyDown={event => {
          if (!event.metaKey && !event.ctrlKey) event.stopPropagation()
        }}
        onClick={event => {
          event.stopPropagation()
          onClose()
        }}
      >
        ×
      </button>
    </div>
  )
}

function Tab({
  ref,
  tab,
  index,
  isActive,
  arriving,
  onArrivalAnimationEnd,
  isTabbable,
  beforeActive,
  onSelect,
  onClose,
  onRestart,
  onOpenActions,
  onKeyDown,
}: {
  ref: (element: HTMLDivElement | null) => void
  tab: TabModel
  index: number
  isActive: boolean
  arriving: boolean
  onArrivalAnimationEnd: AnimationEventHandler<HTMLDivElement>
  isTabbable: boolean
  beforeActive: boolean
  onSelect: (sessionId: SessionId) => void
  onClose: (sessionId: SessionId) => void
  onRestart: (sessionId: SessionId) => void
  onOpenActions?: (
    sessionId: SessionId,
    anchor: SessionActionsAnchor,
  ) => void
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
}) {
  const { descriptor, visual } = tab
  const id = descriptor.appSessionId
  const title = tabLabel(descriptor)
  const workMark = useContext(SessionWorkMarksContext).get(id) ?? null
  const tooltip = useHoverTooltip('tab', 100)
  // First-nine jump-key hint. App's chord handler accepts ⌘ OR Ctrl; the label
  // is ⌘ (mac-first desktop app) — no clean renderer-side platform signal to
  // vary it (S3), so the primary accelerator is shown.
  const shortcut = index < 9 ? `⌘${index + 1}` : ''
  const folder = descriptor.binding?.kind === 'managed' ? '' : basename(descriptor.cwd)
  // The peer name (PEER-SESSIONS), the same one the sidebar row tooltip leads with.
  const name = descriptor.name?.trim() || ''

  return (
    <>
    <div
      ref={ref}
      onAnimationEnd={onArrivalAnimationEnd}
      className={
        // The bar is a window drag region, so a tab has to opt out of it or the
        // OS swallows the pointer and a click never selects it.
        tabClass(isActive, beforeActive) +
        ' transition-colors' +
        (arriving ? ' animate-tab-in' : '')
      }
      data-window-active-tab={isActive ? '' : undefined}
      role="tab"
      aria-selected={isActive}
      // Roving tabindex: exactly one tab is in the tab order (the active one, or
      // the first tab when nothing is active — never a focus dead-end); arrows
      // move focus among the rest (handled in TabBar).
      tabIndex={isTabbable ? 0 : -1}
      aria-label={`Session ${title}, ${visual.label}${descriptor.forked ? ', forked session' : ''}${tab.unopened ? ', not opened yet' : ''}${workMark ? `, ${SESSION_WORK_MARK_LABEL[workMark]}` : ''}`}
      onMouseEnter={event => tooltip.show(event.currentTarget)}
      onMouseLeave={tooltip.hide}
      onFocus={event => {
        if (event.target === event.currentTarget) tooltip.show(event.currentTarget, true)
      }}
      onBlur={tooltip.hide}
      onClickCapture={tooltip.hide}
      onClick={() => onSelect(id)}
      onKeyDown={event => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) tooltip.hide()
        onKeyDown(event)
      }}
    >
      {/* The same work mark as the session's sidebar row (`sessionWorkState.ts`
       * picks it), in a lane every tab reserves so a mark appearing never shifts
       * the title. Decorative: its words ride in the tab's `aria-label`. */}
      <span
        aria-hidden="true"
        className="pointer-events-none flex h-[17px] w-2 shrink-0 items-center justify-center"
      >
        {workMark ? <WorkMarkGlyph mark={workMark} /> : null}
      </span>

      {descriptor.forked ? (
        <span className="flex shrink-0 text-text-subtle" aria-hidden="true">
          <ActionBranchIcon size={14} />
        </span>
      ) : null}

      {/* The tab's IDENTITY, so it is the brightest thing on the tab. An
          inactive title used to sit at `text-text-faint` (the token reserved
          for resting/ghost text) while the status chip beside it ran
          saturated and uppercase — the qualifier out-shouting the name. */}
      <span
        className={
          'min-w-0 flex-1 truncate text-xs transition-colors ' +
          // The title rather than the mark lane: a peer's new session is usually
          // working, and the spinner holds that lane until the turn ends.
          (isActive ? 'text-text-primary' : tab.unopened ? 'text-accent' : 'text-text-subtle')
        }
      >
        {title}
      </span>

      {visual.restartable ? (
        <button
          className="flex h-[18px] shrink-0 items-center rounded px-1.5 text-[10px] font-medium uppercase tracking-wide text-tone-warn transition-colors hover:bg-tone-warn/15"
          onClick={event => {
            event.stopPropagation()
            onRestart(id)
          }}
          title="Restart this session"
          aria-label={`Restart session ${title}`}
          type="button"
        >
          restart
        </button>
      ) : null}

      {isActive && onOpenActions ? (
        <button
          className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-text-subtle/70 transition-colors hover:bg-white/10 hover:text-text-primary"
          onClick={event => {
            event.stopPropagation()
            const rect = event.currentTarget.getBoundingClientRect()
            // P4-39 — hand the menu the TRIGGER's rect, right-aligned to the
            // button; the menu owns the gap, the viewport clamp and the
            // bottom-flip (`placeSessionActionsMenu`).
            onOpenActions(id, {
              top: rect.top,
              bottom: rect.bottom,
              left: rect.right - SESSION_ACTIONS_MENU_WIDTH,
            })
          }}
          title="Session actions"
          aria-label={`Session actions for ${title}`}
          type="button"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="12" cy="5" r="1.6" />
            <circle cx="12" cy="12" r="1.6" />
            <circle cx="12" cy="19" r="1.6" />
          </svg>
        </button>
      ) : null}

      {/* Reserve the close button's width so hover never reflows the title. */}
      <button
        className="flex h-[18px] w-[18px] shrink-0 items-center justify-center overflow-hidden rounded text-sm leading-none text-text-subtle/60 opacity-0 transition-[opacity,background-color,color] hover:bg-white/10 hover:text-text-primary group-hover:opacity-100 focus-visible:opacity-100"
        onClick={event => {
          event.stopPropagation()
          onClose(id)
        }}
        title="Close session"
        aria-label={`Close session ${title}`}
        type="button"
      >
        ×
      </button>
    </div>
    <HoverTooltip anchor={tooltip.anchor} placement="tab">
      <div className="line-clamp-4 break-words">{title}</div>
      {name || folder || shortcut || descriptor.forked ? (
        <div className="mt-1.5 flex items-center justify-between gap-4 text-[11px] text-text-subtle">
          {/* Each fact is its own chip so name, folder and fork state read as
           * separate fields: the name in the accent (it is who the session IS),
           * the folder as plain text, the fork state as a neutral tag. */}
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            {name ? <span className="rounded bg-accent/20 px-1.5 font-medium leading-[17px] text-accent">{name}</span> : null}
            {folder ? <span>{folder}</span> : null}
            {descriptor.forked ? <span className="rounded bg-shell-active px-1.5 leading-[17px] text-text-primary">Forked session</span> : null}
          </span>
          {shortcut ? <span className="shrink-0 rounded border border-accent/30 bg-accent/10 px-[5px] font-mono text-[10px] leading-[15px] text-accent">{shortcut}</span> : null}
        </div>
      ) : null}
    </HoverTooltip>
    </>
  )
}

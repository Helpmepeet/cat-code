import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ComposerPopoverPanel } from './ComposerPopoverPanel.js'
import type { ComposerFaceProps } from './ComposerActionsBar.js'
import { handleMenuRovingKeyDown, usePopover } from './composerPopover.js'
import {
  type PermissionContextSnapshot,
  type PermissionSetModeMode,
} from '../../shared/protocol.js'
import {
  permissionModeMeta,
  permissionModeShortLabel,
  permissionModeTitle,
  PERMISSION_MODE_META,
} from './permissionLabels.js'
import './permissionModePicker.css'

const FACE = 'inline-flex max-w-[170px] shrink-0 items-center overflow-hidden text-ellipsis whitespace-nowrap rounded-md px-[5px] py-[3px] text-[12.5px] font-medium'

const MODE_DISPLAY_ORDER = [
  'plan',
  'default',
  'acceptEdits',
  'auto',
  'dontAsk',
  'bypassPermissions',
] as const satisfies readonly PermissionSetModeMode[]

const PRIMARY_MODES = ['auto', 'bypassPermissions'] as const
const MORE_MODES = ['plan', 'default', 'acceptEdits', 'dontAsk'] as const
const PICKER_COPY = {
  auto: ['Auto', 'Let Cat Code review requests'],
  bypassPermissions: ['Bypass permissions', 'Run actions without approval'],
  plan: ['Plan', 'Explore without changing files'],
  default: ['Ask first', 'Ask before using tools'],
  acceptEdits: ['Accept edits', 'Edit files, ask to run commands'],
  dontAsk: ["Don't ask", 'Block unapproved actions'],
} satisfies Record<PermissionSetModeMode, readonly [string, string]>

function pickerShortLabel(mode: string) {
  return mode === 'default' ? PICKER_COPY.default[0] : permissionModeShortLabel(mode)
}

export function PermissionModeChip({
  newChat = false,
  context,
  onSetMode,
  readOnlyMode = null,
  faceProps,
  onFocusComposer,
}: {
  newChat?: boolean
  context: PermissionContextSnapshot | null
  onSetMode: (mode: PermissionSetModeMode) => void
  readOnlyMode?: string | null
  faceProps?: ComposerFaceProps
  onFocusComposer?: () => void
}) {
  const { open, setOpen, close, ref, triggerRef, panelRef } = usePopover(onFocusComposer)
  const menuId = useId()
  const mode = context?.mode ?? readOnlyMode
  if (mode === null) return null
  const current = permissionModeMeta(mode)
  const label = newChat ? pickerShortLabel(mode) : permissionModeShortLabel(mode)
  const face = FACE + (newChat ? ' new-chat-mode' : '')

  // A cached mode can be displayed, but can't be changed without a live engine.
  if (!context) {
    return (
      <span className={`${face} ${current?.toneText ?? 'text-text-muted'}`}
        title={`Permission mode: ${permissionModeTitle(mode)}`} data-mode={mode}>
        {newChat ? <ModeIcon mode={mode} size={17} /> : null}
        {label}
      </span>
    )
  }

  const openMenu = () => {
    triggerRef.current?.focus()
    setOpen(true)
  }
  return (
    <div ref={ref} className={newChat ? 'relative shrink-0 composer-mode-trigger' : 'relative shrink-0'}>
      <button
        ref={triggerRef}
        {...faceProps}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Permission mode: ${label}`}
        onClick={open ? close : openMenu}
        onKeyDown={event => {
          if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault()
            event.stopPropagation()
            openMenu()
          }
        }}
        className={`${face} transition-colors hover:text-text-primary ${current?.toneText ?? 'text-text-subtle'}`}
        data-mode={newChat ? mode : undefined}
      >
        {newChat ? <ModeIcon mode={mode} size={17} /> : null}
        {label}
        {newChat ? <PickerIcon kind="chevron" className="new-chat-rail-chevron" /> : null}
      </button>

      {open ? (
        <ComposerPopoverPanel panelRef={panelRef} triggerRef={triggerRef} alignOffset={-16}>
          <PermissionModePicker
            id={menuId}
            context={context}
            onSelect={selected => { onSetMode(selected); close() }}
            onTab={event => {
              // Shift+Tab already returns to the composer through usePopover.
              if (!event.shiftKey || !onFocusComposer) close()
            }}
          />
        </ComposerPopoverPanel>
      ) : null}
    </div>
  )
}

function PermissionModePicker({ id, context, onSelect, onTab }: {
  id: string
  context: PermissionContextSnapshot
  onSelect: (mode: PermissionSetModeMode) => void
  onTab: (event: KeyboardEvent) => void
}) {
  const [more, setMore] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const changingPage = useRef(false)
  const showPage = (secondary: boolean) => {
    changingPage.current = true
    setMore(secondary)
  }
  useLayoutEffect(() => {
    if (!changingPage.current) return
    changingPage.current = false
    const menu = menuRef.current
    const target = more
      ? menu?.querySelector<HTMLButtonElement>('[aria-checked="true"]') ??
        menu?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')
      : moreRef.current
    target?.focus()
  }, [more])

  // Keep the current mode visible on the first page, even if it lives in More modes.
  const modes = more ? MORE_MODES : [...PRIMARY_MODES, ...MORE_MODES.filter(mode => mode === context.mode)]
  return (
    <div
      ref={menuRef}
      id={id}
      role="menu"
      aria-label={more ? 'More modes' : 'Permission mode'}
      className="permission-mode-picker animate-pop-up"
      data-page={more ? 'more' : 'main'}
      onKeyDown={event => {
        if (event.defaultPrevented) return
        if (more && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
          event.preventDefault()
          showPage(false)
        } else if (event.key === 'ArrowRight' && event.target === moreRef.current) {
          event.preventDefault()
          showPage(true)
        } else if (event.key === 'Tab') {
          onTab(event)
        } else {
          handleMenuRovingKeyDown(event)
        }
      }}
    >
      {modes.map(mode => {
        const [title, description] = PICKER_COPY[mode]
        const active = context.mode === mode
        const unavailable = mode === 'auto' && !context.permissionClassifierEnabled
          ? AUTO_UNAVAILABLE
          : mode === 'bypassPermissions' && !context.isBypassPermissionsModeAvailable
            ? 'Bypass permissions is unavailable for this session.'
            : undefined
        return (
          <button key={mode} type="button" role="menuitemradio" aria-checked={active}
            data-mode={mode} className="permission-mode-option" disabled={Boolean(unavailable)}
            title={unavailable} onClick={() => onSelect(mode)}>
            <ModeIcon mode={mode} size={20} />
            <span><strong>{title}</strong><small>{description}</small></span>
            {active ? <PickerIcon kind="check" className="permission-mode-check" /> : null}
          </button>
        )
      })}
      <div className="permission-mode-seam" role="separator" />
      {more ? (
        <button type="button" role="menuitem" className="permission-mode-nav" onClick={() => showPage(false)}>
          <PickerIcon kind="back" /> Back
        </button>
      ) : (
        <button ref={moreRef} type="button" role="menuitem" className="permission-mode-nav" onClick={() => showPage(true)}>
          <PickerIcon kind="more" /> More modes <PickerIcon kind="next" className="permission-mode-next" />
        </button>
      )}
    </div>
  )
}

const MODE_ICON_PATHS: Record<PermissionSetModeMode, string> = {
  auto: 'M12 2.2c2.4 1.8 5.3 3 8 3.6v5.6c0 5-3.4 8.4-8 10.4-4.6-2-8-5.4-8-10.4V5.8c2.7-.6 5.6-1.8 8-3.6ZM8.4 11.8l2.45 2.45L16 9',
  bypassPermissions: 'M7.5 10V7.4a4.9 4.9 0 0 1 9.8 0M6.5 10h11a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Zm5.5 4.2v2.6',
  plan: 'M8.5 5h-2A2.5 2.5 0 0 0 4 7.5v11A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-11A2.5 2.5 0 0 0 17.5 5h-2M10 2.5h4q1.5 0 1.5 1.5v1q0 1.5-1.5 1.5h-4Q8.5 6.5 8.5 5V4q0-1.5 1.5-1.5ZM8.5 11.5h7m-7 4.3H13',
  default: 'M21 12a8.6 8.6 0 0 1-9 8.5 10 10 0 0 1-4.2-.9L3 21l1.4-4.5A8.7 8.7 0 0 1 3 12a9 8.7 0 1 1 18 0ZM9.55 9a2.5 2.5 0 1 1 3.8 2.3c-.9.55-1.35.9-1.35 1.9m0 2.8v.1',
  acceptEdits: 'm15 5 4 4M4 19.8l.95-4.85L16.45 3.5a2.3 2.3 0 0 1 3.3 0l.75.75a2.3 2.3 0 0 1 0 3.3L9 19l-5 .8ZM13 20h8',
  dontAsk: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM5.7 5.7l12.6 12.6',
}

function ModeIcon({ mode, size }: { mode: string; size: number }) {
  const path = Object.hasOwn(MODE_ICON_PATHS, mode)
    ? MODE_ICON_PATHS[mode as PermissionSetModeMode]
    : 'M12 2 4 5v6q0 6 8 11 8-5 8-11V5z'
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d={path} />
    </svg>
  )
}

const PICKER_ICON = {
  chevron: [14, 'm6 9 6 6 6-6'],
  next: [16, 'm9 6 6 6-6 6'],
  back: [20, 'm13 6-6 6 6 6M7 12h12'],
  check: [18, 'm5 12.5 4.5 4.4L19.5 7'],
  more: [20, ''],
} as const

function PickerIcon({ kind, className }: { kind: keyof typeof PICKER_ICON; className?: string }) {
  const [size, path] = PICKER_ICON[kind]
  return (
    <svg aria-hidden="true" className={className} width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      {kind === 'more' ? [5, 12, 19].map(x => <circle key={x} cx={x} cy={12} r={1.8} fill="currentColor" stroke="none" />) : <path d={path} />}
    </svg>
  )
}

const AUTO_UNAVAILABLE = 'Auto mode is unavailable for this model or has been disabled in settings.'

/** Mode list inside the merged run panel. */
export function PermissionModeOptions({
  context,
  onSelect,
}: {
  context: PermissionContextSnapshot
  onSelect: (mode: PermissionSetModeMode) => void
}) {
  return (
    <>
      {MODE_DISPLAY_ORDER.map(mode => {
        const meta = PERMISSION_MODE_META[mode]
        const active = context.mode === mode
        const unavailable =
          mode === 'auto' && !context.permissionClassifierEnabled
        return (
          <button
            key={mode}
            type="button"
            role="menuitemradio"
            aria-checked={active}
            disabled={unavailable}
            title={
              mode === 'auto' && unavailable
                ? AUTO_UNAVAILABLE
                : undefined
            }
            onClick={() => onSelect(mode)}
            className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors ${
              unavailable
                ? 'cursor-not-allowed opacity-40'
                : 'hover:bg-white/[0.02]'
            } ${active ? 'bg-white/[0.04]' : ''}`}
          >
            {/* The ring rides currentColor; the filled dot marks the active mode. */}
            <span
              className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border-[1.5px] border-current ${
                active ? meta.toneText : 'text-text-ghost'
              }`}
              aria-hidden
            >
              {active ? (
                <span className={`h-1.5 w-1.5 rounded-full ${meta.toneDot}`} />
              ) : null}
            </span>
            <span className="min-w-0">
              <span
                className={`block text-[12.5px] ${
                  active
                    ? 'font-semibold text-text-primary'
                    : 'font-medium text-[light-dark(#27272a,#e4e4e7)]'
                }`}
              >
                {meta.title}
              </span>
              <span className="block text-[10.5px] text-text-subtle">
                {meta.desc}
              </span>
            </span>
          </button>
        )
      })}
    </>
  )
}

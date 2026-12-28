import { useRef } from 'react'
import { createPortal } from 'react-dom'
import { useModalFocus } from './overlayFocus.js'
import { ActionCloseIcon } from './SessionActionIcons.js'

export function ImagePreview({
  src,
  label,
  onClose,
}: {
  src: string
  label: string
  onClose: () => void
}) {
  const dialogRef = useRef<HTMLDivElement>(null)
  useModalFocus({
    open: true,
    containerRef: dialogRef,
    onEscape: onClose,
  })

  return createPortal(
    <div
      role="presentation"
      data-image-preview-backdrop
      onClick={onClose}
      className="fixed inset-0 z-[200] flex items-center justify-center bg-scrim p-8 backdrop-blur-sm"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        onClick={event => event.stopPropagation()}
        className="relative flex max-h-full max-w-full items-center justify-center rounded-xl border border-white/10 bg-surface-panel p-2 shadow-[var(--elev-modal)]"
      >
        <button
          type="button"
          aria-label="Close image preview"
          onClick={onClose}
          className="absolute right-3 top-3 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-white/15 bg-black/70 text-white shadow-md transition-colors hover:bg-black/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <ActionCloseIcon />
        </button>
        <img
          src={src}
          alt={label}
          className="max-h-[calc(100vh-80px)] max-w-[calc(100vw-80px)] rounded-lg object-contain"
        />
      </div>
    </div>,
    document.body,
  )
}

import { useRef } from 'react'
import type { QueuedPromptItem } from '../../shared/protocol.js'

export function RecoveredInputReview({ inputs, total, onReview, onRemove }: {
  inputs: readonly QueuedPromptItem[]
  total: number
  onReview?: ((id: string) => void) | null
  onRemove?: ((id: string) => void) | null
}) {
  const firstActions = useRef<HTMLDivElement>(null)
  const unavailableNote = useRef<HTMLParagraphElement>(null)
  const count = Math.max(total, inputs.length)
  if (count === 0) return null
  const remainder = count - inputs.length
  return (
    <details
      aria-label="Saved messages"
      className="mx-auto w-full max-w-[var(--transcript-width)] px-8 session-transcript-column py-2"
      onToggle={event => {
        // Opening at the end of a scrolled chat can put the actions below the viewport.
        if (event.currentTarget.open) {
          (firstActions.current ?? unavailableNote.current)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }
      }}
    >
      <summary className="w-fit cursor-pointer rounded px-1.5 py-1 text-xs text-text-muted hover:text-text-primary">
        {count === 1 ? '1 saved message' : `${count} saved messages`}
      </summary>
      <div className="flex flex-col gap-2 px-1.5 pt-2">
        <p className="text-xs text-text-subtle">
          We couldn't confirm {count === 1 ? 'this message was' : 'these messages were'} sent. Nothing here will be sent automatically.
        </p>
        {inputs.length > 0 ? (
          <ul className="flex flex-col gap-2">
            {inputs.map((input, index) => (
              <li key={input.id} className="flex flex-wrap items-start gap-x-3 gap-y-1 rounded-md border border-shell-seam px-3 py-2">
                <p id={`recovered-input-${input.id}`} className="min-w-0 flex-[1_1_12rem] whitespace-pre-wrap break-words text-sm text-text-primary">{input.text || 'Image attachment'}</p>
                <div ref={index === 0 ? firstActions : undefined} className="flex flex-wrap gap-1">
                  <button type="button" aria-describedby={`recovered-input-${input.id}`} disabled={!onReview}
                    className="rounded px-2 py-1 text-xs text-text-muted hover:text-text-primary disabled:opacity-50"
                    onClick={() => onReview?.(input.id)}>Copy to draft</button>
                  <button type="button" aria-describedby={`recovered-input-${input.id}`} disabled={!onRemove}
                    className="rounded px-2 py-1 text-xs text-text-subtle hover:text-text-primary disabled:opacity-50"
                    onClick={() => onRemove?.(input.id)}>Discard saved copy</button>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        {remainder > 0 ? (
          <p ref={inputs.length === 0 ? unavailableNote : undefined} className="text-xs text-text-subtle">
            {inputs.length > 0
              ? 'Not all saved messages are shown. Discarding a listed copy makes room for more.'
              : 'No saved messages could be shown. Reopen this chat to try again.'}
          </p>
        ) : null}
      </div>
    </details>
  )
}

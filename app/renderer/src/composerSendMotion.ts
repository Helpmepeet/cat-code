/** Composer lift and the in-chat slide on a live bottom-pinned transcript. */

import { observePaneScroll } from './markdownScrollCoordinator.js'

/** Mirrors `--motion-fast` (theme.css): how long the placeholder stays hidden
 * after the field clears before it fades in with the existing `animate-arrive`. */
export const COMPOSER_LIFT_HOLD_MS = 120

/** Whether the OS/app motion preference is reduced. Web Animations API motion
 * bypasses CSS entirely, so this must be checked wherever this module drives
 * one directly, not left to the `prefers-reduced-motion` stylesheet alone. */
export function prefersReducedMotion(): boolean {
  try {
    return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  } catch {
    return false
  }
}

export type ComposerGhostSnapshot = {
  /** The field's live markup at capture time (collapsed-paste pills included),
   * cloned as a static copy — never re-rendered by React. */
  html: string
  /** Position relative to `.field-wrap` (`position: relative`), taken BEFORE
   * the field clears: an emptied field is ~10px shorter and the input row is
   * bottom-aligned, so the wrap itself moves down after the clear. Capturing
   * post-clear would place the ghost at the wrong height. */
  topPx: number
  widthPx: number
}

/**
 * Captures the composer field's current text at its exact pre-clear position,
 * for the composer lift. Null when there is
 * nothing to show (an image-only send, or the field failed to resolve).
 */
export function captureComposerGhost(
  field: HTMLElement | null,
  fieldWrap: HTMLElement | null,
): ComposerGhostSnapshot | null {
  if (!field || !fieldWrap) return null
  if ((field.textContent ?? '').trim().length === 0) return null
  const fieldRect = field.getBoundingClientRect()
  const wrapRect = fieldWrap.getBoundingClientRect()
  return {
    html: field.innerHTML,
    topPx: fieldRect.top - wrapRect.top,
    widthPx: fieldRect.width,
  }
}

/**
 * Runs `onSettled` once, after the pane's next scroll-correction frame (the
 * shared `markdownScrollCoordinator` pump that also owns stick-to-bottom).
 * The in-chat slide (behavior 2) needs the scroller's position AFTER that
 * correction has applied for this commit, not the raw post-mutation position:
 * measuring earlier would apply the transform against an unsettled scrollTop
 * and the pane's own pin would then visibly fight it. Returns a cancel
 * function; safe to call after `onSettled` already ran.
 */
export function afterNextScrollCorrection(
  scroller: HTMLElement,
  onSettled: () => void,
): () => void {
  const unsubscribe = observePaneScroll(scroller, () => {
    unsubscribe()
    onSettled()
  })
  return unsubscribe
}

/**
 * Starts the in-chat column slide (behavior 2): the column is already at its
 * final (0) position, so it jumps to `+deltaPx` with no transition, then
 * transitions back to 0 over `--motion-panel`. `deltaPx` is
 * `scrollTopAfter - scrollTopBefore` — how far the scroller's own bottom-lock
 * pin just moved, which is exactly how far a reader's eye would otherwise see
 * the transcript jump.
 */
const activeSlides = new WeakMap<HTMLElement, {
  timeout: ReturnType<typeof setTimeout>
  finish: (event: Event) => void
}>()

export function playTranscriptColumnSlide(column: HTMLElement, deltaPx: number): void {
  finishTranscriptColumnSlide(column)
  column.classList.add('is-slide-primed')
  column.style.setProperty('--transcript-col-offset', `${deltaPx}px`)
  // Force layout so the jump above is committed before the transition below
  // starts, or the browser coalesces both writes and there is nothing to slide.
  void column.getBoundingClientRect()
  column.classList.remove('is-slide-primed')
  column.classList.add('is-sliding')
  column.style.setProperty('--transcript-col-offset', '0px')
  const finish = (event: Event): void => {
    if (event.target !== column) return
    finishTranscriptColumnSlide(column)
  }
  column.addEventListener('transitionend', finish)
  // Reduced motion (a live preference change mid-slide) leaves no
  // `transitionend` to fire; the fallback timeout below still lands it at 0.
  const timeout = setTimeout(() => finishTranscriptColumnSlide(column), 260)
  activeSlides.set(column, { timeout, finish })
}

/** Clears a slide's transition class and offset once it settles. */
export function finishTranscriptColumnSlide(column: HTMLElement): void {
  const active = activeSlides.get(column)
  if (active) {
    clearTimeout(active.timeout)
    column.removeEventListener('transitionend', active.finish)
    activeSlides.delete(column)
  }
  column.classList.remove('is-slide-primed')
  column.classList.remove('is-sliding')
  column.style.removeProperty('--transcript-col-offset')
}

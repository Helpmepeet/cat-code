import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PendingQuestion, QuestionReplyBatch, QuestionDismiss } from '../../shared/nonblockingQuestions.js'
import { MAX_NONBLOCKING_QUESTION_TEXT_CHARS } from '../../shared/nonblockingQuestions.js'
import { OptionPreviews } from './AskQuestionFlow.js'
import { buildAskAnswerPayload, hasAskAnswer, type DraftAnswer } from './askQuestionFlowModel.js'
import { useModalOverlayOpen } from './overlayFocus.js'
import { restoreQuestionDraft, retainQuestionDraft, type DockDraft } from './pendingQuestionDrafts.js'
import './pendingQuestionDock.css'

const keyOf = (q: { toolUseId: string; questionIndex: number }) => JSON.stringify([q.toolUseId, q.questionIndex])
const empty = (): DraftAnswer => ({ optionIndices: [], other: '' })
export function PendingQuestionDock({ sessionId, draftScopeId, questions: published, isActivePane, suspended = false, onReply, onDismiss, onClosed }: {
  sessionId: string
  draftScopeId?: string
  questions: PendingQuestion[]
  isActivePane: boolean
  /** Permissions stay blocking below this card, without touching its drafts. */
  suspended?: boolean
  onReply: (batch: QuestionReplyBatch) => Promise<void>
  onDismiss: (request: QuestionDismiss) => Promise<void>
  onClosed?: () => void
}) {
  const scope = draftScopeId ? `${sessionId}:${draftScopeId}` : sessionId
  const [state, setState] = useState<DockDraft>(() => restoreQuestionDraft(scope))
  const stateRef = useRef(state)
  stateRef.current = state
  // Sent questions leave at once and return only if the engine refuses the batch.
  const [sent, setSent] = useState<ReadonlySet<string>>(() => new Set())
  const questions = useMemo(() => published.filter(q => !sent.has(keyOf(q))), [published, sent])
  const questionsRef = useRef(questions)
  questionsRef.current = questions
  const card = useRef<HTMLElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const pendingRow = useRef<HTMLDivElement>(null)
  const seenRows = useRef(new Set<string>())
  const previousCount = useRef(0)
  const outgoing = useRef<HTMLElement | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lockUntil = useRef(0)
  const reactivationUntil = useRef(0)
  const openedHere = useRef(false)
  const dismissing = useRef(false)
  const composing = useRef(false)
  const windowActive = useRef(true)
  const wheel = useRef({ sum: 0, until: 0 })
  const [cursor, setCursor] = useState(-1)
  const [slide, setSlide] = useState<'next' | 'prev' | null>(null)
  const modalOpen = useModalOverlayOpen()
  const enabled = isActivePane && !suspended && !modalOpen
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const current = questions.find(q => keyOf(q) === state.current) ?? questions[0]
  const currentKey = current ? keyOf(current) : ''
  const draft = state.answers[currentKey] ?? empty()
  const at = questions.findIndex(q => keyOf(q) === currentKey)
  const editable = enabled && !dismissing.current
  const many = questions.length > 1
  const answeredCount = questions.filter(q => hasAskAnswer(state.answers[keyOf(q)])).length

  function commit(next: DockDraft) {
    stateRef.current = next
    retainQuestionDraft(scope, next)
    setState(next)
  }
  function cancelAdvance() { if (timer.current !== null) clearTimeout(timer.current); timer.current = null }
  function update(answer: DraftAnswer) {
    if (!editable || performance.now() < lockUntil.current) return
    commit({ ...stateRef.current, answers: { ...stateRef.current.answers, [currentKey]: answer } })
  }
  /** Folds the card. Picks stay in the draft until Send. */
  function close() {
    if (!windowActive.current || !enabledRef.current || !stateRef.current.open) return
    cancelAdvance()
    commit({ ...stateRef.current, open: false })
    openedHere.current = false
    composing.current = false
    onClosed?.()
  }
  function send() {
    if (!windowActive.current || !enabledRef.current || dismissing.current) return
    cancelAdvance()
    const latest = stateRef.current
    const answered = questionsRef.current.filter(q => hasAskAnswer(latest.answers[keyOf(q)]))
    if (!answered.length) return
    const batch = { requestId: crypto.randomUUID(), replies: answered.map(q => ({
      toolUseId: q.toolUseId, questionIndex: q.questionIndex, answer: buildAskAnswerPayload([latest.answers[keyOf(q)]!])[0]!,
    })) }
    const keys = answered.map(keyOf)
    setSent(old => new Set([...old, ...keys]))
    commit({ ...latest, open: false, current: null })
    openedHere.current = false
    composing.current = false
    void Promise.resolve().then(() => onReply(batch)).catch(error => {
      console.error('Question reply failed', { requestId: batch.requestId, questions: batch.replies.map(({ toolUseId, questionIndex }) => ({ toolUseId, questionIndex })), error })
      setSent(old => new Set([...old].filter(key => !keys.includes(key))))
    })
    onClosed?.()
  }
  function open() {
    if (!enabled || questions.length === 0) return
    openedHere.current = true
    commit({ ...stateRef.current, open: true, current: currentKey })
    setCursor(-1)
    composing.current = false
  }
  /** `auto` seeks the next unanswered question and stays put when none is left. */
  function go(delta: number, auto = false) {
    cancelAdvance()
    const all = questionsRef.current
    if (!all.length) return
    const position = Math.max(0, all.findIndex(q => keyOf(q) === stateRef.current.current))
    let next = (position + delta + all.length) % all.length
    if (auto) {
      const unanswered = Array.from({ length: all.length }, (_, offset) => (position + 1 + offset) % all.length).find(index => !hasAskAnswer(stateRef.current.answers[keyOf(all[index]!)]))
      if (unanswered === undefined) return
      next = unanswered
      lockUntil.current = performance.now() + 350
    }
    if (!auto && all.length < 2) return
    const q = all[next]!
    const oldBody = card.current?.querySelector<HTMLElement>('.nq-body:not(.nq-out)')
    outgoing.current?.remove()
    if (oldBody) {
      const clone = oldBody.cloneNode(true) as HTMLElement
      clone.inert = true
      clone.setAttribute('aria-hidden', 'true')
      clone.classList.remove('nq-in-next', 'nq-in-prev')
      clone.classList.add('nq-out', delta > 0 ? 'nq-out-next' : 'nq-out-prev')
      clone.scrollTop = oldBody.scrollTop
      outgoing.current = clone
    }
    commit({ ...stateRef.current, current: keyOf(q) })
    setCursor(-1)
    composing.current = false
    setSlide(delta > 0 ? 'next' : 'prev')
    openedHere.current = true
  }
  function settle(confirm: boolean) {
    if (!editable || performance.now() < lockUntil.current) return
    cancelAdvance()
    if (!hasAskAnswer(stateRef.current.answers[currentKey])) return
    timer.current = setTimeout(() => {
      timer.current = null
      if (!stateRef.current.open || !enabledRef.current) return
      const all = questionsRef.current
      const complete = all.every(q => hasAskAnswer(stateRef.current.answers[keyOf(q)]))
      // A lone question sends on its pick. Several wait for Send or Enter, so
      // the last pick stays editable.
      if (complete && (confirm || all.length === 1)) send()
      else go(1, true)
    }, 140)
  }
  function choose(index: number) {
    if (!current || !editable || performance.now() < lockUntil.current) return
    const old = stateRef.current.answers[currentKey] ?? empty()
    const picked = old.optionIndices.includes(index)
    if (current.multiSelect) {
      update({ ...old, optionIndices: picked ? old.optionIndices.filter(i => i !== index) : [...old.optionIndices, index] })
      cancelAdvance()
    } else {
      const cleared = picked && many
      update({ ...old, optionIndices: cleared ? [] : [index], other: '' })
      if (cleared) cancelAdvance()
      else settle(false)
    }
    setCursor(index)
  }
  function typeAnswer(other: string) {
    cancelAdvance()
    update({ ...draft, other, ...(!current?.multiSelect && other.trim() ? { optionIndices: [] } : {}) })
  }
  function dismiss() {
    if (!editable || !current || performance.now() < lockUntil.current) return
    cancelAdvance()
    const target = current
    const key = keyOf(target)
    const { [key]: answer, ...answers } = stateRef.current.answers
    dismissing.current = true
    commit({ ...stateRef.current, answers })
    const order = questionsRef.current
    const position = order.findIndex(q => keyOf(q) === key)
    void Promise.resolve().then(() => onDismiss({ requestId: crypto.randomUUID(), toolUseId: target.toolUseId, questionIndex: target.questionIndex })).then(() => {
      dismissing.current = false
      const remaining = new Set(questionsRef.current.map(keyOf))
      remaining.delete(key)
      const later = [...order.slice(position + 1), ...order.slice(0, position), ...questionsRef.current].filter(q => remaining.has(keyOf(q)))
      const next = later.find(q => !hasAskAnswer(stateRef.current.answers[keyOf(q)])) ?? later[0]
      if (!next) { close(); return }
      commit({ ...stateRef.current, current: keyOf(next) })
      setCursor(-1)
      lockUntil.current = performance.now() + 350
    }, error => {
      dismissing.current = false
      commit(answer ? { ...stateRef.current, answers: { ...stateRef.current.answers, [key]: answer } } : { ...stateRef.current })
      console.error('Question dismissal failed', { toolUseId: target.toolUseId, questionIndex: target.questionIndex, error })
    })
  }

  useEffect(() => () => cancelAdvance(), [])
  useEffect(() => {
    // A rewind can publish a sent question again; only live keys stay hidden.
    const live = new Set(published.map(keyOf))
    setSent(old => [...old].every(key => live.has(key)) ? old : new Set([...old].filter(key => live.has(key))))
  }, [published])
  useEffect(() => {
    if (!enabled) { cancelAdvance(); openedHere.current = false }
    else if (stateRef.current.open && !openedHere.current) {
      lockUntil.current = performance.now() + 350
      reactivationUntil.current = lockUntil.current
      setCursor(-1)
    }
  }, [enabled])
  useEffect(() => {
    if (!questions.length && stateRef.current.open) {
      cancelAdvance()
      commit({ ...stateRef.current, open: false, current: null })
      openedHere.current = false
    }
  }, [questions.length])
  useEffect(() => {
    if (state.open && questions.length && state.current && !questions.some(q => keyOf(q) === state.current)) {
      cancelAdvance()
      commit({ ...stateRef.current, current: keyOf(questions[0]!) })
      setCursor(-1)
      lockUntil.current = performance.now() + 350
    }
  }, [currentKey])
  useLayoutEffect(() => {
    const clone = outgoing.current
    if (!clone || !state.open || !stage.current) { clone?.remove(); return }
    stage.current.appendChild(clone)
    const remove = () => { clone.remove(); if (outgoing.current === clone) outgoing.current = null }
    clone.addEventListener('animationend', remove, { once: true })
    const timeout = setTimeout(remove, 230)
    return () => { clearTimeout(timeout); remove() }
  }, [currentKey, state.open])
  useLayoutEffect(() => {
    const row = pendingRow.current
    if (row && questions[0]) {
      const key = keyOf(questions[0])
      if (!seenRows.current.has(key)) { row.classList.add('animate-toast-in'); seenRows.current.add(key) }
      if (questions.length > previousCount.current) row.querySelector('.nq-count')?.classList.add('nq-count-tick')
    }
    previousCount.current = questions.length
  }, [questions.length, state.open, currentKey])
  useEffect(() => {
    if (!state.open || !enabled || !openedHere.current) return
    if (current?.options.length === 0) input.current?.focus({ preventScroll: true })
    else card.current?.focus({ preventScroll: true })
  }, [state.open, currentKey, enabled])
  useEffect(() => {
    if (!enabled || !state.open) return
    const outside = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element) || card.current?.contains(target)) return
      // Navigation is not a card-close gesture. Preserve the owner's draft.
      if (target.closest('[data-pending-question-owner]')?.getAttribute('data-pending-question-owner') !== sessionId || target.closest('[role="tab"], [data-session-tab], [data-pane-switch]')) return
      close()
    }
    const focus = (event: FocusEvent) => {
      const target = event.target
      if (windowActive.current && performance.now() >= reactivationUntil.current && target instanceof Element && target.closest('[data-pending-question-owner]')?.getAttribute('data-pending-question-owner') === sessionId && target.closest('textarea, [contenteditable="true"]') && !card.current?.contains(target)) close()
    }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('focusin', focus)
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('focusin', focus) }
  }, [enabled, state.open, currentKey, sessionId])
  useEffect(() => {
    const blur = () => { windowActive.current = false; cancelAdvance(); openedHere.current = false; composing.current = false }
    const focus = () => {
      windowActive.current = true
      if (stateRef.current.open && !openedHere.current) {
        lockUntil.current = performance.now() + 350
        reactivationUntil.current = lockUntil.current
        setCursor(-1)
      }
    }
    window.addEventListener('blur', blur)
    window.addEventListener('focus', focus)
    return () => { window.removeEventListener('blur', blur); window.removeEventListener('focus', focus) }
  }, [])
  useEffect(() => {
    const element = card.current
    if (!state.open || !element) return
    const swipe = (event: WheelEvent) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return
      event.preventDefault()
      const now = performance.now()
      if (!windowActive.current || !enabledRef.current || dismissing.current || now < lockUntil.current) return
      if (now < wheel.current.until) { wheel.current.until = Math.max(wheel.current.until, now + 150); return }
      wheel.current.sum += event.deltaX
      if (Math.abs(wheel.current.sum) >= 40) {
        go(wheel.current.sum > 0 ? 1 : -1)
        wheel.current = { sum: 0, until: now + 450 }
      }
    }
    // React installs passive wheel handlers. This gesture must suppress native
    // horizontal navigation without preventing the body's vertical scrolling.
    element.addEventListener('wheel', swipe, { passive: false })
    return () => element.removeEventListener('wheel', swipe)
  }, [state.open, currentKey])
  useEffect(() => {
    if (!enabled || questions.length === 0) return
    const keydown = (event: KeyboardEvent) => {
      if (!windowActive.current) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'j') {
        event.preventDefault(); event.stopImmediatePropagation()
        if (stateRef.current.open) close(); else open()
        return
      }
      if (!stateRef.current.open || event.defaultPrevented || event.repeat || event.isComposing || composing.current || event.metaKey || event.altKey) return
      if (event.ctrlKey && event.key !== 'n' && event.key !== 'p') return
      const target = event.target instanceof Element ? event.target : null
      if (target && !card.current?.contains(target) && target.closest('input, textarea, select, button, [contenteditable="true"]')) return
      if (event.key === 'Escape') { event.preventDefault(); close(); return }
      if (performance.now() < lockUntil.current || !editable) return
      const control = target?.closest('button')
      if (control && (event.key === 'Enter' || event.key === ' ') &&
        !(event.key === 'Enter' && control.matches('[role="radio"], [role="checkbox"]'))) return
      if (target?.closest('input, textarea')) {
        if (event.key === 'Enter') { event.preventDefault(); settle(true) }
        else if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && current?.options.length) {
          event.preventDefault()
          card.current?.focus({ preventScroll: true })
          setCursor(event.key === 'ArrowUp' ? current.options.length - 1 : 0)
        }
        return
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); go(event.key === 'ArrowLeft' ? -1 : 1); return }
      if (event.key === 'Backspace' || event.key === 'Delete') { event.preventDefault(); dismiss(); return }
      if (!current || !current.options.length) return
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'j' || event.key === 'k' || event.ctrlKey && (event.key === 'n' || event.key === 'p')) {
        event.preventDefault()
        const delta = event.key === 'ArrowUp' || event.key === 'k' || event.ctrlKey && event.key === 'p' ? -1 : 1
        const next = cursor < 0 && delta < 0 ? -1 : cursor + delta
        // The own-answer row sits after the last option and before the first.
        if (next < 0 || next >= current.options.length) input.current?.focus({ preventScroll: true })
        else setCursor(next)
      } else if (/^[1-9]$/.test(event.key)) {
        const index = Number(event.key) - 1
        if (index < current.options.length) { event.preventDefault(); choose(index) }
        else if (index === current.options.length) { event.preventDefault(); input.current?.focus({ preventScroll: true }) }
      } else if (event.key === 'o' || event.key === 'O') { event.preventDefault(); input.current?.focus({ preventScroll: true }) }
      else if (event.key === ' ' && cursor >= 0) { event.preventDefault(); choose(cursor) }
      else if (event.key === 'Enter') {
        event.preventDefault()
        if (cursor >= 0 && !current.multiSelect && !draft.optionIndices.includes(cursor)) choose(cursor)
        else settle(true)
      }
    }
    window.addEventListener('keydown', keydown, true)
    return () => window.removeEventListener('keydown', keydown, true)
  }, [enabled, state.open, questions, currentKey, cursor, draft, editable])

  if (!questions.length || !current) return null
  const sendButton = <button type="button" className="nq-send" disabled={answeredCount === 0} onClick={send}>Send{many && answeredCount > 0 ? ` ${answeredCount}` : ''}</button>
  if (!state.open) return <div ref={pendingRow} className="nq-bar">
    <button type="button" className="nq-pending" title="Open question  ⌘J" onClick={open}>
      <span className="nq-pending-text">{current.question}</span>
      {many ? <span className="nq-count"><b>{questions.length}</b> pending</span> : null}
    </button>
    {answeredCount > 0 ? sendButton : null}
  </div>
  const options = current.options.map(option => ({ ...option, preview: option.preview ?? null }))
  const hasOptions = options.length > 0
  const hasPreviews = !current.multiSelect && options.some(option => option.preview !== null)
  const shown = cursor >= 0 ? cursor : draft.optionIndices[0] ?? 0
  const typed = draft.other.trim() !== ''
  const ownAnswer = <label key={`own:${currentKey}`} className={`nq-own${hasOptions ? ' nq-own-row' : ''}${typed ? ' nq-typed' : ''}`} onMouseMove={() => setCursor(-1)}>
    {hasOptions ? <span className={`nq-mark${current.multiSelect ? ' nq-box' : ''}`}>{typed ? <Tick /> : current.multiSelect ? null : options.length + 1}</span> : null}
    <input ref={input} className="nq-input" aria-label="Your own answer" placeholder={hasOptions ? 'Something else' : 'Type your answer'} value={draft.other} maxLength={MAX_NONBLOCKING_QUESTION_TEXT_CHARS} onFocus={() => setCursor(-1)} onChange={event => typeAnswer(event.target.value)} onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }} />
  </label>
  return <section ref={card} tabIndex={-1} role="group" aria-label="Pending questions" className="nq-card">
    <div ref={stage} className="nq-stage">
      <div key={currentKey} className={`nq-body${slide ? ` nq-in-${slide}` : ''}`} onAnimationEnd={() => setSlide(null)}>
        <div className="nq-head">
          <button type="button" className="nq-title-button" title="Close  esc" onClick={close}><h2 className="nq-title">{current.question}</h2></button>
          <button type="button" className="nq-skip" onClick={dismiss}>Skip</button>
        </div>
        {hasOptions ? <div className={hasPreviews ? 'nq-split' : undefined}>
          <div className="nq-options" role={current.multiSelect ? 'group' : 'radiogroup'} aria-label={current.question} onMouseLeave={() => setCursor(-1)}>
            {options.map((option, index) => {
              const checked = draft.optionIndices.includes(index)
              return <button key={index} type="button" className={`nq-row${checked ? ' nq-checked' : ''}${cursor === index ? ' nq-active' : ''}${hasPreviews && cursor < 0 && shown === index ? ' nq-shown' : ''}`} role={current.multiSelect ? 'checkbox' : 'radio'} aria-checked={checked} onMouseMove={() => setCursor(index)} onFocus={() => setCursor(index)} onClick={() => choose(index)}>
                <span className={`nq-mark${current.multiSelect ? ' nq-box' : ''}`}>{checked ? <Tick /> : current.multiSelect ? null : index + 1}</span>
                <span className="nq-label">{option.label}</span>
                {hasPreviews ? null : <span className="nq-description">{option.description}</span>}
              </button>
            })}
            {hasPreviews ? ownAnswer : null}
          </div>
          {hasPreviews ? <div className="nq-preview"><p className="nq-description">{options[shown]?.description}</p><OptionPreviews options={options} shownIndex={shown} /></div> : null}
        </div> : null}
      </div>
    </div>
    <div className="nq-foot">
      {hasPreviews ? null : ownAnswer}
      {many ? <div className="nq-pager">
        <button type="button" className="nq-nav-button" aria-label="Previous question" onClick={() => { if (editable && performance.now() >= lockUntil.current) go(-1) }}>‹</button>
        <span className="nq-position">{at + 1}/{questions.length}</span>
        <button type="button" className="nq-nav-button" aria-label="Next question" onClick={() => { if (editable && performance.now() >= lockUntil.current) go(1) }}>›</button>
      </div> : null}
      {sendButton}
    </div>
  </section>
}

function Tick() {
  return <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6.4 5 8.8l4.6-5.4" /></svg>
}

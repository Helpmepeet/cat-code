import type {
  ToolCardStatus,
  ToolResultProjection,
} from './transcriptProjector.js'

export type AskUserQuestionTranscriptItem = {
  question: string
  state?: 'answered' | 'dismissed'
  answer?: string
  note?: string
}

export type AskUserQuestionTranscriptPresentation = {
  state: 'answered' | 'declined' | 'pending'
  items: AskUserQuestionTranscriptItem[]
}

// Both REJECT_MESSAGE variants in src/utils/messages.ts start with this text.
// Keep the prefix here: messages.ts also imports Node and engine-only modules,
// so it is not safe to pull into the renderer bundle.
const USER_REJECTION_PREFIX =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file)."
// AskQuestionFlow's decline passes this fixed message through buildDenyResponse
// (app/renderer/src/App.tsx); the permission result preserves it verbatim.
const ASK_QUESTION_DECLINE_MESSAGE = 'User declined to answer questions'

/**
 * Builds the dedicated transcript presentation only when its source data is
 * sufficient. Older results without structured answers keep the generic card.
 */
export function askUserQuestionTranscriptPresentation(
  toolName: string,
  input: Record<string, unknown>,
  status: ToolCardStatus,
  result: ToolResultProjection | null,
): AskUserQuestionTranscriptPresentation | null {
  if (toolName !== 'AskUserQuestion' || status === 'cancelled') return null
  const questions = readQuestionTexts(input.questions)
  if (questions === null) return null

  if (status === 'pending') {
    return { state: 'pending', items: questions.map(question => ({ question })) }
  }
  if (status === 'error') {
    if (!isUserRejectionResult(result)) return null
    return { state: 'declined', items: questions.map(question => ({ question })) }
  }

  const structured = result?.askUserQuestion
  if (structured === undefined) return null
  if (structured.statesByQuestion) {
    return {
      state: 'pending',
      // Questions still waiting stay in the dock until they are settled.
      items: questions.flatMap(question => {
        const state = Object.prototype.hasOwnProperty.call(structured.statesByQuestion, question) ? structured.statesByQuestion![question] : undefined
        if (state !== 'answered' && state !== 'dismissed') return []
        return [{
          question, state,
          ...(typeof structured.answers[question] === 'string' ? { answer: structured.answers[question] } : {}),
          ...(typeof structured.notesByQuestion[question] === 'string' && structured.notesByQuestion[question] ? { note: structured.notesByQuestion[question] } : {}),
        }]
      }),
    }
  }
  if (structured.shown) return { state: 'pending', items: questions.map(question => ({ question })) }
  const items: AskUserQuestionTranscriptItem[] = []
  for (const question of questions) {
    const answer = Object.prototype.hasOwnProperty.call(
      structured.answers,
      question,
    )
      ? structured.answers[question]
      : undefined
    if (typeof answer !== 'string') return null
    const note = Object.prototype.hasOwnProperty.call(
      structured.notesByQuestion,
      question,
    )
      ? structured.notesByQuestion[question]
      : undefined
    items.push({
      question,
      answer,
      ...(note === undefined || note.length === 0 ? {} : { note }),
    })
  }
  return { state: 'answered', items }
}

function readQuestionTexts(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return null
  const questions: string[] = []
  const seenQuestions = new Set<string>()
  for (const candidate of value) {
    if (!isRecord(candidate)) return null
    if (
      typeof candidate.question !== 'string' ||
      (candidate.multiSelect !== undefined &&
        typeof candidate.multiSelect !== 'boolean') ||
      !Array.isArray(candidate.options) ||
      candidate.options.length === 1 ||
      candidate.options.length > 4
    ) {
      return null
    }
    if (seenQuestions.has(candidate.question)) return null
    seenQuestions.add(candidate.question)
    for (const option of candidate.options) {
      if (
        !isRecord(option) ||
        typeof option.label !== 'string' ||
        typeof option.description !== 'string' ||
        (option.preview !== undefined && typeof option.preview !== 'string')
      ) {
        return null
      }
    }
    questions.push(candidate.question)
  }
  return questions
}

/** Whether a refusal came from the reader, and what they said with it. Its other words are for the agent. */
export function userRejection(text: string | null | undefined): { said: string | null } | null {
  if (!text) return null
  // The app's own Deny button, and a refusal inside a Script.
  if (text === 'Denied by user') return { said: null }
  const inScript = /^(?:Declined|Skipped) by the user\.\s*([\s\S]*)$/.exec(text)
  if (inScript) return userRejection(inScript[1]) ?? { said: inScript[1]!.trim() || null }
  if (!text.startsWith(USER_REJECTION_PREFIX)) return null
  return { said: /the user said:\s*([\s\S]+)$/.exec(text)?.[1]?.trim() || null }
}

export function isUserRejectionResult(result: ToolResultProjection | null): boolean {
  return (
    result?.isError === true &&
    (result.content.startsWith(USER_REJECTION_PREFIX) ||
      result.content === ASK_QUESTION_DECLINE_MESSAGE)
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

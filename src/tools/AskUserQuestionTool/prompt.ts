import { feature } from 'bun:bundle'
import { EXIT_PLAN_MODE_TOOL_NAME } from '../ExitPlanModeTool/constants.js'

export const ASK_USER_QUESTION_TOOL_NAME = 'AskUserQuestion'

export const DESCRIPTION =
  'Asks the user free-text or multiple-choice questions to gather information, clarify ambiguity, understand preferences, make decisions or offer them choices.'

/** Per-option ceiling for an HTML preview, enforced by `validateInput`. */
export const MAX_HTML_PREVIEW_CHARS = 20_000

export const PREVIEW_FEATURE_PROMPT = {
  markdown: `
Preview feature:
Use the optional \`preview\` field on options when presenting concrete artifacts that users need to visually compare:
- ASCII mockups of UI layouts or components
- Code snippets showing different implementations
- Diagram variations
- Configuration examples

Preview content is rendered as markdown in a monospace box. Multi-line text with newlines is supported. When any option has a preview, the UI switches to a side-by-side layout with a vertical option list on the left and preview on the right. Do not use previews for simple preference questions where labels and descriptions suffice. Note: previews are only supported for single-select questions (not multiSelect).
`,
  html: `
Use an option's \`preview\` only for single-select visual comparisons of mockups, code or diagrams. Show only what differs.
- The highlighted preview appears in a static panel about 470px wide beside the option list or below it in narrow windows. Its height is capped at 240px or 25vh, whichever is smaller. Use fluid layouts, tight spacing and 12-14px text. Keep each preview under about 220px tall.
- A self-contained HTML fragment may contain at most ${MAX_HTML_PREVIEW_CHARS} characters. Wrap text in <div> or <pre>. Omit document tags, <script> and <style>.
- Use inline style attributes only. No handlers, classes, HTML ids, links, iframes or external assets. Inline SVG allows local url(#id) references. Use only data:image/ sources for <img>. Draw control states explicitly.
- Prefer theme colors like var(--fg), var(--muted), var(--surface), var(--panel), var(--border) and var(--accent).
`,
} as const

export const NONBLOCKING_QUESTION_MODEL_CONTRACT = `AskUserQuestion shows the question and returns immediately with no answer. Any answer arrives later as a separate message, possibly much later or never. If your next step depends on the answer, ask and then end your turn; include the question in your final message so a text-only user can see what you are waiting for. Do not batch dependent tool calls with the question. Otherwise continue only with independent work and state the assumption you are working under. Do not ask a pending question again. If a late answer contradicts completed work, revise that work.`

/** Empty on the retained blocking path until the eval and approved flip. */
export const QUESTION_ANSWER_BOUNDARY = feature('NONBLOCKING_ASK_USER_QUESTION')
  ? 'AskUserQuestion returns immediately without an answer. After asking, end your turn with the question in your final message; resume dependent steps only when the separate answer arrives in a later message. Do not repeat a pending question.'
  : ''

export const ASK_USER_QUESTION_TOOL_PROMPT = `${feature('NONBLOCKING_ASK_USER_QUESTION') ? NONBLOCKING_QUESTION_MODEL_CONTRACT + '\n\n' : ''}Ask when an unresolved requirement, preference or tradeoff would materially change the work. Resolve routine choices from context or sensible defaults.
- Use options: [] for free text when choices would constrain the answer. Otherwise give 2-4 choices, never one. "Other" is automatic. Set multiSelect: true for multiple answers.
- If recommending an option, put it first and end its label with "(Recommended)".
- Treat user answers as instructions within their scope. Never assume an answer grants permission to proceed. If asked to wait or explain first, do so.
- In plan mode, clarify requirements or approaches before finalizing. Use ${EXIT_PLAN_MODE_TOOL_NAME} for approval. The user cannot see the plan until then, so do not refer to it in questions.
`

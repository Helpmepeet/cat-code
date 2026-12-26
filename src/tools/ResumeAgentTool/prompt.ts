import { AGENT_TOOL_NAME } from '../AgentTool/constants.js'
import { SEND_MESSAGE_TOOL_NAME } from '../SendMessageTool/constants.js'
import { RESUME_AGENT_TOOL_NAME } from './constants.js'

export const DESCRIPTION =
  'Restart a stopped subagent with a new prompt, keeping its prior context (background)'

export function getPrompt(): string {
  return `
Use ${RESUME_AGENT_TOOL_NAME} for a completed, failed, stopped or evicted local worker when its saved transcript is useful and fits the context window comfortably. The full context carries over except unresolved tool calls. Check the reported context estimate. This schedules a background run and returns immediately. You will be notified when it finishes.

For a running worker, queue a ${SEND_MESSAGE_TOOL_NAME} follow-up. Start a fresh ${AGENT_TOOL_NAME} with the necessary context if context is stale, irrelevant or too large, or if an independent view is requested.
`.trim()
}

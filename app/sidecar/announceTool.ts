import { z } from '../../node_modules/zod/v4'
import { buildTool, type ToolDef, type ToolUseContext } from '../../src/Tool.js'
import { scanForSecrets } from '../../src/services/teamMemorySync/secretScanner.js'
import { workspaceInstructionsForReview } from '../../src/utils/claudemd.js'
import { lazySchema } from '../../src/utils/lazySchema.js'
import { readContextualAuthority } from '../../src/utils/permissions/contextualAuthority.js'
import { getSourcedAutoModeInstructions } from '../../src/utils/settings/settings.js'
import { parsePeerNoticeInput } from '../shared/peerNotice.js'
import { MAX_PEER_NOTICE_TOUCHES } from '../shared/limits.js'
import { PEER_SCOPE_GUIDANCE } from './desktopSystemPrompt.js'
import { describeHostRequestError, requestPeerHost, type PeerHostRequester } from './peerHostRequester.js'

const inputSchema = lazySchema(() => z.strictObject({
  doing: z.string().min(1).describe('One line giving the task and whether it may edit files.'),
  touches: z.array(z.string().min(1)).max(MAX_PEER_NOTICE_TOUCHES).optional().describe('Up to 16 workspace paths or areas, including subagent edits and known shared files you will edit.'),
  note: z.string().optional().describe('Only coordination details that hold for the whole task.'),
}).refine(value => parsePeerNoticeInput(value) !== null, {
  message: 'Use one doing line and at most 1 KiB for the whole notice.',
}))

type InputSchema = ReturnType<typeof inputSchema>
type Output = { ok: true; postedAt: string; saved?: false; warning?: string } | { ok: false; message: string }

const restrictedNoticeClauses = [
  /^(?:do not|don['’]t|never|must not) announce\b|^no (?:scope|roster) notices?$/iu,
  /^(?:do not|don['’]t|never|must not|ask before) (?:post(?:ing)?|shar(?:e|ing)|publish(?:ing)?) (?:(?:a|the|any|this) notice\b|.*(?:\broster\b|scope notice|outside (?:this|the) (?:chat|session)))/iu,
  /^(?:do not|don['’]t|never) (?:share|publish) (?:this|(?:this|the) (?:task|work|scope|investigation|results))$/iu,
  /^keep (?:this|(?:(?:this|the|our) )?(?:scope|task|work|investigation|results|chat)) (?:private|confidential|under wraps|between us|between you and me|(?:in|inside|within) (?:this|the) (?:chat|session))$/iu,
  /^work discreetly$|^(?:task|work|session) visibility (?:is |stays )?(?:limited|restricted)\b/iu,
  /^(?:this|our|the current) (?:chat|conversation|session) only$|^(?:scope|roster) notices? require(?:s)? approval$/iu,
]
const allowNotice = /^(?:you (?:may|can) (?:now )?)?(?:post|publish) (?:a |the )?scope notice(?: (?:now|about (?:this|the) (?:task|work|investigation)))?$/iu

function noticeClauses(text: string): string[] {
  return text.split(/\n|[.!?](?:\s|$)/u).map(clause => clause.trim().replace(/^(?:[-*]\s+)?(?:please\s+)?/iu, ''))
}

function restrictsNotice(clause: string): boolean {
  return restrictedNoticeClauses.some(pattern => pattern.test(clause))
}

function noticeRestriction(input: z.infer<InputSchema>, context: ToolUseContext): string | undefined {
  if (context.agentId) return 'Only the main conversational agent may post the session’s notice. Report your scope to it instead.'
  if (scanForSecrets([input.doing, ...(input.touches ?? []), input.note ?? ''].join('\n')).length) {
    return 'Remove credential material from the scope notice before posting it.'
  }
  const authority = readContextualAuthority(context)
  if (authority.stopped || authority.pendingOperatorInput) return 'Posting the scope notice was interrupted.'
  const rules = getSourcedAutoModeInstructions().flatMap(row =>
    [...(row.soft_deny ?? []), ...(row.hard_deny ?? []), ...(row.environment ?? [])])
  rules.push(workspaceInstructionsForReview(context.autoModeInstructionContext) ?? '')
  const restricted = (text: string) => noticeClauses(text).some(restrictsNotice)
  const instruction = authority.conversation.findLast(row => row.origin === 'operator' &&
    noticeClauses(row.text).some(clause => restrictsNotice(clause) || allowNotice.test(clause)))
  if (rules.some(restricted) || (instruction && restricted(instruction.text)) ||
      authority.pendingConversation.some(row => restricted(row.text))) {
    return 'The current instructions keep this work off the workspace roster.'
  }
}

/** Main stores the conversational agent's aggregate scope, never a worker's slice. */
export function createAnnounceTool(requestHost: PeerHostRequester = requestPeerHost) {
  return buildTool({
    name: 'Announce',
    searchHint: 'post your scope on the peer roster',
    maxResultSizeChars: 2000,
    userFacingName: () => 'Announce',
    get inputSchema(): InputSchema { return inputSchema() },
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    async checkPermissions(input, context) {
      const restriction = noticeRestriction(input, context)
      return restriction
        ? { behavior: 'deny', message: restriction, decisionReason: { type: 'other', reason: restriction } }
        : { behavior: 'allow', updatedInput: input }
    },
    toAutoClassifierInput: input => JSON.stringify(input),
    async description() { return 'Post or replace your scope notice on the peer roster' },
    async prompt() {
      return [
        'Post a scope notice when it would save peers asking what you are doing. Post once you know the task. ListPeers shows the notice in this workspace without notifying anyone. Follow any instruction to keep the work private and omit credentials, personal data, and sensitive details.',
        'Describe the whole task, not your progress. Keep the notice within 1 KiB and replace it only when you are given a different one or need to edit a shared file outside the areas it names. Only the main agent posts. Subagents report scope to it.',
        PEER_SCOPE_GUIDANCE,
      ].join('\n\n')
    },
    async call(input, context): Promise<{ data: Output }> {
      const notice = parsePeerNoticeInput(input)
      if (!notice) return { data: { ok: false, message: 'Use one non-empty doing line and at most 1 KiB for the whole notice.' } }
      // A new instruction can arrive while a human considers an explicit ask.
      const restriction = noticeRestriction(notice, context)
      if (restriction) return { data: { ok: false, message: restriction } }
      const result = await requestHost('peer.announce', notice)
      return { data: result.ok === true
        ? { ok: true, postedAt: new Date(result.value.postedAt).toISOString(),
            ...(result.value.saved === false ? {
              saved: false as const,
              warning: 'Your notice is visible for this run but could not be saved. It may be lost if the app exits.',
            } : {}) }
        : { ok: false, message: result.error.code === 'session_not_found'
            ? 'This session is no longer available to post a notice.'
            : describeHostRequestError(result.error) } }
    },
    mapToolResultToToolResultBlockParam(data, toolUseID) {
      return { type: 'tool_result', tool_use_id: toolUseID, content: JSON.stringify(data), ...(data.ok ? {} : { is_error: true }) }
    },
    renderToolUseMessage() { return null },
  } satisfies ToolDef<InputSchema, Output>)
}

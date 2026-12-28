import { z } from '../../node_modules/zod/v4'
import { buildTool, type Tool, type ToolUseContext } from '../../src/Tool.js'
import { contextualAutoReviewMode, type ContextualAutoAttempt } from '../../src/utils/permissions/contextualAuthorization.js'
import { getAskRuleForTool, toolAlwaysAllowedRule } from '../../src/utils/permissions/permissions.js'
import { parseBrowserArgs, type BrowserRequestArgs, type BrowserRequestValues } from '../shared/browserPane.js'
import { requestPeerHost, type PeerHostRequester } from './peerHostRequester.js'

type BrowserToolVerb = Exclude<keyof BrowserRequestArgs, 'browser.describe'>
type Output = { ok: true; value: BrowserRequestValues[BrowserToolVerb] } | { ok: false; message: string }
const navigateSchema = z.strictObject({
  action: z.enum(['navigate', 'back', 'forward', 'reload']),
  target: z.string().min(1).max(8192).optional().describe('A loopback HTTP URL, absolute local HTML path, local file URL (keeps query and fragment), or route on the current localhost page.'),
})
const actSchema = z.strictObject({
  action: z.enum(['click', 'hover', 'type', 'key', 'scroll', 'select', 'acceptConfirm']),
  ref: z.string().min(1).max(128).optional().describe('A current BrowserRead ref.'),
  x: z.number().finite().optional().describe('Horizontal pixel coordinate in the last BrowserScreenshot image.'),
  y: z.number().finite().optional().describe('Vertical pixel coordinate in the last BrowserScreenshot image.'),
  text: z.string().max(64 * 1024).optional(), key: z.string().max(64).optional(),
  deltaX: z.number().finite().optional(), deltaY: z.number().finite().optional(),
  value: z.string().max(8192).optional(),
})

export function createBrowserTools(requestHost: PeerHostRequester = requestPeerHost): Tool[] {
  function create(name: string, verb: BrowserToolVerb, schema: typeof navigateSchema | typeof actSchema | z.ZodObject<{}>, description: string): Tool {
    const descriptions = new Map<string, string | Pick<BrowserRequestValues['browser.describe'], 'description' | 'paneAtCheck'>>()
    const navigationGrants = new WeakMap<ContextualAutoAttempt, { target: string; token: string; used?: boolean }>()
    const operation = verb.slice('browser.'.length) as 'navigate' | 'read' | 'screenshot' | 'act'
    function inputForDescribe(input: Record<string, unknown>): BrowserRequestArgs['browser.describe'] {
      if (verb === 'browser.navigate') return { operation, navigate: parseBrowserArgs(verb, input) }
      if (verb === 'browser.act') return { operation, act: parseBrowserArgs(verb, input) }
      return { operation }
    }
    return buildTool({
      name, maxResultSizeChars: 1024 * 1024,
      userFacingName: () => name,
      get inputSchema() { return schema },
      isReadOnly: () => verb === 'browser.read' || verb === 'browser.screenshot',
      isConcurrencySafe: () => false,
      async description() { return description },
      async prompt() { return description },
      async checkPermissions(input, context) {
        const deny = (message: string) => ({ behavior: 'deny' as const, message, decisionReason: { type: 'other' as const, reason: message } })
        if (context.agentId) return deny('Only the main conversational agent may use the browser.')
        let result
        try { result = await requestHost('browser.describe', inputForDescribe(input), { timeoutMs: 30_000 }) }
        catch (error) { return deny(String(error)) }
        if (!result.ok) return deny(result.error.message)
        if (context.toolUseId) {
          const { description, paneAtCheck } = result.value
          descriptions.set(context.toolUseId, verb === 'browser.navigate' && paneAtCheck
            ? { description, paneAtCheck } : description)
          if (descriptions.size > 128) descriptions.delete(descriptions.keys().next().value!)
        }
        if (verb === 'browser.act' && context.contextualAutoAttempt?.isReviewException) {
          return { behavior: 'allow' as const, updatedInput: input }
        }
        const attempt = context.contextualAutoAttempt
        const token = result.value.sameOriginToken
        // Shadow runs under an experimental-looking context but cannot grant execution.
        if (verb === 'browser.navigate' && input.action === 'navigate' && typeof input.target === 'string' &&
            result.value.paneAtCheck === 'selected' && token && attempt?.mode === 'experimental' &&
            attempt.id === context.toolUseId && contextualAutoReviewMode() === 'experimental') {
          const policy = context.getAppState().toolPermissionContext
          if (policy.mode === 'auto' && !getAskRuleForTool(policy, { name }) && !toolAlwaysAllowedRule(policy, { name }) &&
              !attempt.requiresHuman && !attempt.needsInstructionReview() && attempt.isCurrent(input, context)) {
            navigationGrants.set(attempt, { target: input.target, token })
            return { behavior: 'allow' as const, updatedInput: input }
          }
        }
        return { behavior: 'passthrough' as const, message: result.value.description }
      },
      toAutoClassifierInput: input => JSON.stringify(input),
      toAutoClassifierInputForUse: (_input, toolUseId) => descriptions.get(toolUseId),
      async call(input, context: ToolUseContext): Promise<{ data: Output }> {
        if (context.toolUseId) descriptions.delete(context.toolUseId)
        if (context.agentId) return { data: { ok: false, message: 'Only the main conversational agent may use the browser.' } }
        try {
          const attempt = context.contextualAutoAttempt
          const grant = attempt && navigationGrants.get(attempt)
          if (attempt && grant) {
            const unused = !grant.used
            grant.used = true
            if (!unused || attempt.id !== context.toolUseId || input.action !== 'navigate' || input.target !== grant.target ||
                attempt.needsInstructionReview() || !attempt.isCurrent(input, context)) {
              return { data: { ok: false, message: 'The navigation or instructions changed before it could run.' } }
            }
          }
          const opts = { timeoutMs: 30_000 }
          const result = grant
            ? await requestHost('browser.navigate', { ...parseBrowserArgs('browser.navigate', input), sameOriginToken: grant.token }, opts)
            : await requestHost(verb, parseBrowserArgs(verb, input), opts)
          return { data: result.ok === true ? { ok: true, value: result.value } : { ok: false, message: result.error.message } }
        } catch (error) { return { data: { ok: false, message: String(error) } } }
      },
      mapToolResultToToolResultBlockParam(data: Output, toolUseID: string) {
        return { type: 'tool_result' as const, tool_use_id: toolUseID,
          content: data.ok === true && 'mimeType' in data.value
            ? [
              { type: 'text' as const, text: `Screenshot: ${data.value.width} x ${data.value.height} pixels. BrowserAct points use this image's pixel coordinates.` },
              { type: 'image' as const, source: { type: 'base64' as const, media_type: data.value.mimeType, data: data.value.data } },
            ]
            : JSON.stringify(data.ok === true ? data.value : { error: data.message }),
          ...(data.ok ? {} : { is_error: true }) }
      },
      renderToolUseMessage() { return null },
    }) as Tool
  }
  return [
    create('BrowserNavigate', 'browser.navigate', navigateSchema, 'Open a localhost page or local HTML file in the session browser. Use a file URL to preserve a local page’s query and fragment. Also supports back, forward, and reload.'),
    create('BrowserRead', 'browser.read', z.strictObject({}), 'Read page text, accessibility roles and states, and the viewport size in CSS pixels with horizontal overflow. An hrefHint omits a query string or fragment and is not the full link. Use current refs for browser actions.'),
    create('BrowserScreenshot', 'browser.screenshot', z.strictObject({}), 'Capture the session browser page as an image.'),
    create('BrowserAct', 'browser.act', actSchema, 'Click, hover, type, press a key, scroll, or select in the session browser by current ref or point in the last BrowserScreenshot image. Password typing is refused. acceptConfirm arms acceptance of the next confirm dialog.'),
  ]
}

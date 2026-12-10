import { randomUUID } from 'node:crypto'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { findToolByName, type ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { runToolUse } from '../../services/tools/toolExecution.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { resolveCodeModeTool, codeModeToolPrincipal, captureCodeModeToolPrincipals, describeCodeModeTool, searchCodeModeTools, MAX_CODE_MODE_TOOL_NAME_CHARS } from './codeModeTools.js'
import { RuntimeRequestError, boundRuntimeError, encode, type JsonValue } from './runtime/protocol.js'
import { BashTool, type Out as BashOutput } from '../BashTool/BashTool.js'
import { PERSISTED_OUTPUT_TAG } from '../../utils/toolResultStorage.js'
import { withCodeModeRead, type FileStateCache } from '../../utils/fileStateCache.js'
import { discoverCodeModeInstructions } from './codeModeInstructions.js'
import type { Attachment } from '../../utils/attachments.js'
import { hasScriptReadHooks } from '../../utils/hooks.js'
import { GlobTool } from '../GlobTool/GlobTool.js'
import { GrepTool } from '../GrepTool/GrepTool.js'
import { CODE_MODE_GUEST_DATA_BYTES, getScriptToolConcurrency } from './constants.js'

export type CodeModeCall = {
  toolUseId: string
  name: string
  input: unknown
  inputOmission?: { bytes: number }
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'blocked' | 'skipped'
  line?: number
  result?: unknown
  error?: string
  savedOutput?: { path: string; bytes: number }
}
export type CodeModeIdentity = { cellId: string; generation: string; line?: number }

function canOverlapSearch(context: ToolUseContext, name: string, input: unknown): boolean {
  if (name !== GlobTool.name && name !== GrepTool.name) return false
  const tool = name === GlobTool.name ? GlobTool : GrepTool
  if (findToolByName(context.options.tools, name) !== tool) return false
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const { pattern, path } = input as { pattern?: unknown; path?: unknown }
  if (typeof pattern !== 'string') return false
  if (tool === GlobTool) {
    // Patterns that can choose another root stay on the ordinary serial path.
    if (/[/\\:]/.test(pattern)) return false
  } else {
    // Grep's regex and --glob filter don't select the search root. Only allow
    // cwd searches here; other targets can introduce path-specific instructions
    // or trigger Grep's missing-path suggestion walk.
    if (path !== undefined && path !== '' && path !== '.') return false
  }
  return !context.nestedMemoryAttachmentTriggers?.size && !hasScriptReadHooks(context)
}

function projectGuestData(value: unknown, limit: number): { complete: boolean; value?: unknown } {
  try {
    const serialized = JSON.stringify(value)
    if (Buffer.byteLength(serialized) > limit) return { complete: false }
    const data = JSON.parse(serialized)
    encode(data, limit)
    return { complete: true, value: data }
  } catch { return { complete: false } }
}

/** A cell-local fail-closed fence. Guest catch only handles ordinary tool errors. */
export class CodeModeDispatch {
  private tail: Promise<void> = Promise.resolve()
  private readonly activeReads = new Set<Promise<void>>()
  private readonly activeCalls = new Set<CodeModeCall>()
  private readonly waitingCalls = new Set<CodeModeCall>()
  private readonly readConcurrency = getScriptToolConcurrency()
  private fence?: string
  private inputBytes = 0
  private resultBytes = 0
  private modelImages = 0
  private modelDocuments = 0
  private readonly principals: Map<string, string>
  permissionBlocked = false
  readonly calls: CodeModeCall[] = []
  readonly permissionFailures = new Map<CodeModeCall, string>()

  constructor(
    private context: ToolUseContext,
    private readonly canUseTool: CanUseToolFn,
    private readonly identity: CodeModeIdentity,
    private readonly deliver: (message: Message) => Promise<void>,
    private readonly following: (messages: readonly Message[], modify?: (context: ToolUseContext) => ToolUseContext) => Promise<void>,
    principals: ReadonlyMap<string, string> = captureCodeModeToolPrincipals(context.options.tools, context),
    private readonly notebookReads?: FileStateCache,
  ) { this.principals = new Map(principals) }

  private syncHumanWait(): void {
    this.context.onHumanPermissionWait?.(this.activeCalls.size > 0 && this.activeCalls.size === this.waitingCalls.size)
  }

  private takeMedia(blocks: readonly ContentBlockParam[]): ContentBlockParam[] {
    return blocks.filter(block => {
      if (block.type === 'image' && this.modelImages < 8) { this.modelImages++; return true }
      if (block.type === 'document' && this.modelDocuments < 4) { this.modelDocuments++; return true }
      return false
    })
  }

  stop(reason: string): void { this.fence ??= reason }
  get blockedReason(): string | undefined {
    if (this.fence) return this.fence
    const grant = this.context.contextualScriptGrant
    const refusal = grant?.releaseExpiry?.reason ?? grant?.releaseRefusal ?? grant?.granted?.stopReason(this.context)
    if (refusal) {
      this.permissionBlocked = true
      this.stop(refusal)
    }
    return this.fence
  }
  get hasBash(): boolean { return findToolByName(this.currentContext.options.tools, BashTool.name) === BashTool }
  get currentContext(): ToolUseContext {
    const refreshed = this.context.options.refreshMcpRuntime?.()
    if (refreshed && (refreshed.tools !== this.context.options.tools ||
        refreshed.commands !== this.context.options.commands ||
        refreshed.mcpClients !== this.context.options.mcpClients ||
        refreshed.mcpResources !== this.context.options.mcpResources)) {
      this.context = { ...this.context, options: { ...this.context.options, ...refreshed } }
    }
    else if (!this.context.options.refreshMcpRuntime && this.context.options.refreshTools) {
      const tools = this.context.options.refreshTools()
      if (tools !== this.context.options.tools) this.context = { ...this.context, options: { ...this.context.options, tools } }
    }
    return this.context
  }

  private rememberDiscovered(context: ToolUseContext, names: readonly string[]): void {
    for (const name of names) {
      const tool = findToolByName(context.options.tools, name)
      if (tool) this.bindPrincipal(name, codeModeToolPrincipal(tool, context))
    }
  }

  private bindPrincipal(name: string, principal: string): void {
    const original = this.principals.get(name)
    if (original !== undefined && original !== principal) {
      this.stop('This tool name now resolves to a different principal. Author a new script for the refreshed pool.')
      throw new RuntimeRequestError(this.fence)
    }
    if (original === undefined) this.principals.set(name, principal)
  }

  async describe(name: string) {
    const context = this.currentContext
    const result = await describeCodeModeTool(context, name)
    if (result.schemaComplete) this.rememberDiscovered(context, [name, result.name])
    return result
  }

  async search(query: string, max: number) {
    const context = this.currentContext
    const result = await searchCodeModeTools(context, query, max)
    this.rememberDiscovered(context, result.matches.map(match => match.name))
    return result
  }

  /**
   * Prepare children in submission order. Only a known read that has passed the
   * normal effect boundary can release the lane early; everything else drains
   * those reads before running. No StreamingToolExecutor sibling-abort policy.
   */
  call(name: string, input: unknown, line?: number, nothrow = false, shellHelper = false): Promise<JsonValue> {
    if (!name || name.length > MAX_CODE_MODE_TOOL_NAME_CHARS) return Promise.reject(new RuntimeRequestError('Tool name exceeds the isolated bridge limit'))
    if (this.calls.length >= 256) {
      this.stop('Code Mode child-call limit reached')
      return Promise.reject(new RuntimeRequestError(this.fence))
    }
    const inputBytes = Buffer.byteLength(JSON.stringify(input))
    if (inputBytes > 64 * 1024 || this.inputBytes + inputBytes > 128 * 1024) {
      this.stop('Code Mode cumulative child-input limit reached')
      return Promise.reject(new RuntimeRequestError(this.fence))
    }
    this.inputBytes += inputBytes
    const call: CodeModeCall = { toolUseId: `code_${randomUUID()}`, name, input, status: 'running', ...(line === undefined ? {} : { line }) }
    this.calls.push(call)
    const lane = Promise.withResolvers<void>()
    const operation = this.tail.then(() => {
      this.activeCalls.add(call)
      this.syncHumanWait()
      return this.execute(call, nothrow, shellHelper, () => {
        this.activeReads.add(settled)
        lane.resolve()
      })
    }).catch(error => {
      if (call.status === 'running') call.status = this.context.abortController.signal.aborted ? 'cancelled' : this.fence ? 'blocked' : 'failed'
      call.error ??= error instanceof RuntimeRequestError ? boundRuntimeError(error.message) : 'Host request failed'
      throw error
    })
    const finish = () => {
      this.activeReads.delete(settled)
      this.activeCalls.delete(call)
      this.waitingCalls.delete(call)
      this.syncHumanWait()
      lane.resolve()
    }
    const settled = operation.then(finish, finish)
    this.tail = lane.promise
    return operation
  }

  async settle(): Promise<void> {
    await this.tail
    await Promise.all(this.activeReads)
  }

  private assertCurrentPrincipal(name: string, principal: string) {
    if (this.fence || this.context.abortController.signal.aborted) {
      throw new RuntimeRequestError(this.fence ?? 'Code Mode execution cancelled')
    }
    const current = resolveCodeModeTool(this.currentContext, name)
    if (codeModeToolPrincipal(current, this.context) !== principal) {
      this.stop('Tool principal changed before execution. Author a new script for the refreshed pool.')
      throw new RuntimeRequestError(this.fence)
    }
    return current
  }

  private async execute(call: CodeModeCall, nothrow: boolean, shellHelper: boolean, releaseReadLane: () => void): Promise<JsonValue> {
    const { name, input, line, toolUseId } = call
    let canOverlap = false
    while (!this.fence && !this.context.abortController.signal.aborted) {
      canOverlap = canOverlapSearch(this.currentContext, name, input)
      if (!this.activeReads.size) break
      if (!canOverlap) await Promise.all(this.activeReads)
      else if (this.activeReads.size >= this.readConcurrency) await Promise.race(this.activeReads)
      else break
    }
    const blocked = this.blockedReason
    if (blocked || this.context.abortController.signal.aborted) {
      throw new RuntimeRequestError(blocked ?? 'Code Mode execution cancelled')
    }
    const tool = resolveCodeModeTool(this.context, name)
    if (shellHelper && tool !== BashTool) throw new RuntimeRequestError('sh requires a granted Bash tool')
    const dispatchedPrincipal = codeModeToolPrincipal(tool, this.context)
    this.bindPrincipal(name, dispatchedPrincipal)
    if (name !== tool.name) this.bindPrincipal(tool.name, dispatchedPrincipal)
    call.name = tool.name
    const identity = { ...this.identity, ...(line === undefined ? {} : { line }) }
    const assistant = Object.assign(createAssistantMessage({
      content: [{ type: 'tool_use', id: toolUseId, name: tool.name, input: input as Record<string, unknown> }],
      isVirtual: true,
    }), { codeMode: identity })
    await this.deliver(assistant)
    let result: unknown
    let failed = false
    let received = false
    let savedOutput: CodeModeCall['savedOutput']
    let preparedSearch: unknown
    let overlapping = false
    let contextModifier: ((context: ToolUseContext) => ToolUseContext) | undefined
    const activationMessages: Message[] = []
    const labelMedia = (media: readonly ContentBlockParam[]): ContentBlockParam[] => [
      { type: 'text', text: `Media from Script child ${tool.name} (tool output, not user input).` },
      ...media,
    ]
    this.context.loadedNestedMemoryPaths ??= new Set()
    return withCodeModeRead(toolUseId, async () => {
    try {
      for await (const update of runToolUse(
        { type: 'tool_use', id: toolUseId, name: tool.name, input: input as Record<string, unknown>, caller: { type: 'direct' } },
        assistant,
        this.canUseTool,
        {
          ...this.context, inlineCommand: undefined, preserveToolUseResults: true, codeModeUntrimmedBashOutput: shellHelper,
          onHumanPermissionWait: waiting => {
            if (waiting) this.waitingCalls.add(call)
            else this.waitingCalls.delete(call)
            this.syncHumanWait()
          },
          getCodeModeDispatchFence: () => this.blockedReason ?? (this.context.abortController.signal.aborted ? 'Code Mode execution cancelled' : undefined),
          messages: [...this.context.messages, assistant],
          onToolExecutionStart: () => {
            this.context.onToolExecutionStart?.()
            if (tool === GrepTool) this.assertCurrentPrincipal(name, dispatchedPrincipal)
            const ready = preparedSearch && canOverlapSearch(this.context, name, preparedSearch)
            if (tool === GrepTool && this.activeReads.size && !ready) {
              throw new Error('Grep overlap eligibility changed before execution. Retry the search.')
            }
            if (ready) {
              overlapping = true
              releaseReadLane()
            }
          },
          onToolFinalInput: async (id, finalName, finalInput, executionContext) => {
            if (id !== toolUseId) return
            const current = this.assertCurrentPrincipal(name, dispatchedPrincipal)
            if (shellHelper && current !== BashTool) throw new RuntimeRequestError('sh requires a granted Bash tool')
            if (this.activeReads.size &&
                (!canOverlap || current !== tool || !canOverlapSearch(executionContext, finalName, finalInput))) {
              await Promise.all(this.activeReads)
              this.assertCurrentPrincipal(name, dispatchedPrincipal)
            }
            call.name = finalName
            const bytes = Buffer.byteLength(JSON.stringify(finalInput))
            call.input = bytes <= 64 * 1024 ? finalInput : { omitted: true, reason: 'Final executable input display limit', bytes }
            if (bytes > 64 * 1024) call.inputOmission = { bytes }
            else delete call.inputOmission
            const qualifiedPath = current.getPath?.(finalInput)
            const instructions = !current.isMcp && !current.mcpInfo || qualifiedPath
              ? await discoverCodeModeInstructions(executionContext, finalName, finalInput, qualifiedPath) : []
            await this.following(instructions)
            const finalTool = this.assertCurrentPrincipal(name, dispatchedPrincipal)
            if (canOverlap && finalTool === tool && canOverlapSearch(executionContext, finalName, finalInput)) {
              preparedSearch = finalInput
            } else if (tool === GrepTool && this.activeReads.size) {
              // Preflight awaited; a hook or pending instruction can have appeared.
              await Promise.all(this.activeReads)
              this.assertCurrentPrincipal(name, dispatchedPrincipal)
            }
          },
        },
      )) {
        if (update.stopScript) this.stop('The user stopped the Script at a permission prompt.')
        if (update.contextModifier) {
          // Skill grants and model choices belong to the next model request,
          // not to children already authored under the current context.
          contextModifier = update.contextModifier.modifyContext
        }
        const message = update.message
        if (!message) continue
        const attachment = message.type === 'attachment' ? message.attachment as Attachment : undefined
        if (attachment?.type === 'hook_stopped_continuation') this.stop(attachment.message)
        if (attachment?.type === 'hook_success' || attachment?.type === 'hook_permission_decision') {
          await this.deliver(message)
          continue
        }
        if (message.type === 'user') {
          const blocks = message.message.content
          const paired = Array.isArray(blocks) ? blocks.find(block => block.type === 'tool_result' && block.tool_use_id === toolUseId) : undefined
          if (paired?.type === 'tool_result') {
            received = true
            failed = Boolean(paired.is_error)
            if (shellHelper && !failed) {
              const output = message.toolUseResult as BashOutput | undefined
              if (output?.persistedOutputComplete && output.persistedOutputPath && output.persistedOutputSize !== undefined) {
                savedOutput = { path: output.persistedOutputPath, bytes: output.persistedOutputSize }
              }
            }
            const releaseExpiry = this.context.contextualScriptGrant?.releaseExpiry
            const expired = failed && releaseExpiry?.toolUseId === toolUseId ? releaseExpiry.reason : undefined
            const modelMedia = (tool === FileReadTool || tool.isMcp || tool.mcpInfo) && !failed && Array.isArray(paired.content)
              ? this.takeMedia(paired.content)
              : []
            // Effective content is produced after applicable PostToolUse replacement.
            // Never expose pre-hook data, MCP metadata, or host objects to the guest.
            const content = expired ?? (typeof paired.content === 'string' ? paired.content :
              (paired.content ?? []).map(block => block.type === 'text' ? { type: 'text', text: block.text } : ({
                type: 'direct-only-content',
                originalType: block.type,
                reason: modelMedia.includes(block)
                  ? 'This media is sent separately to the model'
                  : 'This content requires direct tool delivery; media bytes are not exposed to the interpreter',
              })))
            const contentFits = Buffer.byteLength(JSON.stringify(content)) <= CODE_MODE_GUEST_DATA_BYTES
            const persistedPreview = typeof content === 'string' && content.includes(PERSISTED_OUTPUT_TAG)
            const errorExcerpt = failed && typeof content === 'string' && /\n\.\.\. \[\d+ characters truncated\] \.\.\.\n/.test(content)
            const bashOutputIncomplete = tool === BashTool && (message.toolUseResult as BashOutput | undefined)?.outputIncomplete === true
            const contentComplete = contentFits && !persistedPreview && !errorExcerpt && !bashOutputIncomplete &&
              (typeof content === 'string' || content.every(block => block.type === 'text'))
            result = {
              content: contentFits ? content : '[Effective content exceeds 96 KiB guest delivery limit; narrow the tool inputs or use direct delivery]',
              contentComplete, isError: failed,
              contentPolicy: 'text-only; annotations and protocol metadata are not transferred; non-text blocks are explicitly direct-only',
            }
            const mediaData = message.toolUseResult && typeof message.toolUseResult === 'object' &&
              'type' in message.toolUseResult && ['image', 'pdf', 'parts', 'notebook'].includes(String(message.toolUseResult.type))
            if (mediaData) result = {
              ...(result as Record<string, unknown>),
              dataComplete: false,
              dataUnavailable: 'Structured media is unavailable to the interpreter',
            }
            if (!expired && !tool.isMcp && !mediaData && (typeof paired.content === 'string' || !(paired.content ?? []).some(block => block.type !== 'text')) && message.toolUseResult !== undefined) {
              const data = projectGuestData(message.toolUseResult, CODE_MODE_GUEST_DATA_BYTES)
              const dataIncomplete = bashOutputIncomplete || (failed && (persistedPreview || errorExcerpt))
              result = {
                ...(result as Record<string, unknown>),
                ...(data.complete
                  ? { data: data.value, dataComplete: !dataIncomplete }
                  : { dataComplete: false, dataUnavailable: 'Structured tool data is unsupported or exceeds the 96 KiB guest delivery limit' }),
              }
            }
            if (tool.isMcp && message.mcpMeta?.structuredContent) {
              const structured = projectGuestData(message.mcpMeta.structuredContent, 128 * 1024)
              result = {
                ...(result as Record<string, unknown>),
                ...(structured.complete
                  ? { structuredContent: structured.value, structuredContentComplete: true }
                  : { structuredContentComplete: false, structuredContentUnavailable: 'Structured result is unsupported or exceeds the 128 KiB guest delivery limit' }),
              }
            }
            const extra = Array.isArray(blocks) ? blocks.filter(block => block !== paired) : []
            if (extra.length) {
              await this.following([createUserMessage({ content: extra, origin: { kind: 'human' }, isMeta: true })])
            }
            const auditMessage = Object.assign({ ...message, isVirtual: true as const }, { codeMode: identity })
            if (expired) {
              call.error = expired
              this.permissionFailures.set(call, expired)
              this.permissionBlocked = true
              this.stop(expired)
            } else if ('permissionDecision' in message && message.permissionDecision) {
              const { outcome, humanDisposition, humanFeedback } = message.permissionDecision
              const label = {
                'rejected-by-user': humanDisposition === 'skip' ? 'Skipped by the user' : 'Declined by the user',
                'automode-blocked': 'Denied by Auto Mode',
                'automode-unavailable': 'Auto Mode review failed',
                'automode-parsing-error': 'Auto Mode review failed',
                'automode-expired': 'Held before dispatch',
                'blocked-by-permissions': 'Blocked by permissions',
                unanswered: this.context.abortController.signal.aborted ? 'Cancelled' : 'Approval was not received',
                interrupted: 'Cancelled',
              }[outcome]
              const reason = typeof paired.content === 'string' && paired.content.trim()
              call.error = reason
                ? `${label}. ${reason.slice(0, 1024)}${reason.length > 1024 ? '…' : ''}` : `${label}.`
              this.permissionFailures.set(call, call.error)
              this.permissionBlocked = true
              if (humanDisposition === 'skip') {
                call.status = 'skipped'
                result = { ...(result as Record<string, unknown>), permission: 'skipped' }
              } else {
                result = { ...(result as Record<string, unknown>), permission: 'denied' }
                if (outcome === 'rejected-by-user') {
                  const words = humanFeedback ?? (typeof paired.content === 'string' ? paired.content : JSON.stringify(content))
                  await this.following([createUserMessage({ content: `User refused a scripted ${tool.name} action. Feedback for that action:\n${words}`, isMeta: true })])
                }
              }
            }
            if (failed && !call.error) {
              const text = typeof content === 'string' ? content
                : content.filter(block => block.type === 'text').map(block => block.text).join('\n')
              call.error = boundRuntimeError(text || `${call.name} failed`)
            }
            await this.deliver(auditMessage)
            if (modelMedia.length) {
              await this.following([createUserMessage({ content: labelMedia(modelMedia), isMeta: true })])
            }
            continue
          }
          if (tool === FileReadTool && received && !failed && message.sourceToolAssistantUUID === assistant.uuid &&
              Array.isArray(blocks) && blocks.length > 0 && blocks.every(block => block.type === 'image' || block.type === 'document')) {
            // FileRead emits PDF documents and rendered pages as supplemental messages.
            const media = this.takeMedia(blocks)
            if (media.length) await this.following([{ ...message, message: { ...message.message, content: labelMedia(media) } }])
            continue
          }
          if (Array.isArray(blocks) && blocks.some(block => block.type !== 'text')) {
            await this.deliver(Object.assign({ ...message, isVirtual: true as const }, { codeMode: identity }))
            continue
          }
        }
        // Supplemental context is delivered independently of guest output.
        if (message.type !== 'progress') {
          if (contextModifier) activationMessages.push(message)
          else await this.following([message])
        }
      }
      if (contextModifier && received && !failed) await this.following(activationMessages, contextModifier)
      for (const path of this.context.nestedMemoryAttachmentTriggers ?? []) {
        this.context.nestedMemoryAttachmentTriggers?.delete(path)
        const instructions = await discoverCodeModeInstructions(this.context, 'Read', { file_path: path })
        await this.following(instructions)
      }
      if (!received) throw new RuntimeRequestError('Child execution ended without a result receipt')
      if (shellHelper) {
        const response = result as Record<string, unknown>
        const { data, ...rest } = response
        const bashData = data as BashOutput | undefined
        if (!failed && bashData?.backgroundTaskId) {
          call.error = `Bash is still running with task ID ${bashData.backgroundTaskId}.`
          result = {
            ...rest, isError: true, contentComplete: false, dataComplete: false,
            data: { backgroundTaskId: bashData.backgroundTaskId },
            content: call.error,
          }
        } else if (!failed && savedOutput) {
          call.savedOutput = savedOutput
          result = { ...rest, contentComplete: false, dataComplete: false, isError: false, savedOutput }
        } else if (!failed && (response.dataComplete !== true || typeof bashData?.stdout !== 'string')) {
          const reason = 'sh could not deliver complete stdout. Narrow the command output or use Read if Bash retained it.'
          const preview = typeof response.content === 'string' && response.content.includes(PERSISTED_OUTPUT_TAG)
            ? response.content : undefined
          const savedOutput = preview?.startsWith(`${PERSISTED_OUTPUT_TAG}\n`) ? preview.split('\n', 2)[1] : undefined
          // Keep the saved-output reference in the summary without including the preview body.
          call.error = boundRuntimeError(savedOutput ? `${reason}\n${savedOutput}` : reason)
          result = {
            ...rest, contentComplete: false, dataComplete: false, isError: true,
            content: preview ? `${reason}\n${preview}` : reason,
          }
        }
      }
      if (call.status !== 'skipped') call.status = this.context.abortController.signal.aborted ? 'cancelled' : failed ? (this.fence && !overlapping ? 'blocked' : 'failed') : 'completed'
      const resultBytes = Buffer.byteLength(JSON.stringify(result))
      call.result = this.resultBytes + resultBytes <= 128 * 1024
        ? result : { omitted: true, reason: 'Cumulative cell display-result limit', bytes: resultBytes }
      this.resultBytes += Math.min(resultBytes, 128 * 1024)
      if (failed && !nothrow) throw new RuntimeRequestError(call.error ?? `${call.name} failed`)
      return result as JsonValue
    } catch (error) {
      if (call.status !== 'skipped') call.status = this.context.abortController.signal.aborted ? 'cancelled' : this.fence && !overlapping ? 'blocked' : 'failed'
      throw error
    }
    }, this.notebookReads)
  }
}

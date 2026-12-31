import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { findToolByName, type Tool, type ToolUseContext } from '../../Tool.js'
import type { Message, UserMessage } from '../../types/message.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { runToolUse, withholdsScriptChildOutput } from '../../services/tools/toolExecution.js'
import { FileReadTool, type Output as ReadOutput } from '../FileReadTool/FileReadTool.js'
import type { FileEditOutput } from '../FileEditTool/types.js'
import { FileEditTool } from '../FileEditTool/FileEditTool.js'
import { FileWriteTool, getCodeModeWriteBytes, type Output as WriteOutput } from '../FileWriteTool/FileWriteTool.js'
import { FilePatchTool } from '../FilePatchTool/FilePatchTool.js'
import { parseFilePatch } from '../FilePatchTool/parser.js'
import { FilePatchError } from '../FilePatchTool/types.js'
import { NotebookEditTool } from '../NotebookEditTool/NotebookEditTool.js'
import {
  resolveCodeModeTool, codeModeToolPrincipal, captureCodeModeToolPrincipals, describeCodeModeTool,
  searchCodeModeTools, MAX_CODE_MODE_TOOL_NAME_CHARS, describeCodeModeNamedTool,
  listCodeModeNamedTools, searchCodeModeNamedTools, resolveCodeModeNamedTool,
} from './codeModeTools.js'
import { CHILD_INPUT_BYTES, RuntimeRequestError, boundRuntimeError, encode, type JsonValue, type RuntimeNamedToolUpdate } from './runtime/protocol.js'
import { BashTool, type Out as BashOutput } from '../BashTool/BashTool.js'
import { TaskOutputTool, previewShellTaskOutputForScript } from '../TaskOutputTool/TaskOutputTool.js'
import { getScriptShellOutcome, isScriptShellOutputWithheld, type ScriptShellOutcome } from '../BashTool/shellOutcome.js'
import { projectShellResult, type ShellSpillStore } from './codeModeShellResult.js'
import { captureCodeModePermissionPolicy } from './codeModeAdmission.js'
import type { ShellHelper } from './codeModeShell.js'
import { isToolResultContentEmpty, PERSISTED_OUTPUT_TAG } from '../../utils/toolResultStorage.js'
import { withCodeModeRead, type FileStateCache } from '../../utils/fileStateCache.js'
import { discoverCodeModeInstructions } from './codeModeInstructions.js'
import type { Attachment } from '../../utils/attachments.js'
import { canOverlapCodeModeRead } from './codeModeConcurrency.js'
import { GlobTool } from '../GlobTool/GlobTool.js'
import { GrepTool } from '../GrepTool/GrepTool.js'
import { CODE_MODE_GUEST_DATA_BYTES, getScriptToolConcurrency, REPL_TOOL_NAME } from './constants.js'
import { expandPath } from '../../utils/path.js'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { getCwd } from '../../utils/cwd.js'
import { bindToolActivity, recordToolActivity, recordToolOutput } from '../../app-runtime/toolActivity.js'
import { hasScriptOutputHooks } from '../../utils/hooks.js'
import type { PDFPageFailure, PDFPageImageOutcome } from '../../utils/pdf.js'
import { codeModeCapabilities } from './codeModeCapabilities.js'
import {
  assertUnambiguousCodeModeFilePath, readCodeModeFileText, checkCodeModeFileFinalInput,
  withCodeModeFileRead, withCodeModeEditGuard, codeModeEditOutcome, codeModeWriteOutcome, type FileHelper,
  withCodeModePatchEditGuard, codeModePatchEditOutcome, CodeModeEditReceiptWithheldError,
} from './codeModeFiles.js'

type MediaBlock = Extract<ContentBlockParam, { type: 'image' | 'document' }>
const INPUT_DISPLAY_BYTES = 64 * 1024
const CELL_INPUT_DISPLAY_BYTES = 128 * 1024
// The child-call cap bounds routine arguments even after the larger display budget is spent.
const SMALL_INPUT_DISPLAY_BYTES = 1024
const DISPLAY_PATH_BYTES = 4 * 1024

// Named reads can succeed without returning the file's binary payload.
// Keep ordinary native metadata, never base64 or temporary renderer paths.
function mediaMetadata(tool: Tool, output: unknown) {
  if (tool === BashTool && (output as BashOutput | undefined)?.isImage) return { isImage: true }
  if (tool !== FileReadTool) return undefined
  const read = output as ReadOutput | undefined
  switch (read?.type) {
    case 'image': {
      const { type, originalSize, dimensions } = read.file
      return { type: read.type, file: { type, originalSize, ...(dimensions === undefined ? {} : { dimensions }) } }
    }
    case 'pdf': return { type: read.type, file: { filePath: read.file.filePath, originalSize: read.file.originalSize } }
    case 'parts': return { type: read.type, file: { filePath: read.file.filePath, originalSize: read.file.originalSize, count: read.file.count } }
  }
}

function checkScriptPaths(tool: Tool, input: unknown): void {
  if (!input || typeof input !== 'object') return
  if (tool === FileReadTool || tool === FileEditTool || tool === FileWriteTool) {
    if ('file_path' in input && typeof input.file_path === 'string') assertUnambiguousCodeModeFilePath(input.file_path)
  } else if (tool === NotebookEditTool) {
    if ('notebook_path' in input && typeof input.notebook_path === 'string') assertUnambiguousCodeModeFilePath(input.notebook_path)
  } else if (tool === GlobTool || tool === GrepTool) {
    if ('path' in input && typeof input.path === 'string' && input.path !== '') assertUnambiguousCodeModeFilePath(input.path, true)
  } else if (tool === FilePatchTool) {
    if ('input' in input && typeof input.input === 'string') {
      try { parseFilePatch(input.input, assertUnambiguousCodeModeFilePath) }
      catch (error) {
        // The native tool owns ordinary patch format errors.
        if (!(error instanceof FilePatchError)) throw error
      }
    } else if ('ops' in input && Array.isArray(input.ops)) {
      for (const op of input.ops) if (op && typeof op === 'object') {
        if (typeof op.path === 'string') assertUnambiguousCodeModeFilePath(op.path)
        if (op.type === 'update' && typeof op.moveTo === 'string') assertUnambiguousCodeModeFilePath(op.moveTo)
      }
    }
  }
}

// The transcript and its file actions are rooted in the workspace. Keep
// relative tool arguments intact for execution, but pin a different cwd to
// the child evidence. A later cd must not reinterpret an earlier file link.
function fileInputForTranscript(tool: Tool, input: Record<string, unknown>, cwd: string): Record<string, unknown> {
  const key = tool === FileReadTool || tool === FileWriteTool || tool === FileEditTool
    ? 'file_path' : tool === NotebookEditTool ? 'notebook_path' : undefined
  if (!key || !input || cwd === getOriginalCwd()) return input
  const path = input[key]
  return typeof path === 'string' && path && !isAbsolute(path) ? { ...input, [key]: expandPath(path, cwd) } : input
}

export type CodeModeCall = {
  toolUseId: string
  name: string
  input: unknown
  inputOmission?: { bytes: number }
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'blocked' | 'skipped'
  started?: boolean
  line?: number
  result?: unknown
  error?: string
  savedOutput?: { path: string; bytes: number }
  outcomeUnknown?: true
}
// Native success data can echo the entire file or replacement. Preserve the
// actual published target and outcome, even when that echo cannot be sent.
function fileMutationSummary(tool: Tool, published: unknown, toolUseId: string) {
  if (!published || typeof published !== 'object') return
  if (tool === FileWriteTool) {
    const write = published as WriteOutput
    const bytesWritten = getCodeModeWriteBytes(write)
    if (bytesWritten === undefined) return
    return {
      data: { type: write.type, filePath: write.filePath, bytesWritten, outputIncomplete: true },
      content: FileWriteTool.mapToolResultToToolResultBlockParam(write, toolUseId).content,
      patch: write.structuredPatch,
    }
  }
  if (tool === FileEditTool) {
    const edit = published as FileEditOutput
    return {
      data: { filePath: edit.filePath, replaceAll: edit.replaceAll, userModified: edit.userModified,
        ...(edit.noChange && { noChange: true }), outputIncomplete: true },
      content: FileEditTool.mapToolResultToToolResultBlockParam(edit, toolUseId).content,
      patch: edit.structuredPatch,
    }
  }
}

function omittedInput(input: unknown, bytes: number): Record<string, unknown> {
  const display: Record<string, unknown> = { omitted: true, reason: 'Final executable input display limit', bytes }
  if (input && typeof input === 'object') {
    for (const key of ['file_path', 'notebook_path', 'path'] as const) {
      const value = (input as Record<string, unknown>)[key]
      if (typeof value === 'string' && Buffer.byteLength(JSON.stringify(value)) <= DISPLAY_PATH_BYTES) {
        display[key] = value
        break
      }
    }
  }
  return display
}

export type CodeModeIdentity = { cellId: string; generation: string; line?: number }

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
  private readonly executing = new Set<string>()
  private failureSnapshot?: ReadonlySet<string>
  private readonly waitingCalls = new Set<CodeModeCall>()
  private readonly readConcurrency = getScriptToolConcurrency()
  // Only carry shell activity out of the worker callback. Rebinding the
  // entire tool runner would also change legacy Auto Mode review events.
  private readonly shellStarted = bindToolActivity((id: string) => recordToolActivity(id, 'executing'))
  private readonly shellProgress = bindToolActivity(recordToolOutput)
  private readonly preparing = new Set<AbortController>()
  private readonly cancelledBeforeStart = new Error('Cancelled before tool execution after an uncaught Script error')
  private uncaughtFailure = false
  private fence?: string
  private inputDisplayBytes = 0
  private resultBytes = 0
  private readonly mediaSlots = { image: 8, document: 4 }
  readonly mediaOmitted = { image: 0, document: 0 }
  private readonly principals: Map<string, string>
  private readonly namedPrincipals = new Map<string, string>()
  permissionBlocked = false
  inputLimitReached = false
  readonly calls: CodeModeCall[] = []
  readonly media: UserMessage[] = []
  readonly imagePagesFailed: PDFPageFailure[] = []
  readonly shellNotices: string[] = []
  readonly refusals = new Map<string, number>()

  recordRefusal(count: number, reason: string): void {
    this.refusals.set(reason, (this.refusals.get(reason) ?? 0) + count)
  }

  private recordCallInput(call: CodeModeCall, input: unknown, bytes = Buffer.byteLength(JSON.stringify(input))): void {
    if (bytes <= SMALL_INPUT_DISPLAY_BYTES ||
        (bytes <= INPUT_DISPLAY_BYTES && this.inputDisplayBytes + bytes <= CELL_INPUT_DISPLAY_BYTES)) {
      if (bytes > SMALL_INPUT_DISPLAY_BYTES) this.inputDisplayBytes += bytes
      call.input = input
      delete call.inputOmission
    } else {
      call.input = omittedInput(input, bytes)
      call.inputOmission = { bytes }
    }
  }

  get pendingAtFailure(): ReadonlySet<string> | undefined { return this.failureSnapshot }

  failCell(): void {
    // Keep the instant of failure separate from final settlement. A queued
    // request or an unanswered permission prompt has not begun execution.
    this.failureSnapshot ??= new Set(this.executing)
    this.uncaughtFailure = true
    this.stop(this.cancelledBeforeStart.message)
    for (const controller of this.preparing) controller.abort(this.cancelledBeforeStart)
  }
  readonly permissionFailures = new Map<CodeModeCall, string>()
  // Process settlement is not successful completion for the review history.
  readonly settledShellFailures = new WeakSet<CodeModeCall>()

  constructor(
    private context: ToolUseContext,
    private readonly canUseTool: CanUseToolFn,
    private readonly identity: CodeModeIdentity,
    private readonly deliver: (message: Message) => Promise<void>,
    private readonly following: (messages: readonly Message[], modify?: (context: ToolUseContext) => ToolUseContext) => Promise<void>,
    principals: ReadonlyMap<string, string> = captureCodeModeToolPrincipals(context.options.tools, context),
    private readonly notebookReads?: FileStateCache,
    private readonly shellSpills?: ShellSpillStore,
  ) { this.principals = new Map(principals) }

  get hasHumanWait(): boolean { return this.waitingCalls.size > 0 }

  private syncHumanWait(): void {
    this.context.onHumanPermissionWait?.(this.activeCalls.size > 0 && this.activeCalls.size === this.waitingCalls.size)
  }

  stop(reason: string): void { this.fence ??= reason }
  get blockedReason(): string | undefined {
    if (this.fence) return this.fence
    // A replacement session may have saved the receipt a queued child was
    // waiting for. That completes the save, but leaves the old turn retired.
    if (!this.context.agentId && this.context.codeModeReceiptOwner?.isCurrent() === false) {
      this.stop('Script stopped because the transcript owner changed.')
      return this.fence
    }
    const grant = this.context.contextualScriptGrant
    const refusal = grant?.releaseExpiry?.reason ?? grant?.releaseRefusal ?? grant?.granted?.stopReason(this.context)
    if (refusal) {
      this.permissionBlocked = true
      this.stop(refusal)
    }
    return this.fence
  }
  get helpers() {
    const context = this.currentContext
    return codeModeCapabilities(context.options.tools, context.getAppState().toolPermissionContext)
  }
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

  namedTools() {
    const context = this.currentContext
    return listCodeModeNamedTools(context, tool => {
      const principal = codeModeToolPrincipal(tool, context)
      const captured = this.principals.get(tool.name)
      if (captured !== undefined && captured !== principal) return false
      this.bindPrincipal(tool.name, principal)
      this.namedPrincipals.set(tool.name, principal)
    }).map(entry => entry.mcp ? { ...entry, principal: this.namedPrincipals.get(entry.name) } : entry)
  }

  private updateNamedTools(source: ToolUseContext, names: readonly string[], publish: (update: RuntimeNamedToolUpdate) => void) {
    const live = this.currentContext
    const selected = new Set(names)
    const current = new Map<string, string>()
    const visible = listCodeModeNamedTools(live, tool => {
      if (!selected.has(tool.name) && !this.namedPrincipals.has(tool.name)) return false
      current.set(tool.name, codeModeToolPrincipal(tool, live))
    })
    const remove = [...this.namedPrincipals].flatMap(([name, principal]) => current.get(name) === principal ? [] : [name])
    const add = visible.flatMap(entry => {
      if (!selected.has(entry.name)) return []
      const original = resolveCodeModeNamedTool(source, entry.name)
      const principal = current.get(entry.name)!
      if (!original || codeModeToolPrincipal(original, source) !== principal) return []
      this.bindPrincipal(entry.name, principal)
      return [entry.mcp ? { ...entry, principal } : entry]
    })
    for (const name of remove) this.namedPrincipals.delete(name)
    for (const entry of add) this.namedPrincipals.set(entry.name, current.get(entry.name)!)
    publish({ add, remove })
    return new Set(add.map(entry => entry.name))
  }

  async namedDescribe(name: string, publish: (update: RuntimeNamedToolUpdate) => void) {
    const context = this.currentContext
    const result = await describeCodeModeNamedTool(context, name)
    const available = this.updateNamedTools(context, 'name' in result ? [result.name] : [], publish)
    if ('name' in result && !available.has(result.name)) return { error: 'Tool is not available in the current executable pool.' }
    return result
  }

  async namedSearch(query: string, max: number | undefined, publish: (update: RuntimeNamedToolUpdate) => void) {
    const context = this.currentContext
    const result = await searchCodeModeNamedTools(context, query, max)
    const available = this.updateNamedTools(context, Array.isArray(result) ? result.map(tool => tool.name) : [], publish)
    return Array.isArray(result) ? result.filter(entry => available.has(entry.name)) : result
  }

  /**
   * Prepare children in submission order. Only a known read that has passed the
   * normal effect boundary can release the lane early; everything else drains
   * those reads before running. No StreamingToolExecutor sibling-abort policy.
   */
  call(name: string, input: unknown, line?: number, nothrow = false, shellHelper: ShellHelper | false = false, fileHelper?: FileHelper): Promise<JsonValue> {
    const refuse = (reason: string) => {
      this.recordRefusal(1, reason)
      return Promise.reject<JsonValue>(new RuntimeRequestError(reason))
    }
    if (this.uncaughtFailure) return refuse(this.fence!)
    if (!name || name.length > MAX_CODE_MODE_TOOL_NAME_CHARS) return refuse('Tool name exceeds the isolated bridge limit')
    if (this.calls.length >= 256) {
      this.inputLimitReached = true
      this.stop('Code Mode child-call limit reached')
      return refuse(this.fence!)
    }
    const inputBytes = Buffer.byteLength(JSON.stringify(input))
    if (inputBytes > CHILD_INPUT_BYTES) {
      return refuse(`Serialized child tool input is ${inputBytes} bytes. The per-call limit is 2 MiB (${CHILD_INPUT_BYTES} bytes).`)
    }
    const call: CodeModeCall = { toolUseId: `code_${randomUUID()}`, name, input: {}, status: 'running', started: false, ...(line === undefined ? {} : { line }) }
    this.recordCallInput(call, input, inputBytes)
    this.calls.push(call)
    const lane = Promise.withResolvers<void>()
    const operation = this.tail.then(() => {
      this.activeCalls.add(call)
      this.syncHumanWait()
      return this.execute(call, input, nothrow, shellHelper, () => {
        this.activeReads.add(settled)
        lane.resolve()
      }, fileHelper)
    }).catch(error => {
      if (call.status === 'running') call.status = this.uncaughtFailure || this.context.abortController.signal.aborted ? 'cancelled' : this.fence ? 'blocked' : 'failed'
      call.error ??= error instanceof RuntimeRequestError ? boundRuntimeError(error.message) : 'Host request failed'
      throw error
    })
    const finish = () => {
      this.activeReads.delete(settled)
      this.executing.delete(call.toolUseId)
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

  private async execute(call: CodeModeCall, input: unknown, nothrow: boolean, shellHelper: ShellHelper | false, releaseReadLane: () => void, fileHelper?: FileHelper): Promise<JsonValue> {
    const { name, line, toolUseId } = call
    let canOverlap = false
    while (!this.fence && !this.context.abortController.signal.aborted) {
      canOverlap = canOverlapCodeModeRead(this.currentContext, name, input, shellHelper)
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
    const fileTool = fileHelper?.kind === 'file' ? FileReadTool : fileHelper?.kind === 'edit' ? FileEditTool
      : fileHelper?.kind === 'patchEdit' ? FilePatchTool
      : fileHelper?.kind === 'write' ? FileWriteTool : undefined
    const checkFileHelperTool = (candidate: typeof tool) => {
      if (fileHelper?.kind === 'patchEdit' && !this.helpers.patchEdit) {
        throw new RuntimeRequestError('Read and apply_patch must remain granted for this edit.')
      }
      if (fileTool && candidate !== fileTool) {
        throw new RuntimeRequestError(`${fileHelper?.kind}() requires a granted ${fileTool.name} tool.`)
      }
    }
    checkFileHelperTool(tool)
    checkScriptPaths(tool, input)
    const requestedFilePath = fileHelper?.kind === 'file' ? expandPath((input as { file_path: string }).file_path) : undefined
    const dispatchedPrincipal = codeModeToolPrincipal(tool, this.context)
    this.bindPrincipal(name, dispatchedPrincipal)
    if (name !== tool.name) this.bindPrincipal(tool.name, dispatchedPrincipal)
    call.name = tool.name
    const childCwd = getCwd()
    const recordedInput = fileInputForTranscript(tool, input as Record<string, unknown>, childCwd)
    if (recordedInput !== input) this.recordCallInput(call, recordedInput)
    const identity = { ...this.identity, ...(line === undefined ? {} : { line }) }
    const toolUse = { type: 'tool_use' as const, id: toolUseId, name: tool.name, input: recordedInput }
    const assistant = createAssistantMessage({ content: [toolUse], codeMode: identity })
    // Keep the authored tool arguments in the private execution message.
    await this.deliver(call.input === recordedInput ? assistant : {
      ...assistant, message: { ...assistant.message, content: [{ ...toolUse, input: call.input }] },
    })
    let result: unknown
    let fileOutput: unknown
    let failed = false
    let received = false
    let shellOutput: BashOutput | undefined
    let shellFailure: ScriptShellOutcome | undefined
    let shellPolicy: (() => boolean) | undefined
    let shellWithheld = false
    let withheld = false
    const childMedia: UserMessage[] = []
    // Reserve only what fits before buffering supplemental messages. A late
    // hook veto releases this child's slots and discards its omission counts.
    const reserved = { image: 0, document: 0 }
    const omitted = { image: 0, document: 0 }
    const takeMedia = <Block extends { type: string }>(blocks: readonly Block[]) =>
      blocks.filter((block): block is Block & MediaBlock => {
        const { type } = block
        if (type !== 'image' && type !== 'document') return false
        if (!this.mediaSlots[type]) { omitted[type]++; return false }
        this.mediaSlots[type]--
        reserved[type]++
        return true
      })
    let pdfPages: { filePath: string; pages: PDFPageImageOutcome[] } | undefined
    let deliveredPages = 0
    let canStartConcurrentRead: (() => boolean) | undefined
    let concurrentRead = false
    let started = false
    let contextModifier: ((context: ToolUseContext) => ToolUseContext) | undefined
    const activationMessages: Message[] = []
    const labelMedia = (media: readonly ContentBlockParam[]): ContentBlockParam[] => [
      { type: 'text', text: `Media from Script child ${tool.name} (tool output, not user input).` },
      ...media,
    ]
    this.context.loadedNestedMemoryPaths ??= new Set()
    const childController = new AbortController()
    const parentSignal = this.context.abortController.signal
    const abortChild = () => childController.abort(parentSignal.reason)
    let cancelReadDrain: (() => void) | undefined
    const interruptCell = () => {
      cancelReadDrain?.()
      if (childController.signal.reason !== this.cancelledBeforeStart && !parentSignal.aborted) {
        this.context.abortController.abort(childController.signal.reason)
      }
    }
    childController.signal.addEventListener('abort', interruptCell, { once: true })
    parentSignal.addEventListener('abort', abortChild, { once: true })
    if (parentSignal.aborted) abortChild()
    this.preparing.add(childController)
    if (this.uncaughtFailure) childController.abort(this.cancelledBeforeStart)
    const executeChild = async () => {
    try {
      for await (const update of runToolUse(
        { type: 'tool_use', id: toolUseId, name: tool.name, input: input as Record<string, unknown>, caller: { type: 'direct' } },
        assistant,
        this.canUseTool,
        {
          ...this.context, abortController: childController, inlineCommand: undefined, preserveToolUseResults: true, codeModeUntrimmedBashOutput: !!shellHelper,
          codeModeWaitForShellTimeout: !!shellHelper && shellHelper.dollar,
          codeModeShellHelper: shellHelper || undefined,
          codeModeReadOverlaps: () => concurrentRead,
          preventCodeModeCwdChanges: () => concurrentRead || (!!shellHelper && shellHelper.scopedCwd),
          isCodeModeConcurrentRead: () => {
            // Use the same live lane decision for both queues. Start publishes
            // it only after the executor admits the child.
            concurrentRead = canStartConcurrentRead?.() ?? false
            return concurrentRead
          },
          drainCodeModeReads: () => {
            if (!this.activeReads.size || childController.signal.aborted) return
            const aborted = Promise.withResolvers<void>()
            cancelReadDrain = aborted.resolve
            return Promise.race([Promise.all(this.activeReads), aborted.promise]).then(() => {
              cancelReadDrain = undefined
            })
          },
          onCodeModePDFPages: tool === FileReadTool ? (filePath, pages) => { pdfPages = { filePath, pages } } : undefined,
          onHumanPermissionWait: waiting => {
            if (waiting) this.waitingCalls.add(call)
            else this.waitingCalls.delete(call)
            this.syncHumanWait()
          },
          getCodeModeDispatchFence: () => this.blockedReason ?? (this.context.abortController.signal.aborted ? 'Code Mode execution cancelled' : undefined),
          messages: [...this.context.messages, assistant],
          onToolExecutionStart: () => {
            checkFileHelperTool(this.assertCurrentPrincipal(name, dispatchedPrincipal))
            if (shellHelper && shellHelper.dollar && this.shellSpills) {
              // A retained reader is a continuation of this authorized result.
              // Capture the policy at execution, not when the command completes.
              shellPolicy = captureCodeModePermissionPolicy({ getAppState: this.context.getAppState })
            }
            this.context.onToolExecutionStart?.()
            started = call.started = true
            this.executing.add(toolUseId)
            if (tool === BashTool && !this.context.agentId) this.shellStarted(toolUseId)
            this.preparing.delete(childController)
            if (concurrentRead) {
              releaseReadLane()
            }
          },
          onToolFinalInput: async (id, finalName, finalInput, executionContext, waitForExclusive) => {
            if (id !== toolUseId) return
            const drain = async () => {
              let drained = false
              if (this.activeReads.size) {
                drained = true
                await Promise.all(this.activeReads)
              }
              const exclusive = waitForExclusive?.()
              if (exclusive) {
                drained = true
                await exclusive
              }
              if (this.activeReads.size) {
                drained = true
                await Promise.all(this.activeReads)
              }
              if (drained && !executionContext.abortController.signal.aborted) {
                this.assertCurrentPrincipal(name, dispatchedPrincipal)
              }
            }
            const current = this.assertCurrentPrincipal(name, dispatchedPrincipal)
            if (shellHelper && current !== BashTool) throw new RuntimeRequestError('sh requires a granted Bash tool')
            checkFileHelperTool(current)
            checkScriptPaths(current, finalInput)
            checkCodeModeFileFinalInput(fileHelper, input, finalInput)
            if (requestedFilePath !== undefined &&
                (typeof finalInput.file_path !== 'string' || expandPath(finalInput.file_path) !== requestedFilePath)) {
              throw new RuntimeRequestError('Read input changed to a different path before execution.')
            }
            if (!canOverlap || current !== tool || !canOverlapCodeModeRead(executionContext, finalName, finalInput)) {
              await drain()
              if (executionContext.abortController.signal.aborted) return
            }
            call.name = finalName
            const finalDisplayInput = fileInputForTranscript(current, finalInput, childCwd)
            if (!isDeepStrictEqual(finalDisplayInput, recordedInput)) this.recordCallInput(call, finalDisplayInput)
            const qualifiedPath = current.getPath?.(finalInput)
            const instructions = !current.isMcp && !current.mcpInfo || qualifiedPath
              ? await discoverCodeModeInstructions(executionContext, finalName, finalInput, qualifiedPath) : []
            if (instructions.length) {
              await drain()
              if (executionContext.abortController.signal.aborted) return
            }
            await this.following(instructions)
            const finalTool = this.assertCurrentPrincipal(name, dispatchedPrincipal)
            if (canOverlap && !instructions.length && finalTool === tool && canOverlapCodeModeRead(executionContext, finalName, finalInput)) {
              canStartConcurrentRead = () => findToolByName(this.currentContext.options.tools, name) === tool &&
                canOverlapCodeModeRead(executionContext, finalName, finalInput)
            } else {
              // Preflight awaited; a hook, instruction, or cross-cell reader can have appeared.
              await drain()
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
        // Child results can precede the PostToolUse attachments. Keep all
        // interpreter paths and supplemental media behind the same decision.
        if (withholdsScriptChildOutput(message)) withheld = true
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
            this.executing.delete(toolUseId)
            failed = Boolean(paired.is_error)
            const published = message.toolUseResult
            const mutation = failed ? undefined : fileMutationSummary(tool, published, toolUseId)
            shellOutput = undefined
            if (shellHelper) {
              shellWithheld ||= isScriptShellOutputWithheld(message)
              shellFailure = failed ? getScriptShellOutcome(message) : undefined
            }
            if (fileHelper) fileOutput = message.toolUseResult
            const releaseExpiry = this.context.contextualScriptGrant?.releaseExpiry
            const expired = failed && releaseExpiry?.toolUseId === toolUseId ? releaseExpiry.reason : undefined
            const modelMedia = (tool === FileReadTool || tool === BashTool || tool.isMcp || tool.mcpInfo) && !failed && Array.isArray(paired.content)
              ? takeMedia(paired.content)
              : []
            // Effective content is produced after applicable PostToolUse replacement.
            // Never expose pre-hook data, MCP metadata, or host objects to the guest.
            const content = expired ?? (typeof paired.content === 'string' ? paired.content :
              (paired.content ?? []).map(block => block.type === 'text' ? { type: 'text', text: block.text } : ({
                type: 'direct-only-content',
                originalType: block.type,
                reason: modelMedia.some(media => media === block)
                  ? 'This media is eligible for separate delivery after Script output review'
                  : 'This content requires direct tool delivery; media bytes are not exposed to the interpreter',
              })))
            const contentFits = Buffer.byteLength(JSON.stringify(content)) <= CODE_MODE_GUEST_DATA_BYTES
            if (shellHelper && !failed && contentFits) {
              const output = message.toolUseResult as BashOutput | undefined
              if (typeof output?.stdout === 'string' && typeof output.stderr === 'string') {
                const mapped = BashTool.mapToolResultToToolResultBlockParam(output, toolUseId).content
                // The executor supplies a marker for a legitimate empty result.
                // Otherwise require the effective content to authorize this projection.
                const effective = isToolResultContentEmpty(mapped) ? `(${BashTool.name} completed with no output)` : mapped
                if (typeof effective === 'string' ? paired.content === effective
                  : output.isImage && Array.isArray(effective) && isDeepStrictEqual(paired.content, effective)) {
                  shellOutput = output
                }
              }
            }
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
            const mediaData = (tool === BashTool && (message.toolUseResult as BashOutput | undefined)?.isImage) ||
              (message.toolUseResult && typeof message.toolUseResult === 'object' && 'type' in message.toolUseResult &&
                ['image', 'pdf', 'parts', 'notebook'].includes(String(message.toolUseResult.type)))
            if (mediaData) {
              const metadata = failed ? undefined : mediaMetadata(tool, message.toolUseResult)
              result = {
                ...(result as Record<string, unknown>),
                ...(metadata && { media: metadata }),
                dataComplete: false,
                dataUnavailable: 'Structured media is unavailable to the interpreter',
              }
            }
            if (!expired && !tool.isMcp && !mediaData && (typeof paired.content === 'string' || !(paired.content ?? []).some(block => block.type !== 'text')) && message.toolUseResult !== undefined) {
              const data = projectGuestData(message.toolUseResult, CODE_MODE_GUEST_DATA_BYTES)
              const dataIncomplete = bashOutputIncomplete || (failed && (persistedPreview || errorExcerpt))
              const verifiedMutation = mutation && paired.content === mutation.content ? mutation.data : undefined
              const shellTaskPreview = !failed && !data.complete && tool === TaskOutputTool
                ? projectGuestData(previewShellTaskOutputForScript(message.toolUseResult), CODE_MODE_GUEST_DATA_BYTES).value
                : undefined
              result = {
                ...(result as Record<string, unknown>),
                ...(data.complete
                  ? { data: data.value, dataComplete: !dataIncomplete }
                  : { dataComplete: false,
                    ...(shellTaskPreview ? { data: shellTaskPreview } : verifiedMutation ? { data: verifiedMutation } : {}),
                    dataUnavailable: shellTaskPreview
                      ? 'Full task output exceeds the 96 KiB guest delivery limit; this receipt contains a preview.'
                      : 'Structured tool data is unsupported or exceeds the 96 KiB guest delivery limit' }),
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
            if (mutation && (call.inputOmission || Buffer.byteLength(JSON.stringify(published)) > INPUT_DISPLAY_BYTES)) {
              const structuredPatch = Buffer.byteLength(JSON.stringify(mutation.patch)) <= INPUT_DISPLAY_BYTES
                ? mutation.patch : undefined
              auditMessage.toolUseResult = { ...mutation.data, ...(structuredPatch && { structuredPatch }) }
            }
            if (childCwd !== getOriginalCwd() && (tool === FileEditTool || tool === FileWriteTool) &&
                published && typeof published === 'object' && 'filePath' in published &&
                typeof published.filePath === 'string' && !isAbsolute(published.filePath)) {
              auditMessage.toolUseResult = {
                ...(auditMessage.toolUseResult as object), filePath: expandPath(published.filePath, childCwd),
              }
            }
            if (expired) {
              // A contextual release can still refuse synchronously before tool.call.
              started = call.started = false
              call.error = expired
              this.permissionFailures.set(call, expired)
              this.permissionBlocked = true
              this.stop(expired)
            } else if (!started && this.uncaughtFailure && childController.signal.aborted) {
              call.error = this.fence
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
              childMedia.push(createUserMessage({ content: labelMedia(modelMedia), isMeta: true }))
            }
            continue
          }
          if (tool === FileReadTool && received && !failed && message.sourceToolAssistantUUID === assistant.uuid &&
              Array.isArray(blocks) && blocks.length > 0 && blocks.every(block => block.type === 'image' || block.type === 'document')) {
            // FileRead emits PDF documents and rendered pages as supplemental messages.
            const media = takeMedia(blocks)
            if (pdfPages) deliveredPages += media.length
            if (media.length) childMedia.push({ ...message, message: { ...message.message, content: labelMedia(media) } })
            continue
          }
          if (Array.isArray(blocks) && blocks.some(block => block.type !== 'text')) {
            await this.deliver(Object.assign({ ...message, isVirtual: true as const }, { codeMode: identity }))
            continue
          }
        }
        if (message.type === 'progress') {
          // Use the transient, throttled desktop channel only. Progress never
          // becomes an audit result, a guest value or model context.
          const data = message.data
          if (tool === BashTool && !this.context.agentId && !childController.signal.aborted &&
              data && typeof data === 'object' && 'type' in data && data.type === 'bash_progress' &&
              'output' in data && typeof data.output === 'string' &&
              'totalLines' in data && typeof data.totalLines === 'number' &&
              !hasScriptOutputHooks(this.context, tool.name, REPL_TOOL_NAME)) {
            const full = 'fullOutput' in data && typeof data.fullOutput === 'string' ? data.fullOutput : ''
            const timeout = 'timeoutMs' in data && typeof data.timeoutMs === 'number' ? data.timeoutMs : undefined
            this.shellProgress(toolUseId, full || data.output, data.totalLines, timeout)
          }
          continue
        }
        // Supplemental context is delivered independently of guest output.
        if (contextModifier) activationMessages.push(message)
        else await this.following([message])
      }
      if (contextModifier && received && !failed) await this.following(activationMessages, contextModifier)
      for (const path of this.context.nestedMemoryAttachmentTriggers ?? []) {
        this.context.nestedMemoryAttachmentTriggers?.delete(path)
        const instructions = await discoverCodeModeInstructions(this.context, 'Read', { file_path: path })
        await this.following(instructions)
      }
      if (!received) throw new RuntimeRequestError(started
        ? 'Child started without a final result receipt. Its effects are unknown.' : 'Child execution ended before starting')
      let shellGuest: JsonValue | undefined
      if (withheld || shellWithheld) {
        this.mediaSlots.image += reserved.image
        this.mediaSlots.document += reserved.document
      } else {
        // Rendered pages have a more useful per-page diagnostic below.
        if (!pdfPages) this.mediaOmitted.image += omitted.image
        this.mediaOmitted.document += omitted.document
        this.media.push(...childMedia)
        if (pdfPages && !failed) {
          for (const { page, error } of pdfPages.pages) {
            if (!error && deliveredPages > 0) { deliveredPages--; continue }
            this.imagePagesFailed.push({
              filePath: pdfPages.filePath, page,
              error: error || 'Script image limit reached. Request this page in another Script.',
            })
          }
        }
      }
      if (shellHelper) {
        const projected = await projectShellResult(
          call, shellHelper, result as Record<string, JsonValue>, shellOutput, shellFailure,
          withheld || shellWithheld, childController.signal, this.shellSpills, shellPolicy, this.identity.cellId,
        )
        if (started && failed && shellFailure && shellFailure.exitCode !== null &&
            !shellFailure.running && !shellFailure.interrupted && !withheld && !shellWithheld && !childController.signal.aborted) {
          this.settledShellFailures.add(call)
        }
        result = projected.receipt
        shellGuest = projected.guest
        if (projected.notice) this.shellNotices.push(`Bash${line ? ' at line ' + line : ''}: ${projected.notice}`)
      } else if (withheld) {
        call.error = `${call.name} output was withheld by a tool hook.`
        result = { isError: true, content: call.error, contentComplete: false, dataComplete: false }
      }
      if (call.status !== 'skipped') {
        call.status = !failed ? 'completed' : !started && this.uncaughtFailure ? 'cancelled'
          : childController.signal.aborted ? 'cancelled' : this.fence && !started ? 'blocked' : 'failed'
      }
      const resultBytes = Buffer.byteLength(JSON.stringify(result))
      call.result = this.resultBytes + resultBytes <= 128 * 1024
        ? result : { omitted: true, reason: 'Cumulative cell display-result limit', bytes: resultBytes }
      this.resultBytes += Math.min(resultBytes, 128 * 1024)
      if (withheld && !failed && (fileHelper?.kind === 'edit' || fileHelper?.kind === 'patchEdit')) {
        throw new CodeModeEditReceiptWithheldError(call.error!)
      }
      if ((failed || withheld) && !nothrow) throw new RuntimeRequestError(call.error ?? `${call.name} failed`)
      if (!failed && fileHelper) {
        if (fileHelper.kind === 'file') return readCodeModeFileText(requestedFilePath!, fileOutput, fileHelper.operation)
        if (fileHelper.kind === 'write') return codeModeWriteOutcome(fileOutput)
        if (fileHelper.kind === 'patchEdit') return codeModePatchEditOutcome(fileOutput, result as JsonValue, fileHelper.guard)
        return codeModeEditOutcome(fileOutput, result as JsonValue)
      }
      return shellGuest ?? result as JsonValue
    } catch (error) {
      if (call.status === 'running') {
        call.status = childController.signal.aborted ? 'cancelled' : this.fence && !started ? 'blocked' : 'failed'
        if (started && !received) {
          call.outcomeUnknown = true
          call.error = 'Child started without a final result receipt. Its effects are unknown.'
        }
      }
      throw error
    }
    }
    return withCodeModeRead(toolUseId, () =>
      withCodeModeFileRead(toolUseId, fileHelper?.kind === 'file' ? fileHelper.operation : undefined, () =>
        withCodeModeEditGuard(toolUseId, fileHelper?.kind === 'edit' ? fileHelper.guard ?? true : undefined, () =>
          withCodeModePatchEditGuard(toolUseId, fileHelper?.kind === 'patchEdit' ? fileHelper.guard : undefined, executeChild))),
    this.notebookReads).finally(() => {
      this.preparing.delete(childController)
      parentSignal.removeEventListener('abort', abortChild)
      childController.signal.removeEventListener('abort', interruptCell)
    })
  }
}

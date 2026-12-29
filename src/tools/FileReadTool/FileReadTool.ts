import type { Base64ImageSource } from '@anthropic-ai/sdk/resources/index.mjs'
import { constants as fsConstants } from 'node:fs'
import { readdir, readFile as readFileAsync } from 'fs/promises'
import * as path from 'path'
import { posix, win32 } from 'path'
import { z } from 'zod/v4'
import { getSdkBetas } from '../../bootstrap/state.js'
import {
  PDF_AT_MENTION_INLINE_THRESHOLD,
  PDF_EXTRACT_SIZE_THRESHOLD,
  PDF_MAX_PAGES_PER_READ,
} from '../../constants/apiLimits.js'
import { hasBinaryExtension } from '../../constants/files.js'
import { memoryFreshnessNote } from '../../memdir/memoryAge.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { logEvent } from '../../services/analytics/index.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  getFileExtensionForAnalytics,
} from '../../services/analytics/metadata.js'
import {
  countTokensWithAPI,
  roughTokenCountEstimationForFileType,
} from '../../services/tokenEstimation.js'
import {
  activateConditionalSkillsForPaths,
  addSkillDirectories,
  discoverSkillDirsForPaths,
} from '../../skills/loadSkillsDir.js'
import type { ToolUseContext } from '../../Tool.js'
import { buildTool, type ToolDef } from '../../Tool.js'
import { resolveContextWindowPolicy } from '../../utils/contextWindowPolicy.js'
import { getCwd } from '../../utils/cwd.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from '../../utils/envUtils.js'
import { getErrnoCode, isENOENT } from '../../utils/errors.js'
import {
  addLineNumbers,
  fileIdentitiesEqual,
} from '../../utils/file.js'
import { formatMissingPathResult, suggestMissingPath } from '../../utils/missingPathSuggestions.js'
import {
  CODE_MODE_NATIVE_BATCH_BYTES,
  CODE_MODE_PATCH_BATCH_BYTES,
  codeModeBatchReadLimitMessage,
  createFileStateCacheWithSizeLimit,
  getCodeModeNotebookReads,
  getCodeModeFileRead,
  isCodeModeRead,
  recordCodeModeFileReadSource,
} from '../../utils/fileStateCache.js'
import { logFileOperation } from '../../utils/fileOperationAnalytics.js'
import { formatFileSize } from '../../utils/format.js'
import { getFsImplementation } from '../../utils/fsOperations.js'
import {
  bindPreparedFileInput,
  getPreparedFileRead,
  prepareFileRead,
  preparedFileIdentity,
  type PreparedFileRead,
} from '../../utils/fileAuthorization.js'
import {
  compressImageBufferWithTokenLimit,
  createImageMetadataText,
  detectImageFormatFromBuffer,
  type ImageDimensions,
  ImageResizeError,
  ImageTokenBudgetError,
  maybeResizeAndDownsampleImageBuffer,
  prepareImageBufferForModel,
} from '../../utils/imageResizer.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { logError } from '../../utils/log.js'
import { isAutoMemFile } from '../../utils/memoryFileDetection.js'
import { createUserMessage } from '../../utils/messages.js'
import {
  mapNotebookCellsToToolResult,
  readNotebook,
} from '../../utils/notebook.js'
import type { APIProvider } from '../../utils/model/providers.js'
import { expandPath } from '../../utils/path.js'
import { HELPER_TEXT_BYTES } from '../REPLTool/runtime/protocol.js'
import { extractPDFPages, getPDFPageCount, readPDF, readPDFPageImages } from '../../utils/pdf.js'
import {
  isPDFExtension,
  isPDFSupported,
  parsePDFPageRange,
} from '../../utils/pdfUtils.js'
import {
  checkReadableInternalPath,
  checkReadPermissionForTool,
  matchingRuleForInput,
  pathInAllowedWorkingPath,
  checkWritePermissionForTool,
} from '../../utils/permissions/filesystem.js'
import type { PermissionDecision } from '../../utils/permissions/PermissionResult.js'
import {
  getAskRuleForTool,
  getDenyRuleForTool,
} from '../../utils/permissions/permissions.js'
import { matchWildcardPattern } from '../../utils/permissions/shellRuleMatching.js'
import { FileTooLargeError, readFileInRange } from '../../utils/readFileInRange.js'
import {
  createPrivateTempFile,
  removePrivateTempFile,
} from '../../utils/privateTemp.js'
import { semanticNumber } from '../../utils/semanticNumber.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { BASH_TOOL_NAME } from '../BashTool/toolName.js'
import { getDefaultFileReadingLimits } from './limits.js'
import { getTextReadBudget, measureTextReadTokens } from './textReadBudget.js'
import {
  DESCRIPTION,
  FILE_READ_TOOL_NAME,
  FILE_UNCHANGED_STUB,
  LINE_FORMAT_INSTRUCTION,
  MAX_LINES_TO_READ,
  OFFSET_INSTRUCTION_DEFAULT,
  OFFSET_INSTRUCTION_TARGETED,
  renderPromptTemplate,
} from './prompt.js'
import {
  getToolUseSummary,
  renderToolResultMessage,
  renderToolUseErrorMessage,
  renderToolUseMessage,
  renderToolUseTag,
  userFacingName,
} from './UI.js'

// Device files that would hang the process: infinite output or blocking input.
// Checked by path only (no I/O). Safe devices like /dev/null are intentionally omitted.
const BLOCKED_DEVICE_PATHS = new Set([
  // Infinite output — never reach EOF
  '/dev/zero',
  '/dev/random',
  '/dev/urandom',
  '/dev/full',
  // Blocks waiting for input
  '/dev/stdin',
  '/dev/tty',
  '/dev/console',
  // Nonsensical to read
  '/dev/stdout',
  '/dev/stderr',
  // fd aliases for stdin/stdout/stderr
  '/dev/fd/0',
  '/dev/fd/1',
  '/dev/fd/2',
])

type FileReadDeliveryOptions = {
  userMentioned?: boolean
  requireContents?: boolean
  restoreExistingFile?: boolean
}

const fileReadDeliveryOptions = new WeakMap<object, FileReadDeliveryOptions>()

function isBlockedDevicePath(filePath: string): boolean {
  if (BLOCKED_DEVICE_PATHS.has(filePath)) return true
  // /proc/self/fd/0-2 and /proc/<pid>/fd/0-2 are Linux aliases for stdio
  if (
    filePath.startsWith('/proc/') &&
    (filePath.endsWith('/fd/0') ||
      filePath.endsWith('/fd/1') ||
      filePath.endsWith('/fd/2'))
  )
    return true
  return false
}

function checkReadPermissionForBoundPath(
  input: Input,
  canonicalInput: Record<string, unknown>,
  filePath: string,
  permissions: ReturnType<ToolUseContext['getAppState']>['toolPermissionContext'],
  originalDecision: Extract<PermissionDecision, { behavior: 'allow' }>,
  allowUserMentionedOutsideWorkingDirs = false,
): PermissionDecision {
  const denyRule = matchingRuleForInput(filePath, permissions, 'read', 'deny')
  if (denyRule) {
    return {
      behavior: 'deny',
      message: `Permission to read ${input.file_path} has been denied.`,
      decisionReason: { type: 'rule', rule: denyRule },
    }
  }
  const askRule = matchingRuleForInput(filePath, permissions, 'read', 'ask')
  if (askRule) {
    return {
      behavior: 'ask',
      message: `Claude requested permissions to read from ${input.file_path}, but you haven't granted it yet.`,
      decisionReason: { type: 'rule', rule: askRule },
    }
  }
  const editDecision = checkWritePermissionForTool(
    FileReadTool,
    { ...input, file_path: filePath },
    permissions,
    [filePath],
  )
  if (editDecision.behavior === 'allow') {
    return { ...editDecision, updatedInput: canonicalInput }
  }
  if (pathInAllowedWorkingPath(filePath, permissions, [filePath])) {
    return { ...originalDecision, updatedInput: canonicalInput }
  }
  const internalRead = checkReadableInternalPath(filePath, input)
  if (internalRead.behavior === 'allow') {
    return { ...internalRead, updatedInput: canonicalInput }
  }
  if (internalRead.behavior !== 'passthrough') return internalRead
  const allowRule = matchingRuleForInput(filePath, permissions, 'read', 'allow')
  if (allowRule) {
    return {
      behavior: 'allow',
      updatedInput: canonicalInput,
      decisionReason: { type: 'rule', rule: allowRule },
    }
  }
  if (allowUserMentionedOutsideWorkingDirs) {
    return { ...originalDecision, updatedInput: canonicalInput }
  }
  return {
    behavior: 'ask',
    message: `Claude requested permissions to read from ${input.file_path}, but you haven't granted it yet.`,
    decisionReason: originalDecision.decisionReason,
  }
}

export function checkApprovedUncReadTarget(
  input: Input,
  canonicalInput: Record<string, unknown>,
  originalPath: string,
  actualPath: string,
  permissions: ReturnType<ToolUseContext['getAppState']>['toolPermissionContext'],
): PermissionDecision {
  const originalDecision = checkReadPermissionForTool(FileReadTool, input, permissions)
  const denyRule =
    getDenyRuleForTool(permissions, FileReadTool) ??
    matchingRuleForInput(actualPath, permissions, 'read', 'deny')
  if (denyRule) {
    return {
      behavior: 'deny',
      message: `Permission to read ${input.file_path} has been denied.`,
      decisionReason: { type: 'rule', rule: denyRule },
    }
  }
  if (originalDecision.behavior === 'deny') return originalDecision
  const approvedOriginal: Extract<PermissionDecision, { behavior: 'allow' }> = {
    behavior: 'allow',
    updatedInput: canonicalInput,
    decisionReason: originalDecision.decisionReason,
  }
  // Execution already authorized this request. Repeating its ask would erase
  // a one-time approval; only a different resolved route needs a new grant.
  if (
    win32.normalize(originalPath).toLowerCase() ===
    win32.normalize(actualPath).toLowerCase()
  ) {
    return approvedOriginal
  }
  return checkReadPermissionForBoundPath(
    input,
    canonicalInput,
    actualPath,
    permissions,
    approvedOriginal,
  )
}

// Narrow no-break space (U+202F) used by some macOS versions in screenshot filenames
const THIN_SPACE = String.fromCharCode(8239)

/**
 * Resolves macOS screenshot paths that may have different space characters.
 * macOS uses either regular space or thin space (U+202F) before AM/PM in screenshot
 * filenames depending on the macOS version. This function tries the alternate space
 * character if the file doesn't exist with the given path.
 *
 * @param filePath - The normalized file path to resolve
 * @returns The path to the actual file on disk (may differ in space character)
 */
/**
 * For macOS screenshot paths with AM/PM, the space before AM/PM may be a
 * regular space or a thin space depending on the macOS version.  Returns
 * the alternate path to try if the original doesn't exist, or undefined.
 */
function getAlternateScreenshotPath(filePath: string): string | undefined {
  const filename = path.basename(filePath)
  const amPmPattern = /^(.+)([ \u202F])(AM|PM)(\.png)$/
  const match = filename.match(amPmPattern)
  if (!match) return undefined

  const currentSpace = match[2]
  const alternateSpace = currentSpace === ' ' ? THIN_SPACE : ' '
  return filePath.replace(
    `${currentSpace}${match[3]}${match[4]}`,
    `${alternateSpace}${match[3]}${match[4]}`,
  )
}

// File read listeners - allows other services to be notified when files are read
type FileReadListener = (filePath: string, content: string) => void
const fileReadListeners: FileReadListener[] = []

export function registerFileReadListener(
  listener: FileReadListener,
): () => void {
  fileReadListeners.push(listener)
  return () => {
    const i = fileReadListeners.indexOf(listener)
    if (i >= 0) fileReadListeners.splice(i, 1)
  }
}

function publishReadBookkeeping(context: ToolUseContext, publish: () => void): void {
  if (context.deferReadBookkeeping) context.deferReadBookkeeping(publish)
  else publish()
}

export class MaxFileReadTokenExceededError extends Error {
  constructor(
    public tokenCount: number,
    public maxTokens: number,
    /**
     * Line range of the attempted read. Present for text reads, absent for
     * notebooks (cells, not lines). Lets the message name a concrete retry
     * instead of leaving the model to guess a limit and fail again.
     */
    range?: { startLine: number; totalLines: number; suggestedLimit: number },
  ) {
    super(
      `File content (${tokenCount} tokens) exceeds maximum allowed tokens (${maxTokens}). ` +
        (range
          ? `The file has ${range.totalLines} lines. Retry with offset ${range.startLine} and limit ${range.suggestedLimit}, then continue from where that ends.`
          : 'Use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.'),
    )
    this.name = 'MaxFileReadTokenExceededError'
  }
}

// Common image extensions
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])

/**
 * Detects if a file path is a session-related file for analytics logging.
 * Only matches files within the Claude config directory (e.g., ~/.claude).
 * Returns the type of session file or null if not a session file.
 */
function detectSessionFileType(
  filePath: string,
): 'session_memory' | 'session_transcript' | null {
  const configDir = getClaudeConfigHomeDir()

  // Only match files within the Claude config directory
  if (!filePath.startsWith(configDir)) {
    return null
  }

  // Normalize path to use forward slashes for consistent matching across platforms
  const normalizedPath = filePath.split(win32.sep).join(posix.sep)

  // Session memory files: ~/.claude/session-memory/*.md (including summary.md)
  if (
    normalizedPath.includes('/session-memory/') &&
    normalizedPath.endsWith('.md')
  ) {
    return 'session_memory'
  }

  // Session JSONL transcript files: ~/.claude/projects/*/*.jsonl
  if (
    normalizedPath.includes('/projects/') &&
    normalizedPath.endsWith('.jsonl')
  ) {
    return 'session_transcript'
  }

  return null
}

const inputSchema = lazySchema(() =>
  z.strictObject({
    file_path: z.string().describe('The absolute path to the file to read'),
    offset: semanticNumber(z.number().int().nonnegative().optional()).describe(
      'The line number to start reading from. Provide it when you already know which part of the file you need',
    ),
    limit: semanticNumber(z.number().int().positive().optional()).describe(
      'The number of lines to read, starting at offset. Provide it when you already know how much of the file you need.',
    ),
    pages: z
      .string()
      .optional()
      .describe(
        `Page range for PDF files (e.g., "1-5", "3", "10-20"). Only applicable to PDF files. Maximum ${PDF_MAX_PAGES_PER_READ} pages per request.`,
      ),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

export type Input = z.infer<InputSchema>

const outputSchema = lazySchema(() => {
  // Define the media types supported for images
  const imageMediaTypes = z.enum([
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
  ])

  return z.discriminatedUnion('type', [
    z.object({ type: z.literal('file_exists'), requestedPath: z.string() }),
    z.object({
      type: z.literal('not_found'),
      requestedPath: z.string(),
      suggestions: z.array(z.string()),
    }),
    z.object({
      type: z.literal('text'),
      file: z.object({
        filePath: z.string().describe('The path to the file that was read'),
        content: z.string().describe('The content of the file'),
        numLines: z
          .number()
          .describe('Number of lines in the returned content'),
        startLine: z.number().describe('The starting line number'),
        totalLines: z.number().describe('Total number of lines in the file'),
        functionResolution: z
          .object({
            requestedPath: z.string(),
            symbol: z.string(),
            endLine: z.number(),
          })
          .optional(),
      }),
    }),
    z.object({
      type: z.literal('image'),
      file: z.object({
        base64: z.string().describe('Base64-encoded image data'),
        type: imageMediaTypes.describe('The MIME type of the image'),
        originalSize: z.number().describe('Original file size in bytes'),
        dimensions: z
          .object({
            originalWidth: z
              .number()
              .optional()
              .describe('Original image width in pixels'),
            originalHeight: z
              .number()
              .optional()
              .describe('Original image height in pixels'),
            displayWidth: z
              .number()
              .optional()
              .describe('Displayed image width in pixels (after resizing)'),
            displayHeight: z
              .number()
              .optional()
              .describe('Displayed image height in pixels (after resizing)'),
          })
          .optional()
          .describe('Image dimension info for coordinate mapping'),
      }),
    }),
    z.object({
      type: z.literal('notebook'),
      file: z.object({
        filePath: z.string().describe('The path to the notebook file'),
        cells: z.array(z.any()).describe('Array of notebook cells'),
      }),
    }),
    z.object({
      type: z.literal('pdf'),
      file: z.object({
        filePath: z.string().describe('The path to the PDF file'),
        base64: z.string().describe('Base64-encoded PDF data'),
        originalSize: z.number().describe('Original file size in bytes'),
      }),
    }),
    z.object({
      type: z.literal('parts'),
      file: z.object({
        filePath: z.string().describe('The path to the PDF file'),
        originalSize: z.number().describe('Original file size in bytes'),
        count: z.number().describe('Number of pages extracted'),
        outputDir: z
          .string()
          .describe('Directory containing extracted page images'),
      }),
    }),
    z.object({
      type: z.literal('file_unchanged'),
      file: z.object({
        filePath: z.string().describe('The path to the file'),
      }),
    }),
  ])
})
type OutputSchema = ReturnType<typeof outputSchema>

export type Output = z.infer<OutputSchema>

export const FileReadTool = buildTool({
  name: FILE_READ_TOOL_NAME,
  searchHint: 'read files, images, PDFs, notebooks',
  // Output is bounded by the format-aware rendered token budget below.
  // Persisting to a file the model reads back with Read is circular — never
  // persist.
  maxResultSizeChars: Infinity,
  strict: true,
  async description() {
    return DESCRIPTION
  },
  async prompt(options?: { provider?: APIProvider }) {
    const limits = getDefaultFileReadingLimits()
    const maxSizeInstruction = limits.includeMaxSizeInPrompt
      ? `. Files larger than ${formatFileSize(limits.maxSizeBytes)} will return an error; use offset and limit for larger files`
      : ''
    const offsetInstruction = limits.targetedRangeNudge
      ? OFFSET_INSTRUCTION_TARGETED
      : OFFSET_INSTRUCTION_DEFAULT
    return renderPromptTemplate(
      pickLineFormatInstruction(),
      maxSizeInstruction,
      offsetInstruction,
      isPDFSupported(undefined, options?.provider),
    )
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  userFacingName,
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Reading ${summary}` : 'Reading file'
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },
  toAutoClassifierInput(input) {
    return input.file_path
  },
  isSearchOrReadCommand() {
    return { isSearch: false, isRead: true }
  },
  getPath({ file_path }): string {
    return file_path || getCwd()
  },
  backfillObservableInput(input) {
    // hooks.mdx documents file_path as absolute; expand so hook allowlists
    // can't be bypassed via ~ or relative paths.
    if (typeof input.file_path === 'string') {
      input.file_path = expandPath(input.file_path)
    }
  },
  async preparePermissionMatcher({ file_path }) {
    return pattern => matchWildcardPattern(pattern, file_path)
  },
  async checkPermissions(input, context): Promise<PermissionDecision> {
    const appState = context.getAppState()
    const prepared = getPreparedFileRead(context, FILE_READ_TOOL_NAME, input)
    const isUserMentionedRead =
      prepared !== undefined && fileReadDeliveryOptions.get(prepared)?.userMentioned
    if (isUserMentionedRead) {
      const denyRule = getDenyRuleForTool(
        appState.toolPermissionContext,
        FileReadTool,
      )
      if (denyRule) {
        return {
          behavior: 'deny',
          message: `Permission to use ${FILE_READ_TOOL_NAME} has been denied.`,
          decisionReason: { type: 'rule', rule: denyRule },
        }
      }
      const askRule = getAskRuleForTool(
        appState.toolPermissionContext,
        FileReadTool,
      )
      if (askRule) {
        return {
          behavior: 'ask',
          message: `Claude requested permissions to use ${FILE_READ_TOOL_NAME}, but you haven't granted it yet.`,
          decisionReason: { type: 'rule', rule: askRule },
        }
      }
    }
    const originalDecision = checkReadPermissionForTool(
      FileReadTool,
      input,
      appState.toolPermissionContext,
    )
    if (
      originalDecision.behavior !== 'allow' &&
      !(
        isUserMentionedRead &&
        originalDecision.behavior === 'ask' &&
        originalDecision.decisionReason?.type === 'workingDir'
      )
    ) {
      return originalDecision
    }
    if (!prepared) return originalDecision
    const approvedOriginal: Extract<PermissionDecision, { behavior: 'allow' }> =
      originalDecision.behavior === 'allow'
        ? originalDecision
        : {
            behavior: 'allow',
            updatedInput: input,
            decisionReason: originalDecision.decisionReason,
          }
    const canonicalInput =
      context.preparedExecution?.toolName === FILE_READ_TOOL_NAME
        ? context.preparedExecution.input
        : input
    const permissions = appState.toolPermissionContext
    const boundPaths = [
      ...new Set([
        prepared.canonicalPath,
        prepared.actualPath,
        ...(prepared.alternate?.capability
          ? [
              prepared.alternate.canonicalPath,
              prepared.alternate.actualPath,
            ]
          : []),
      ]),
    ]
    for (const boundPath of boundPaths) {
      const decision = checkReadPermissionForBoundPath(
        input,
        canonicalInput,
        boundPath,
        permissions,
        approvedOriginal,
        isUserMentionedRead,
      )
      if (decision.behavior !== 'allow') return decision
    }
    return { ...approvedOriginal, updatedInput: canonicalInput }
  },
  async prepareExecution(input) {
    const prepared = await prepareFileRead(input.file_path)
    const alternatePath = getAlternateScreenshotPath(prepared.originalPath)
    let alternate: Awaited<ReturnType<typeof prepareFileRead>> | undefined
    try {
      if (prepared.capability === undefined && alternatePath) {
        alternate = await prepareFileRead(alternatePath)
      }
    } catch (error) {
      await prepared.cleanup()
      throw error
    }
    if (alternate) {
      prepared.alternate = alternate
    }
    bindPreparedFileInput(prepared, input, value => inputSchema().parse(value))
    return {
      state: prepared,
      async cleanup() {
        await Promise.all([
          prepared.cleanup(),
          ...(alternate ? [alternate.cleanup()] : []),
        ])
      },
    }
  },
  renderToolUseMessage,
  renderToolUseTag,
  renderToolResultMessage,
  // UI.tsx:140 — ALL types render summary chrome only: "Read N lines",
  // "Read image (42KB)". Never the content itself. The model-facing
  // serialization (below) sends content + line prefixes; UI shows none of
  // it. Nothing to index. Caught by the render-fidelity test when this
  // initially claimed file.content.
  extractSearchText() {
    return ''
  },
  renderToolUseErrorMessage,
  async validateInput(input, toolUseContext: ToolUseContext) {
    const { file_path, pages } = input
    // Validate pages parameter (pure string parsing, no I/O)
    if (pages !== undefined) {
      const parsed = parsePDFPageRange(pages)
      if (!parsed) {
        return {
          result: false,
          message: `Invalid pages parameter: "${pages}". Use formats like "1-5", "3", or "10-20". Pages are 1-indexed.`,
          errorCode: 7,
        }
      }
      const rangeSize =
        parsed.lastPage === Infinity
          ? PDF_MAX_PAGES_PER_READ + 1
          : parsed.lastPage - parsed.firstPage + 1
      if (rangeSize > PDF_MAX_PAGES_PER_READ) {
        return {
          result: false,
          message: `Page range "${pages}" exceeds maximum of ${PDF_MAX_PAGES_PER_READ} pages per request. Please use a smaller range.`,
          errorCode: 8,
        }
      }
    }

    // Path expansion + deny rule check (no I/O)
    const fullFilePath = expandPath(file_path)

    const appState = toolUseContext.getAppState()
    const denyRule = matchingRuleForInput(
      fullFilePath,
      appState.toolPermissionContext,
      'read',
      'deny',
    )
    const prepared = getPreparedFileRead(
      toolUseContext,
      FILE_READ_TOOL_NAME,
      input,
    )
    if (
      prepared &&
      [
        prepared.canonicalPath,
        prepared.actualPath,
        ...(prepared.alternate?.capability
          ? [
              prepared.alternate.canonicalPath,
              prepared.alternate.actualPath,
            ]
          : []),
      ].some(
        actualPath =>
          matchingRuleForInput(
            actualPath,
            appState.toolPermissionContext,
            'read',
            'deny',
          ) !== null,
      )
    ) {
      return {
        result: false,
        message:
          'File is in a directory that is denied by your permission settings.',
        errorCode: 1,
      }
    }
    if (denyRule !== null) {
      return {
        result: false,
        message:
          'File is in a directory that is denied by your permission settings.',
        errorCode: 1,
      }
    }

    // SECURITY: UNC path check (no I/O) — defer filesystem operations
    // until after user grants permission to prevent NTLM credential leaks
    const isUncPath =
      fullFilePath.startsWith('\\\\') || fullFilePath.startsWith('//')
    if (isUncPath) {
      return { result: true }
    }

    // Binary extension check (string check on extension only, no I/O).
    // PDF, images, and SVG are excluded - this tool renders them natively.
    const ext = path.extname(fullFilePath).toLowerCase()
    if (
      getCodeModeFileRead(toolUseContext.toolUseId)?.op !== 'exists' &&
      hasBinaryExtension(fullFilePath) &&
      !isPDFExtension(ext) &&
      !IMAGE_EXTENSIONS.has(ext.slice(1))
    ) {
      return {
        result: false,
        message: `This tool cannot read binary files. The file appears to be a binary ${ext} file. Please use appropriate tools for binary file analysis.`,
        errorCode: 4,
      }
    }

    // Block specific device files that would hang (infinite output or blocking input).
    // This is a path-based check with no I/O — safe special files like /dev/null are allowed.
    if (isBlockedDevicePath(fullFilePath)) {
      return {
        result: false,
        message: `Cannot read '${file_path}': this device file would block or produce infinite output.`,
        errorCode: 9,
      }
    }

    return { result: true }
  },
  async call(
    input,
    context,
    _canUseTool?,
    parentMessage?,
  ) {
    // A guest has not received any prior model Read. Keep its delivery and
    // bookkeeping invocation-local, without erasing the model's proven view.
    if (isCodeModeRead(context.toolUseId)) {
      context = {
        ...context,
        readFileState: createFileStateCacheWithSizeLimit(
          context.readFileState.max,
          context.readFileState.maxSize,
        ),
      }
      parentMessage = undefined
    }
    const { file_path, offset = 1, limit = undefined, pages } = input
    const prepared = getPreparedFileRead(
      context,
      FILE_READ_TOOL_NAME,
      input,
    )
    if (!prepared) {
      throw new Error('FileRead requires a prepared filesystem capability')
    }
    const { readFileState, fileReadingLimits } = context
    const delivery = fileReadDeliveryOptions.get(prepared)

    const defaults = getDefaultFileReadingLimits()
    const maxSizeBytes =
      fileReadingLimits?.maxSizeBytes ?? defaults.maxSizeBytes
    const maxTokens = fileReadingLimits?.maxTokens ?? defaults.maxTokens

    // Telemetry: track when callers override default read limits.
    // Only fires on override (low volume) — event count = override frequency.
    if (fileReadingLimits !== undefined) {
      logEvent('tengu_file_read_limits_override', {
        hasMaxTokens: fileReadingLimits.maxTokens !== undefined,
        hasMaxSizeBytes: fileReadingLimits.maxSizeBytes !== undefined,
      })
    }

    const ext = path.extname(file_path).toLowerCase().slice(1)
    // Use expandPath for consistent path normalization with FileEditTool/FileWriteTool
    // (especially handles whitespace trimming and Windows path separators)
    const fullFilePath = expandPath(file_path)

    // Dedup: if we've already read this exact range and the file hasn't
    // changed on disk, return a stub instead of re-sending the full content.
    // The earlier Read tool_result is still in context — two full copies
    // waste cache_creation tokens on every subsequent turn. BQ proxy shows
    // ~18% of Read calls are same-file collisions (up to 2.64% of fleet
    // cache_creation). Only applies to text/notebook reads — images/PDFs
    // aren't cached in readFileState so won't match here.
    //
    // Ant soak: 1,734 dedup hits in 2h, no Read error regression.
    // Killswitch pattern: GB can disable if the stub message confuses
    // the model externally.
    // 3P default: killswitch off = dedup enabled. Client-side only — no
    // server support needed, safe for Bedrock/Vertex/Foundry.
    const dedupKillswitch = getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_read_dedup_killswitch',
      false,
    )
    const existingState = dedupKillswitch
      ? undefined
      : readFileState.get(fullFilePath)
    const requiresModelProvenance = parentMessage !== undefined || delivery?.userMentioned
    // Only dedup entries that came from a prior Read (offset is always set
    // by Read). Edit/Write store offset=undefined — their readFileState
    // entry reflects post-edit mtime, so deduping against it would wrongly
    // point the model at the pre-edit Read content.
    if (
      existingState &&
      !delivery?.requireContents &&
      prepared.capability !== undefined &&
      !existingState.isPartialView &&
      existingState.offset !== undefined &&
      existingState.fileIdentity !== undefined &&
      // An internal refresh may populate the cache without delivering the
      // contents. Model Reads and explicit mentions need model-visible evidence.
      (!requiresModelProvenance || existingState.isWriteAuthorizedRead) &&
      (!delivery?.userMentioned || !existingState.isTruncatedView)
    ) {
      const rangeMatch =
        existingState.offset === offset && existingState.limit === limit
      if (rangeMatch) {
        try {
          const currentIdentity = await preparedFileIdentity(prepared)
          if (fileIdentitiesEqual(existingState.fileIdentity, currentIdentity)) {
            const analyticsExt = getFileExtensionForAnalytics(fullFilePath)
            logEvent('tengu_file_read_dedup', {
              ...(analyticsExt !== undefined && { ext: analyticsExt }),
            })
            return {
              data: {
                type: 'file_unchanged' as const,
                file: { filePath: file_path },
              },
            }
          }
        } catch {
          // An unavailable identity cannot prove that the cached Read is current.
        }
      }
    }

    // Discover skills from this file's path (fire-and-forget, non-blocking)
    // Skip in simple mode - no skills available
    const cwd = getCwd()
    if (!isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE)) {
      const newSkillDirs = await discoverSkillDirsForPaths(
        [prepared.canonicalPath],
        cwd,
      )
      publishReadBookkeeping(context, () => {
        if (newSkillDirs.length > 0) {
          // Store discovered dirs for attachment display.
          for (const dir of newSkillDirs) {
            context.dynamicSkillDirTriggers?.add(dir)
          }
          addSkillDirectories(newSkillDirs).catch(() => {})
        }
        activateConditionalSkillsForPaths([prepared.canonicalPath], cwd)
      })
    }

    const codeModeRead = getCodeModeFileRead(context.toolUseId)
    let privateReadSnapshot: string | undefined
    let snapshotIdentity:
      | Awaited<ReturnType<typeof preparedFileIdentity>>
      | undefined
    try {
      let readSource = prepared
      let readCapability: Awaited<ReturnType<typeof prepared.openFile>>
      try {
        readCapability = await prepared.openFile()
      } catch (error) {
        if (!prepared.alternate?.capability) throw error
        readSource = prepared.alternate
        readCapability = await readSource.openFile()
      }
      if (
        readSource.pathnameLimited &&
        process.platform === 'win32' &&
        typeof context.getAppState === 'function'
      ) {
        const permissions = context.getAppState().toolPermissionContext
        const canonicalInput =
          context.preparedExecution?.input ?? (input as Record<string, unknown>)
        const actualDecision = checkApprovedUncReadTarget(
          input,
          canonicalInput,
          readSource.originalPath,
          readCapability.path,
          permissions,
        )
        if (actualDecision.behavior !== 'allow') {
          throw new Error(
            'Permission to read the resolved UNC target has not been granted.',
          )
        }
      }
      if (codeModeRead?.op === 'exists') {
        return { data: { type: 'file_exists', requestedPath: readSource.originalPath } }
      }
      let resolvedReadPath = readCapability.descriptorPath
      if (process.platform === 'win32' || readSource.pathnameLimited) {
        const beforeSnapshot = await preparedFileIdentity(readSource)
        if (codeModeRead?.op === 'batch') {
          const byteLimit = codeModeRead.batchBackend === 'edit' ? CODE_MODE_NATIVE_BATCH_BYTES : CODE_MODE_PATCH_BATCH_BYTES
          if (beforeSnapshot.size > byteLimit) throw new Error(codeModeBatchReadLimitMessage(codeModeRead))
        }
        privateReadSnapshot = await createPrivateTempFile(
          'cat-code-read-',
          path.extname(fullFilePath),
        )
        await readCapability.copyTo(privateReadSnapshot)
        snapshotIdentity = await preparedFileIdentity(readSource)
        if (!fileIdentitiesEqual(beforeSnapshot, snapshotIdentity)) {
          throw new Error('File changed while it was being read. Read it again.')
        }
        resolvedReadPath = privateReadSnapshot
      } else if (isPDFExtension(ext)) {
        privateReadSnapshot = await createPrivateTempFile('cat-code-read-', '.pdf')
        await readCapability.copyTo(privateReadSnapshot)
        resolvedReadPath = privateReadSnapshot
      }
      return await callInner(
        file_path,
        fullFilePath,
        resolvedReadPath,
        ext,
        offset,
        limit,
        pages,
        maxSizeBytes,
        maxTokens,
        readFileState,
        context,
        parentMessage?.message.id,
        readSource,
        snapshotIdentity,
      )
    } catch (error) {
      // Handle file-not-found: suggest similar files
      const code = getErrnoCode(error)
      if (code === 'ENOENT') {
        // Ranges belong to the missing file, not to a different definition.
        if (
          codeModeRead?.op !== 'exists' && codeModeRead?.op !== 'batch' &&
          prepared.capability === undefined &&
          input.offset === undefined &&
          input.limit === undefined &&
          input.pages === undefined
        ) {
          const resolved = await resolveMissingFunctionRead(
            input,
            prepared,
            context,
            maxSizeBytes,
            textReadBudgetForContext(context).hardTokenLimit,
            parentMessage?.message.id,
          )
          if (resolved) return { data: resolved }
        }
        context.abortController.signal.throwIfAborted()
        if (codeModeRead?.op === 'exists' || codeModeRead?.op === 'batch') {
          return { data: { type: 'not_found', requestedPath: fullFilePath, suggestions: [] } }
        }
        const permissions = context.getAppState().toolPermissionContext
        const suggestions = getAskRuleForTool(permissions, FileReadTool) ||
          getDenyRuleForTool(permissions, FileReadTool)
          ? []
          : await suggestMissingPath(fullFilePath, {
              cwd: getCwd(),
              signal: context.abortController.signal,
              canInspect: candidate =>
                checkReadPermissionForTool(
                  FileReadTool,
                  { file_path: candidate },
                  permissions,
                ).behavior === 'allow',
            })
        return { data: { type: 'not_found', requestedPath: fullFilePath, suggestions } }
      }
      throw error
    } finally {
      if (privateReadSnapshot) {
        await removePrivateTempFile(privateReadSnapshot)
      }
    }
  },
  mapToolResultToToolResultBlockParam(data, toolUseID) {
    switch (data.type) {
      case 'file_exists':
        return { tool_use_id: toolUseID, type: 'tool_result', content: `File exists: ${data.requestedPath}` }
      case 'not_found':
        if (getCodeModeFileRead(toolUseID)?.op === 'exists') {
          return { tool_use_id: toolUseID, type: 'tool_result', content: `File does not exist: ${JSON.stringify(data.requestedPath)}` }
        }
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: formatMissingPathResult(data.requestedPath, data.suggestions, 'read'),
        }
      case 'image': {
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                data: data.file.base64,
                media_type: data.file.type,
              },
            },
          ],
        }
      }
      case 'notebook':
        return mapNotebookCellsToToolResult(data.file.cells, toolUseID)
      case 'pdf':
        // Return PDF metadata only - the actual content is sent as a supplemental DocumentBlockParam
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: `PDF file read: ${data.file.filePath} (${formatFileSize(data.file.originalSize)})`,
        }
      case 'parts':
        // Extracted page images are read and sent as image blocks in mapToolResultToAPIMessage
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: `PDF pages extracted: ${data.file.count} page(s) from ${data.file.filePath} (${formatFileSize(data.file.originalSize)})`,
        }
      case 'file_unchanged':
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: FILE_UNCHANGED_STUB,
        }
      case 'text': {
        return {
          tool_use_id: toolUseID,
          type: 'tool_result',
          content: formatFileReadTextForModel(data),
        }
      }
    }
  },
} satisfies ToolDef<InputSchema, Output>)

export async function callFileReadToolWithPreparedCapability(
  input: Input,
  context: ToolUseContext,
  canUseTool?: Parameters<typeof FileReadTool.call>[2],
  parentMessage?: Parameters<typeof FileReadTool.call>[3],
  options: FileReadDeliveryOptions = {},
): Promise<Awaited<ReturnType<typeof FileReadTool.call>>> {
  if (
    !options.restoreExistingFile &&
    getPreparedFileRead(context, FILE_READ_TOOL_NAME, input)
  ) {
    return FileReadTool.call(input, context, canUseTool, parentMessage)
  }

  const prepared = await FileReadTool.prepareExecution!(input)
  if (options.userMentioned || options.requireContents) {
    fileReadDeliveryOptions.set(prepared.state as object, options)
  }
  const preparedContext: ToolUseContext = {
    ...context,
    preparedExecution: {
      toolName: FILE_READ_TOOL_NAME,
      input,
      state: prepared.state,
    },
  }
  try {
    if (typeof context.getAppState === 'function') {
      const permission = await FileReadTool.checkPermissions(
        input,
        preparedContext,
      )
      if (permission.behavior !== 'allow') {
        throw new Error('Internal FileRead permission check did not allow the read')
      }
      const validation = await FileReadTool.validateInput(input, preparedContext)
      if (validation.result === false) {
        throw new Error(validation.message ?? 'Internal FileRead validation failed')
      }
    }
    if (options.restoreExistingFile) {
      // Restoration describes the cached path. Require a held regular file
      // so missing-path suggestions, alternate files, and late replacements
      // cannot become the restored contents.
      const capability = getPreparedFileRead(
        preparedContext, FILE_READ_TOOL_NAME, input,
      )?.capability
      if (
        !capability ||
        (capability.identity.mode & fsConstants.S_IFMT) !== fsConstants.S_IFREG
      ) {
        throw new Error('File restoration requires an existing regular file')
      }
    }
    return await FileReadTool.call(
      input,
      preparedContext,
      canUseTool,
      parentMessage,
    )
  } finally {
    fileReadDeliveryOptions.delete(prepared.state as object)
    await prepared.cleanup()
  }
}

function pickLineFormatInstruction(): string {
  return LINE_FORMAT_INSTRUCTION
}

/** Format file content with line numbers. */
function formatFileLines(file: { content: string; startLine: number }): string {
  return addLineNumbers(file)
}

/**
 * The model-facing representation of a text Read. Kept separate from the
 * output schema because continuation guidance is presentation metadata, not
 * a durable tool-result field. MCP uses this same formatter.
 */
export function formatFileReadTextForModel(
  data: Extract<Output, { type: 'text' }>,
): string {
  if (data.file.functionResolution) {
    return functionResolutionNotice(data) + formatFileLines(data.file)
  }
  if (data.file.content) {
    return (
      memoryFileFreshnessPrefix(data) +
      formatFileLines(data.file) +
      partialReadNotice(data)
    )
  }

  return data.file.totalLines === 0
    ? '<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>'
    : `<system-reminder>Warning: the file exists but is shorter than the provided offset (${data.file.startLine}). The file has ${data.file.totalLines} lines.</system-reminder>`
}

function functionResolutionNotice(
  data: Extract<Output, { type: 'text' }>,
): string {
  const resolution = data.file.functionResolution!
  return [
    `Requested file not found: ${JSON.stringify(resolution.requestedPath)}`,
    `Returned complete function: ${resolution.symbol}`,
    `Source: ${JSON.stringify(data.file.filePath)}, lines ${data.file.startLine}–${resolution.endLine}`,
    'The rest of the file is not included.',
    '',
    '',
  ].join('\n')
}

async function resolveMissingFunctionRead(
  input: Input,
  missing: PreparedFileRead,
  context: ToolUseContext,
  maxSizeBytes: number,
  hardTokens: number,
  messageId?: string,
): Promise<Extract<Output, { type: 'text' }> | undefined> {
  if (
    !path.isAbsolute(input.file_path) ||
    missing.pathnameLimited ||
    typeof context.getAppState !== 'function'
  ) {
    return undefined
  }
  const {
    exactFunctionName,
    isFunctionResolutionSource,
    findExactFunctionDefinitions,
  } = await import('./exactFunctionResolution.js')
  const symbol = exactFunctionName(missing.originalPath)
  if (!symbol) return undefined
  const permissions = context.getAppState().toolPermissionContext
  // Approval of the missing path never transfers to another file.
  if (
    getDenyRuleForTool(permissions, FileReadTool) ||
    getAskRuleForTool(permissions, FileReadTool)
  ) return undefined

  let names: string[]
  try {
    names = await missing.readSiblingNames()
  } catch {
    return undefined
  }
  const sources = names.filter(isFunctionResolutionSource)
  // Bounded local recovery, not a repository index. An incomplete scan cannot
  // establish uniqueness, so reaching either bound keeps the missing-file result.
  if (sources.length > 1000) return undefined
  let remainingBytes = 8 * 1024 * 1024
  // These bounds cover source discovery, not the returned function's budget.
  const perFileBytes = 512 * 1024
  const observedSources = new Map<
    string,
    Awaited<ReturnType<typeof preparedFileIdentity>>
  >()
  let winner:
    | {
        prepared: PreparedFileRead
        identity: Awaited<ReturnType<typeof preparedFileIdentity>>
        data: Extract<Output, { type: 'text' }>
      }
    | undefined
  try {
    for (const name of sources) {
      context.abortController.signal.throwIfAborted()
      const candidatePath = path.join(path.dirname(missing.originalPath), name)
      const canonicalCandidatePath = path.join(path.dirname(missing.canonicalPath), name)
      const candidateInput = { file_path: candidatePath }
      const decision = checkReadPermissionForTool(
        FileReadTool,
        candidateInput,
        permissions,
      )
      if (decision.behavior !== 'allow') continue
      let candidate: PreparedFileRead
      try {
        candidate = await prepareFileRead(candidatePath)
      } catch {
        // A changing/uninspectable candidate cannot prove a unique definition.
        return undefined
      }
      let retained = false
      try {
        // Reject sibling symlinks and ancestry that resolves somewhere other
        // than the requested directory's prepared canonical location.
        if (
          candidate.pathnameLimited ||
          candidate.canonicalPath !== canonicalCandidatePath ||
          candidate.actualPath !== canonicalCandidatePath
        ) continue
        const boundPaths = [
          candidate.originalPath,
          candidate.canonicalPath,
          candidate.actualPath,
        ]
        if (
          boundPaths.some(
            boundPath =>
              checkReadPermissionForBoundPath(
                candidateInput,
                candidateInput,
                boundPath,
                permissions,
                decision,
              ).behavior !== 'allow',
          )
        ) continue
        const capability = candidate.capability
        if (!capability) return undefined
        const identity = await preparedFileIdentity(candidate)
        if (identity.size > perFileBytes || identity.size > remainingBytes) {
          return undefined
        }
        remainingBytes -= identity.size
        const bytes = await capability.readFile()
        if (
          bytes.length > perFileBytes ||
          !fileIdentitiesEqual(identity, await preparedFileIdentity(candidate))
        ) return undefined
        observedSources.set(candidate.originalPath, identity)
        // UTF-8 source only; never reinterpret binary or UTF-16 file formats.
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        if (raw.includes('\0')) return undefined
        if (!raw.includes(symbol)) continue
        const content = raw.replaceAll('\r\n', '\n')
        const matches = findExactFunctionDefinitions(candidatePath, content, symbol)
        if (matches.length > 1 || (matches.length === 1 && winner)) return undefined
        const match = matches[0]
        if (!match) continue
        const numLines = match.endLine - match.startLine + 1
        if (numLines > MAX_LINES_TO_READ) return undefined
        const data: Extract<Output, { type: 'text' }> = {
          type: 'text',
          file: {
            filePath: candidate.actualPath,
            content: match.content,
            numLines,
            startLine: match.startLine,
            totalLines: content.split('\n').length,
            functionResolution: {
              requestedPath: input.file_path,
              symbol,
              endLine: match.endLine,
            },
          },
        }
        winner = { prepared: candidate, identity, data }
        retained = true
      } catch (error) {
        if (context.abortController.signal.aborted) throw error
        return undefined
      } finally {
        if (!retained) await candidate.cleanup()
      }
    }
    if (!winner) return undefined
    // A previously nonmatching file could have gained a second definition.
    // Recheck the local inventory and all inspected identities, without
    // retaining hundreds of open capabilities or reading any source twice.
    const currentSources = (await missing.readSiblingNames()).filter(isFunctionResolutionSource)
    if (
      jsonStringify(currentSources.sort()) !== jsonStringify(sources.sort())
    ) return undefined
    for (const [sourcePath, identity] of observedSources) {
      context.abortController.signal.throwIfAborted()
      let current: PreparedFileRead
      try {
        current = await prepareFileRead(sourcePath)
      } catch {
        return undefined
      }
      try {
        if (
          !current.capability ||
          !fileIdentitiesEqual(identity, await preparedFileIdentity(current))
        ) return undefined
      } finally {
        await current.cleanup()
      }
    }
    // The byte bound is conservative and needs no provider/token-count request.
    // Never truncate a recovered function: success promises a complete definition.
    if (
      Buffer.byteLength(formatFileReadTextForModel(winner.data), 'utf8') >
        Math.min(hardTokens, maxSizeBytes) ||
      !fileIdentitiesEqual(winner.identity, await preparedFileIdentity(winner.prepared))
    ) return undefined
    const { data, identity, prepared: { actualPath } } = winner
    publishReadBookkeeping(context, () => {
      context.readFileState.set(actualPath, {
        content: data.file.content,
        timestamp: Math.floor(identity.modifiedAtMs),
        offset: data.file.startLine,
        limit: data.file.numLines,
        isPartialView: true,
        ...(messageId !== undefined ? { isWriteAuthorizedRead: true } : {}),
        fileIdentity: identity,
      })
    })
    logFileOperation({
      operation: 'read',
      tool: 'FileReadTool',
      filePath: winner.prepared.actualPath,
      content: winner.data.file.content,
    })
    return winner.data
  } catch (error) {
    if (context.abortController.signal.aborted) throw error
    return undefined
  } finally {
    await winner?.prepared.cleanup()
  }
}

/**
 * Tells the model when it did not receive the whole file. Load-bearing: a
 * no-limit read is capped at MAX_LINES_TO_READ lines, so without this the
 * model would read the first 2000 lines of a longer file and reasonably
 * conclude it had seen all of it. Whether the read was cut short is decided
 * in callInner (see truncatedReads), not re-derived from the line totals.
 */
function partialReadNotice(data: Extract<Output, { type: 'text' }>): string {
  if (!isTruncatedFileRead(data)) return ''
  return renderPartialReadNotice(data.file, tokenTruncatedReads.has(data))
}

function renderPartialReadNotice(
  file: { startLine: number; numLines: number; totalLines: number },
  searchFirst: boolean,
): string {
  const firstLine = Math.max(file.startLine, 1)
  const lastLine = firstLine + file.numLines - 1
  const searchGuidance = searchFirst
    ? ' Search for specific content before reading another range when possible.'
    : ''
  return `\n\n<system-reminder>Showing lines ${firstLine} to ${lastLine} of ${file.totalLines}. This is a partial view. Read again with offset ${lastLine + 1} to continue.${searchGuidance}</system-reminder>`
}

/**
 * Side-channel from call() to mapToolResultToToolResultBlockParam: mtime
 * of auto-memory files, keyed by the `data` object identity. Avoids
 * adding a presentation-only field to the output schema (which flows
 * into SDK types) and avoids sync fs in the mapper. WeakMap auto-GCs
 * when the data object becomes unreachable after rendering.
 */
const memoryFileMtimes = new WeakMap<object, number>()

/** Same side-channel, for "this read stopped short of the end of the file". */
const truncatedReads = new WeakSet<object>()

export function isTruncatedFileRead(data: Extract<Output, { type: 'text' }>): boolean {
  return truncatedReads.has(data)
}

/** Partial reads created to keep a token-overflow result usable. */
const tokenTruncatedReads = new WeakSet<object>()

function memoryFileFreshnessPrefix(data: object): string {
  const mtimeMs = memoryFileMtimes.get(data)
  if (mtimeMs === undefined) return ''
  return memoryFreshnessNote(mtimeMs)
}

async function validateContentTokens(
  content: string,
  ext: string,
  maxTokens?: number,
  range?: { startLine: number; lineCount: number; totalLines: number },
): Promise<void> {
  const effectiveMaxTokens =
    maxTokens ?? getDefaultFileReadingLimits().maxTokens

  const tokenEstimate = roughTokenCountEstimationForFileType(content, ext)
  if (!tokenEstimate || tokenEstimate <= effectiveMaxTokens / 4) return

  const tokenCount = await countTokensWithAPI(content)
  const effectiveCount = tokenCount ?? tokenEstimate

  if (effectiveCount > effectiveMaxTokens) {
    const suggestedLimit = range
      ? suggestedRetryLimit(range.lineCount, effectiveMaxTokens, effectiveCount)
      : 0
    throw new MaxFileReadTokenExceededError(
      effectiveCount,
      effectiveMaxTokens,
      range && suggestedLimit > 0
        ? {
            startLine: Math.max(range.startLine, 1),
            totalLines: range.totalLines,
            suggestedLimit,
          }
        : undefined,
    )
  }
}

function textReadBudgetForContext(context: ToolUseContext) {
  const model = context.options?.mainLoopModel
  return getTextReadBudget(
    model ? resolveContextWindowPolicy(model, getSdkBetas()).effective : undefined,
    context.fileReadingLimits?.maxTokens ??
      getDefaultFileReadingLimits().maxTokensOverride,
  )
}

let discardedReadCleanupPending = false

// Count requests can leave several copies of a rejected selection. Give
// the tool response time to leave the stack, and coalesce parallel reads.
// An immediate heap shrink slows subsequent reads on the JIT runtime.
function releaseDiscardedText(bytes: number): void {
  if (bytes < 8 * 1024 * 1024 || discardedReadCleanupPending || typeof Bun === 'undefined') return
  discardedReadCleanupPending = true
  setTimeout(() => {
    discardedReadCleanupPending = false
    Bun.gc(true)
  }, 180).unref()
}

async function fitTokenPrefix(
  content: string,
  startLine: number,
  totalLines: number,
  initialLineCount: number,
  tokenLimit: number,
  renderedPrefix: string,
): Promise<{ content: string; lineCount: number } | null> {
  const lines = content.split('\n')
  if (content.endsWith('\n')) lines.pop()
  let lineCount = Math.min(initialLineCount, lines.length)

  while (lineCount > 0) {
    // A partial view ends at a complete line but intentionally omits the
    // separator after that line. Keeping the source file's trailing newline
    // would make addLineNumbers render a phantom extra numbered line.
    const prefix = lines.slice(0, lineCount).join('\n')
    const rendered =
      renderedPrefix +
      formatFileLines({ content: prefix, startLine }) +
      renderPartialReadNotice(
        { startLine, numLines: lineCount, totalLines },
        true,
      )
    const renderedTokens = await measureTextReadTokens(
      rendered,
      tokenLimit,
      countTokensWithAPI,
    )
    if (
      renderedTokens.targetCount <= tokenLimit &&
      renderedTokens.hardCount <= tokenLimit
    ) {
      return { content: prefix, lineCount }
    }

    const overshoot = Math.max(
      renderedTokens.targetCount / tokenLimit,
      renderedTokens.hardCount / tokenLimit,
    )
    const nextLineCount = Math.floor(lineCount / overshoot)
    lineCount = Math.min(lineCount - 1, nextLineCount)
  }

  return null
}

/**
 * How many lines of the attempted range would have fit under the cap, scaled
 * by the token overshoot with headroom so the retry lands under the cap
 * rather than exactly at it.
 *
 * Returns 0 when no line-based retry can fit — a single line already blows
 * the budget, as in a minified bundle. Suggesting `limit: 1` there would loop
 * the model on the identical failure, so the caller falls back to the generic
 * advice, which points at searching instead of reading.
 */
export function suggestedRetryLimit(
  lineCount: number,
  maxTokens: number,
  tokenCount: number,
): number {
  if (lineCount <= 0 || tokenCount <= 0) return 0
  return Math.floor((lineCount * maxTokens * 0.9) / tokenCount)
}

type ImageResult = {
  type: 'image'
  file: {
    base64: string
    type: Base64ImageSource['media_type']
    originalSize: number
    dimensions?: ImageDimensions
  }
}

function createImageResponse(
  buffer: Buffer,
  mediaType: string,
  originalSize: number,
  dimensions?: ImageDimensions,
): ImageResult {
  return {
    type: 'image',
    file: {
      base64: buffer.toString('base64'),
      type: `image/${mediaType}` as Base64ImageSource['media_type'],
      originalSize,
      dimensions,
    },
  }
}

/**
 * Inner implementation of call, separated to allow ENOENT handling in the outer call.
 */
async function callInner(
  file_path: string,
  fullFilePath: string,
  resolvedFilePath: string,
  ext: string,
  offset: number,
  limit: number | undefined,
  pages: string | undefined,
  maxSizeBytes: number,
  maxTokens: number,
  readFileState: ToolUseContext['readFileState'],
  context: ToolUseContext,
  messageId: string | undefined,
  boundRead: PreparedFileRead,
  snapshotIdentity?: Awaited<ReturnType<typeof preparedFileIdentity>>,
): Promise<{
  data: Output
  newMessages?: ReturnType<typeof createUserMessage>[]
}> {
  // --- Notebook ---
  if (ext === 'ipynb') {
    const identityBeforeRead =
      snapshotIdentity ?? (await preparedFileIdentity(boundRead))
    const cells = await readNotebook(resolvedFilePath)
    const cellsJson = jsonStringify(cells)

    const cellsJsonBytes = Buffer.byteLength(cellsJson)
    if (cellsJsonBytes > maxSizeBytes) {
      throw new Error(
        `Notebook content (${formatFileSize(cellsJsonBytes)}) exceeds maximum allowed size (${formatFileSize(maxSizeBytes)}). ` +
          `Use ${BASH_TOOL_NAME} with jq to read specific portions:\n` +
          `  cat "${file_path}" | jq '.cells[:20]' # First 20 cells\n` +
          `  cat "${file_path}" | jq '.cells[100:120]' # Cells 100-120\n` +
          `  cat "${file_path}" | jq '.cells | length' # Count total cells\n` +
          `  cat "${file_path}" | jq '.cells[] | select(.cell_type=="code") | .source' # All code sources`,
      )
    }

    await validateContentTokens(cellsJson, ext, maxTokens)

    const snapshotStats = snapshotIdentity
      ? await getFsImplementation().stat(resolvedFilePath)
      : undefined
    const identityAfterRead = await preparedFileIdentity(boundRead)
    if (!fileIdentitiesEqual(identityBeforeRead, identityAfterRead)) {
      throw new Error('File changed while it was being read. Read it again.')
    }
    const fileIdentity = identityAfterRead
    // NotebookEdit in Script can use this identity without publishing a model Read.
    const notebookReads = getCodeModeNotebookReads(context.toolUseId) ?? readFileState
    notebookReads.set(fullFilePath, {
      content: cellsJson,
      timestamp: Math.floor(snapshotStats?.mtimeMs ?? identityAfterRead.modifiedAtMs),
      offset,
      limit,
      ...(messageId !== undefined ? { isWriteAuthorizedRead: true } : {}),
      ...(fileIdentity !== undefined ? { fileIdentity } : {}),
    })
    context.nestedMemoryAttachmentTriggers?.add(fullFilePath)

    const data = {
      type: 'notebook' as const,
      file: { filePath: file_path, cells },
    }

    logFileOperation({
      operation: 'read',
      tool: 'FileReadTool',
      filePath: fullFilePath,
      content: cellsJson,
    })

    return { data }
  }

  // --- Image (single read, no double-read) ---
  if (IMAGE_EXTENSIONS.has(ext)) {
    // Images have their own size limits (token budget + compression) —
    // don't apply the text maxSizeBytes cap.
    const data = await readImageWithTokenBudget(resolvedFilePath, maxTokens)
    context.nestedMemoryAttachmentTriggers?.add(fullFilePath)

    logFileOperation({
      operation: 'read',
      tool: 'FileReadTool',
      filePath: fullFilePath,
      content: data.file.base64,
    })

    const metadataText = data.file.dimensions
      ? createImageMetadataText(data.file.dimensions)
      : null

    return {
      data,
      ...(metadataText && {
        newMessages: [
          createUserMessage({ content: metadataText, isMeta: true }),
        ],
      }),
    }
  }

  // --- PDF ---
  if (isPDFExtension(ext)) {
    const pageCount = pages ? null : await getPDFPageCount(resolvedFilePath)
    if (pageCount !== null && pageCount > PDF_AT_MENTION_INLINE_THRESHOLD) {
      throw new Error(
        `This PDF has ${pageCount} pages, which is too many to read at once. ` +
          `Use the pages parameter to read specific page ranges (e.g., pages: "1-5"). ` +
          `Maximum ${PDF_MAX_PAGES_PER_READ} pages per request.`,
      )
    }
    const supportsNativePDF = isPDFSupported(
      context.options.mainLoopModel,
      context.options.mainLoopProvider,
    )
    if (pages || !supportsNativePDF) {
      // Bound automatic rendering even if pdfinfo is unavailable. One extra
      // page distinguishes a small full read from a required page-range read.
      const parsedRange = pages
        ? parsePDFPageRange(pages)
        : { firstPage: 1, lastPage: PDF_AT_MENTION_INLINE_THRESHOLD + 1 }
      const extractResult = await extractPDFPages(
        resolvedFilePath,
        parsedRange ?? undefined,
      )
      if (!extractResult.success) {
        throw new Error(extractResult.error.message)
      }
      if (
        !pages &&
        extractResult.data.file.count > PDF_AT_MENTION_INLINE_THRESHOLD
      ) {
        throw new Error(
          'This PDF has too many pages to read at once. Use the pages parameter to read specific page ranges ' +
          `(e.g., pages: "1-5"). Maximum ${PDF_MAX_PAGES_PER_READ} pages per request.`,
        )
      }
      logEvent('tengu_pdf_page_extraction', {
        success: true,
        pageCount: extractResult.data.file.count,
        fileSize: extractResult.data.file.originalSize,
        hasPageRange: !!pages,
      })
      logFileOperation({
        operation: 'read',
        tool: 'FileReadTool',
        filePath: fullFilePath,
        content: pages ? `PDF pages ${pages}` : 'PDF rendered pages',
      })
      const report = context.onCodeModePDFPages
      const imageBlocks = await readPDFPageImages(
        extractResult.data.file.outputDir,
        report && (pages => report(file_path, pages)),
      )
      return {
        // The snapshot is private and disappears when this call returns.
        data: { ...extractResult.data, file: { ...extractResult.data.file, filePath: file_path } },
        ...(imageBlocks.length > 0 && {
          newMessages: [
            createUserMessage({ content: imageBlocks, isMeta: true }),
          ],
        }),
      }
    }

    const fs = getFsImplementation()
    const stats = await fs.stat(resolvedFilePath)
    const shouldExtractPages = stats.size > PDF_EXTRACT_SIZE_THRESHOLD

    if (shouldExtractPages) {
      const extractResult = await extractPDFPages(resolvedFilePath)
      if (extractResult.success) {
        logEvent('tengu_pdf_page_extraction', {
          success: true,
          pageCount: extractResult.data.file.count,
          fileSize: extractResult.data.file.originalSize,
        })
      } else {
        logEvent('tengu_pdf_page_extraction', {
          success: false,
          available: extractResult.error.reason !== 'unavailable',
          fileSize: stats.size,
        })
      }
    }

    const readResult = await readPDF(resolvedFilePath)
    if (!readResult.success) {
      throw new Error(readResult.error.message)
    }
    const pdfData = readResult.data
    logFileOperation({
      operation: 'read',
      tool: 'FileReadTool',
      filePath: fullFilePath,
      content: pdfData.file.base64,
    })

    return {
      data: { ...pdfData, file: { ...pdfData.file, filePath: file_path } },
      newMessages: [
        createUserMessage({
          content: [
            {
              type: 'document',
              source: {
                type: 'base64',
                media_type: 'application/pdf',
                data: pdfData.file.base64,
              },
            },
          ],
          isMeta: true,
        }),
      ],
    }
  }

  const identityBeforeRead =
    snapshotIdentity ?? (await preparedFileIdentity(boundRead))
  // On macOS stat("/dev/fd/N") can return EBADF during concurrent reads.
  // Use the handle's fresh metadata only for that same regular file.
  const capability = boundRead.capability
  const regularFile =
    capability &&
    capability.descriptorPath === resolvedFilePath &&
    (capability.identity.mode & fsConstants.S_IFMT) === fsConstants.S_IFREG
      ? { size: identityBeforeRead.size, mtimeMs: identityBeforeRead.modifiedAtMs }
      : undefined

  // Script helpers receive the exact authorized text. The ordinary Read display
  // remains a bounded preview, including when the file has a very long line.
  const codeModeRead = getCodeModeFileRead(context.toolUseId)
  if (codeModeRead) {
    const batchRead = codeModeRead.op === 'batch'
    const byteLimit = !batchRead ? HELPER_TEXT_BYTES
      : codeModeRead.batchBackend === 'edit' ? CODE_MODE_NATIVE_BATCH_BYTES : CODE_MODE_PATCH_BATCH_BYTES
    if (batchRead && identityBeforeRead.size > byteLimit) throw new Error(codeModeBatchReadLimitMessage(codeModeRead))
    const range = await readFileInRange(
      resolvedFilePath, offset - 1, codeModeRead.limit === 0 ? 0 : limit, byteLimit, context.abortController.signal,
      {
        truncateOnByteLimit: !batchRead,
        requireUtf8Text: true,
        preserveText: codeModeRead.op !== 'slice',
        regularFile,
      },
    ).catch(error => {
      if (batchRead && error instanceof FileTooLargeError) throw new Error(codeModeBatchReadLimitMessage(codeModeRead))
      throw error
    })
    const identity = await preparedFileIdentity(boundRead)
    if (!fileIdentitiesEqual(identityBeforeRead, identity)) {
      throw new Error('File changed while it was being read. Read it again.')
    }
    // A retained preview slice can keep the whole file backing string alive in Bun.
    const content =
      range.content.length > 2048
        ? structuredClone(range.content.slice(0, 2048))
        : range.content
    const data = {
      type: 'text' as const,
      file: {
        filePath: file_path,
        content,
        startLine: offset,
        numLines: content ? content.split('\n').length : 0,
        totalLines: range.totalLines,
      },
    }
    if (content && (range.truncatedByBytes || content !== range.content || range.lineCount < range.totalLines - offset + 1)) {
      truncatedReads.add(data)
    }
    recordCodeModeFileReadSource(context.toolUseId, {
      receipt: data,
      path: boundRead.originalPath,
      identity,
      numLines: range.lineCount,
      ...(range.truncatedByBytes ? {} : { text: range.content }),
    })
    context.nestedMemoryAttachmentTriggers?.add(fullFilePath)
    for (const listener of fileReadListeners.slice()) listener(resolvedFilePath, content)
    logFileOperation({ operation: 'read', tool: 'FileReadTool', filePath: fullFilePath })
    return { data }
  }

  // --- Text file (single async read via readFileInRange) ---
  const lineOffset = offset === 0 ? 0 : offset - 1
  // The prompt promises a default line cap; apply it. Without this a no-limit
  // read selects the whole file and only then discovers it blew maxTokens,
  // having already paid for the read plus a token-count roundtrip.
  const effectiveLimit = limit ?? MAX_LINES_TO_READ
  // For a default read, fetch one line past the cap. That probe line is the
  // only way to tell a genuinely longer file from one that merely ends in a
  // newline, for which readFileInRange counts a phantom empty final line.
  const isDefaultRead = limit === undefined
  const {
    content: selected,
    lineCount: selectedLines,
    totalLines,
    totalBytes,
    readBytes: selectedBytes,
    mtimeMs,
  } = await readFileInRange(
    resolvedFilePath,
    lineOffset,
    isDefaultRead ? effectiveLimit + 1 : effectiveLimit,
    isDefaultRead ? maxSizeBytes : undefined,
    context.abortController.signal,
    { regularFile },
  )

  let content = selected
  let lineCount = selectedLines
  let readBytes = selectedBytes
  let truncated = false
  if (isDefaultRead && selectedLines > effectiveLimit) {
    const cutAt = selected.lastIndexOf('\n')
    const probeLine = cutAt === -1 ? selected : selected.slice(cutAt + 1)
    // A blank probe line is the phantom, unless the file continues past it —
    // a genuinely empty line at the cap boundary still means more to read.
    truncated =
      probeLine !== '' || totalLines > lineOffset + effectiveLimit + 1
    content = cutAt === -1 ? '' : selected.slice(0, cutAt)
    lineCount = effectiveLimit
    readBytes = Buffer.byteLength(content, 'utf8')
  }

  const { hardTokenLimit } = textReadBudgetForContext(context)
  const freshnessPrefix = isAutoMemFile(fullFilePath)
    ? memoryFreshnessNote(mtimeMs)
    : ''
  const renderedCandidate =
    freshnessPrefix +
    formatFileLines({ content, startLine: offset }) +
    (truncated
      ? renderPartialReadNotice(
          { startLine: offset, numLines: lineCount, totalLines },
          false,
        )
      : '')
  const renderedCandidateTokens = await measureTextReadTokens(
    renderedCandidate,
    hardTokenLimit,
    countTokensWithAPI,
  )
  const tokenTruncated =
    renderedCandidateTokens.hardCount > hardTokenLimit
  if (tokenTruncated) {
    const suggestedPrefixLines = Math.max(
      1,
      suggestedRetryLimit(
        lineCount,
        hardTokenLimit,
        renderedCandidateTokens.targetCount,
      ),
    )
    const prefix = await fitTokenPrefix(
      content,
      offset,
      totalLines,
      suggestedPrefixLines,
      hardTokenLimit,
      freshnessPrefix,
    )
    if (!prefix) {
      releaseDiscardedText(selectedBytes)
      const suggestedLimit = suggestedRetryLimit(
        lineCount,
        hardTokenLimit,
        renderedCandidateTokens.hardCount,
      )
      throw new MaxFileReadTokenExceededError(
        renderedCandidateTokens.hardCount,
        hardTokenLimit,
        suggestedLimit > 0
          ? { startLine: Math.max(offset, 1), totalLines, suggestedLimit }
          : undefined,
      )
    }
    content = prefix.content
    lineCount = prefix.lineCount
    readBytes = Buffer.byteLength(content, 'utf8')
    truncated = true
  }

  // A short substring in the read cache can retain the whole selection.
  if (content.length * 2 < selected.length) content = structuredClone(content)
  const identityAfterRead = await preparedFileIdentity(boundRead)
  if (!fileIdentitiesEqual(identityBeforeRead, identityAfterRead)) {
    throw new Error('File changed while it was being read. Read it again.')
  }
  const fileIdentity = identityAfterRead
  publishReadBookkeeping(context, () => {
    readFileState.set(fullFilePath, {
      content,
      timestamp: Math.floor(mtimeMs),
      offset,
      limit,
      ...(messageId !== undefined ? { isWriteAuthorizedRead: true } : {}),
      ...(fileIdentity !== undefined ? { fileIdentity } : {}),
      // A line-capped default or token-capped range is not a complete-file view.
      ...(truncated ? { isTruncatedView: true } : {}),
    })
    context.nestedMemoryAttachmentTriggers?.add(fullFilePath)
    for (const listener of fileReadListeners.slice()) {
      listener(context.deferReadBookkeeping ? boundRead.actualPath : resolvedFilePath, content)
    }
  })

  const data = {
    type: 'text' as const,
    file: {
      filePath: file_path,
      content,
      numLines: lineCount,
      startLine: offset,
      totalLines,
    },
  }
  if (isAutoMemFile(fullFilePath)) {
    memoryFileMtimes.set(data, mtimeMs)
  }
  if (truncated) {
    truncatedReads.add(data)
    if (tokenTruncated) tokenTruncatedReads.add(data)
  }

  logFileOperation({
    operation: 'read',
    tool: 'FileReadTool',
    filePath: fullFilePath,
    content,
  })

  const sessionFileType = detectSessionFileType(fullFilePath)
  const analyticsExt = getFileExtensionForAnalytics(fullFilePath)
  logEvent('tengu_session_file_read', {
    totalLines,
    readLines: lineCount,
    totalBytes,
    readBytes,
    offset,
    ...(limit !== undefined && { limit }),
    ...(analyticsExt !== undefined && { ext: analyticsExt }),
    ...(messageId !== undefined && {
      messageID:
        messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    is_session_memory: sessionFileType === 'session_memory',
    is_session_transcript: sessionFileType === 'session_transcript',
  })

  releaseDiscardedText(selectedBytes - readBytes)
  return { data }
}

/**
 * Reads an image file and applies token-based compression if needed.
 * Reads the file ONCE, then applies standard resize. If the result exceeds
 * the token limit, applies aggressive compression from the same buffer.
 *
 * @param filePath - Path to the image file
 * @param maxTokens - Maximum token budget for the image
 * @returns Image data with appropriate compression applied
 */
export async function readImageWithTokenBudget(
  filePath: string,
  maxTokens: number = getDefaultFileReadingLimits().maxTokens,
  maxBytes?: number,
): Promise<ImageResult> {
  // Read file ONCE — capped to maxBytes to avoid OOM on huge files
  const imageBuffer = await getFsImplementation().readFileBytes(
    filePath,
    maxBytes,
  )
  const originalSize = imageBuffer.length

  if (originalSize === 0) {
    throw new Error(`Image file is empty: ${filePath}`)
  }

  const detectedMediaType = detectImageFormatFromBuffer(imageBuffer)
  const detectedFormat = detectedMediaType.split('/')[1] || 'png'

  try {
    const prepared = await prepareImageBufferForModel(imageBuffer, maxTokens)
    return {
      type: 'image',
      file: {
        base64: prepared.base64,
        type: prepared.mediaType,
        originalSize: prepared.originalSize,
        dimensions: prepared.dimensions,
      },
    }
  } catch (e) {
    if (e instanceof ImageResizeError && !(e instanceof ImageTokenBudgetError)) {
      throw e
    }
    logError(e)
    return createImageResponse(imageBuffer, detectedFormat, originalSize)
  }
}

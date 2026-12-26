import { basename, dirname, join, normalize, sep } from 'path'
import { logFileOperation } from '../../utils/fileOperationAnalytics.js'
import { logError } from '../../utils/log.js'
import type { ToolUseContext } from '../../Tool.js'
import { buildTool, type ToolDef } from '../../Tool.js'
import { acquireFileMutationLocks } from '../../utils/atomicFile.js'
import {
  boundPatchLinesForPersistence,
  firstLineForLanguageDetection,
  getPatchFromContents,
} from '../../utils/diff.js'
import { getCwd } from '../../utils/cwd.js'
import {
  bindPreparedFileInput,
  getPreparedFileMutationSet,
  prepareApprovedUncFileMutation,
  prepareFileMutationAuthorization,
  type PreparedFileMutation,
} from '../../utils/fileAuthorization.js'
import {
  addLineNumbers,
  fileIdentitiesEqual,
  getFileIdentity,
} from '../../utils/file.js'
import { isCompleteUnboundedRead } from '../../utils/fileStateCache.js'
import {
  getFsImplementation,
  resolveDeepestExistingAncestorSync,
} from '../../utils/fsOperations.js'
import { isENOENT } from '../../utils/errors.js'
import { ContainedPublicationPartialMutationError } from '../../utils/containedFs.js'
import { expandPath } from '../../utils/path.js'
import { validateInputForSettingsFileEdit } from '../../utils/settings/validateEditTool.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from '../NotebookEditTool/constants.js'
import { FILE_UNEXPECTEDLY_MODIFIED_ERROR } from '../FileEditTool/constants.js'
import {
  checkSingleFileWritePermissions,
  deleteFileWithSideEffects,
  isUncPath,
  prepareFileMutation,
  prepareFilePermissionMatcher,
  readFileContentForValidation,
  readFileForEdit,
  validateEditableFileSize,
  validateEditDenyRule,
  validateTeamMemorySecrets,
  applyFileMutationSideEffects,
  type FileMutationPublication,
  restoreFileMutation,
  writeFileWithSideEffects,
} from '../FileEditTool/shared.js'
import { applyPatchToBuffersPlanned } from './applier.js'
import {
  getCodeModePatchEditGuard,
  recordCodeModePatchEditReceipt,
  verifyCodeModePatchEditInput,
  verifyCodeModePatchEditResult,
  verifyCodeModePatchEditSnapshot,
} from './codeModePatchEditGuard.js'
import { getSnippetAtLine } from '../FileEditTool/utils.js'
import {
  FILE_PATCH_TOOL_NAME,
  LEGACY_FILE_PATCH_TOOL_NAME,
} from './constants.js'
import { parseFilePatch, parseFilePatchInput } from './parser.js'
import { getFilePatchToolDescription } from './prompt.js'
import {
  type ApplyPatchFileState,
  type ApplyPatchSuccess,
  FilePatchError,
  type FilePatchMutationOutcome,
  type FilePatchOperation,
  type FilePatchToolInput,
  type FilePatchToolOutput,
  MAX_FILE_PATCH_SNIPPET_CHARS,
  MAX_FILE_PATCH_RESULT_SNIPPET_CHARS,
  inputSchema,
  outputSchema,
} from './types.js'
import {
  getToolUseSummary,
  renderToolResultMessage,
  renderToolUseErrorMessage,
  renderToolUseMessage,
  userFacingName,
} from './UI.js'

function missingDeleteReadMessage(path: string): string {
  return `Cannot delete ${path}. Delete File requires a complete, unbounded model-visible Read from the beginning with file identity recorded. Only a standalone Read qualifies. Repeating Read inside Script cannot satisfy this check.`
}

export const FilePatchTool = buildTool({
  name: FILE_PATCH_TOOL_NAME,
  aliases: [LEGACY_FILE_PATCH_TOOL_NAME],
  searchHint: 'apply unified diff patches',
  maxResultSizeChars: 100_000,
  strict: false,
  // Advertise the canonical envelope. The Zod union also accepts historical
  // structured inputs, but exports anyOf without the object type Claude needs.
  inputJSONSchema: {
    type: 'object',
    properties: {
      input: { type: 'string', description: 'The full apply_patch envelope text' },
    },
    required: ['input'],
    additionalProperties: false,
  },
  async description() {
    return 'Apply one or more file patches.'
  },
  async prompt() {
    return getFilePatchToolDescription()
  },
  userFacingName,
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Patching ${summary}` : 'Patching files'
  },
  get inputSchema() {
    return inputSchema()
  },
  get outputSchema() {
    return outputSchema()
  },
  toAutoClassifierInput(input) {
    if ('input' in input) {
      return input.input
    }
    return JSON.stringify(input.ops)
  },
  getPath(input) {
    const firstPath = firstOperationPath(input)
    return firstPath ? expandPath(firstPath) : ''
  },
  backfillObservableInput(input) {
    if ('ops' in input && Array.isArray(input.ops)) {
      for (const operation of input.ops) {
        if (typeof operation?.path === 'string') {
          operation.path = expandPath(operation.path)
        }
      }
    }
  },
  async preparePermissionMatcher(input) {
    return prepareFilePermissionMatcher(firstOperationPath(input) ?? '')
  },
  retryPermissionsInAcceptEdits: true,
  async checkPermissions(input, context) {
    const operations = normalizeOperations(input)
    const appState = context.getAppState()
    const prepared = getPreparedFileMutationSet(context, FILE_PATCH_TOOL_NAME, input)
    let firstAsk: Extract<ReturnType<typeof checkSingleFileWritePermissions>, { behavior: 'ask' }> | undefined
    let requiredAsk: typeof firstAsk
    for (const filePath of mutationPathsForOperations(operations)) {
      const target = prepared?.byPath.get(filePath)
      const resolvedPaths = target ? new Set([target.canonicalPath, target.actualPath ?? target.canonicalPath]) : []
      // The named path and the prepared destination can carry different rules.
      for (const path of [undefined, ...resolvedPaths]) {
        const decision = checkSingleFileWritePermissions(
          FilePatchTool,
          { file_path: path ?? filePath },
          context,
          path === undefined ? undefined : [path],
        )
        if (decision.behavior === 'deny') return decision
        if (decision.behavior === 'ask') {
          firstAsk ??= decision
          const reason = decision.decisionReason
          if (reason?.type === 'safetyCheck' && !reason.classifierApprovable) {
            requiredAsk = decision
          } else if (reason?.type === 'rule') {
            requiredAsk ??= decision
          }
        }
      }
    }
    const ask = requiredAsk ?? firstAsk
    if (ask) return ask
    const canonicalInput =
      context.preparedExecution?.toolName === FILE_PATCH_TOOL_NAME
        ? context.preparedExecution.input
        : input
    return {
      behavior: 'allow',
      updatedInput: canonicalInput,
      decisionReason: { type: 'mode', mode: appState.toolPermissionContext.mode },
    }
  },
  async prepareExecution(input, context?: ToolUseContext) {
    const operations = normalizeOperations(input)
    const guard = getCodeModePatchEditGuard(context?.toolUseId)
    if (guard) verifyCodeModePatchEditInput(guard, operations)
    const byPath = new Map()
    try {
      for (const path of mutationPathsForOperations(operations)) {
        byPath.set(
          path,
          isUncPath(path)
            ? {
                originalPath: path,
                canonicalPath: path,
                relativePath: path,
                pathnameLimited: true,
                async cleanup() {},
              }
            : await prepareFileMutationAuthorization(path),
        )
      }
    } catch (error) {
      await Promise.all([...byPath.values()].map(item => item.cleanup()))
      throw error
    }
    const state = bindPreparedFileInput(
      { byPath },
      input,
      value => inputSchema().parse(value),
    )
    let cleaned = false
    return {
      state,
      async cleanup() {
        if (cleaned) return
        cleaned = true
        await Promise.all([...byPath.values()].map(item => item.cleanup()))
      },
    }
  },
  renderToolUseMessage,
  renderToolResultMessage,
  renderToolUseErrorMessage,
  async validateInput(input: FilePatchToolInput, toolUseContext: ToolUseContext) {
    try {
      const operations = normalizeOperations(input)
      const preparedFiles = getPreparedFileMutationSet(
        toolUseContext,
        FILE_PATCH_TOOL_NAME,
        input,
      )
      if (!preparedFiles) {
        return {
          result: false,
          message: 'FilePatch requires prepared filesystem capabilities.',
          errorCode: 1,
        }
      }

      for (const operation of operations) {
        if (operation.type !== 'delete') {
          const nextContent = getOperationContentPreview(operation)
          for (const { path } of operationPathRefs([operation])) {
            const secretValidation = validateTeamMemorySecrets(path, nextContent)
            if (secretValidation) {
              return secretValidation
            }
          }
        }
      }

      for (const { path } of operationPathRefs(operations)) {
        const denyValidation = validateEditDenyRule(path, toolUseContext, 2)
        if (denyValidation) {
          return denyValidation
        }
        const prepared = preparedFiles.byPath.get(path)
        if (prepared) {
          for (const actualPath of [
            prepared.canonicalPath,
            ...(prepared.actualPath ? [prepared.actualPath] : []),
          ]) {
            const actualDenyValidation = validateEditDenyRule(
              actualPath,
              toolUseContext,
              2,
            )
            if (actualDenyValidation) return actualDenyValidation
          }
        }
      }

      const preparedSnapshot = new Map<string, ApplyPatchFileState>()
      for (const path of mutationPathsForOperations(operations)) {
        if (isUncPath(path)) continue
        const prepared = preparedFiles.byPath.get(path)
        if (!prepared) {
          return {
            result: false,
            message: `Missing prepared filesystem capability for ${path}.`,
            errorCode: 1,
          }
        }
        const file = await readFileForEdit(path, prepared)
        preparedSnapshot.set(path, {
          path,
          exists: file.fileExists,
          identity: file.identity,
          buffer: {
            content: file.content,
            encoding: file.encoding,
            lineEndings: file.lineEndings,
            noNewlineAtEndOfFile:
              file.content.length > 0 && !file.content.endsWith('\n'),
          },
        })
      }
      validateOperationIndependence(operations, preparedSnapshot)

      for (const operation of operations) {
        const fullFilePath = operation.path
        const prepared = preparedFiles.byPath.get(fullFilePath)
        if (!prepared) {
          return {
            result: false,
            message: `Missing prepared filesystem capability for ${fullFilePath}.`,
            errorCode: 1,
          }
        }
        if (isUncPath(fullFilePath)) continue

        const sizeValidation = prepared.existing
          ? await validateEditableFileSize(prepared.existing)
          : null
        if (sizeValidation) {
          return sizeValidation
        }

        if (operation.type === 'add') {
          if (fullFilePath.endsWith('.ipynb')) {
            return {
              result: false,
              behavior: 'ask',
              message: `Cannot create a Jupyter Notebook with ${FILE_PATCH_TOOL_NAME}. Use the Write tool to create a new .ipynb file, then use ${NOTEBOOK_EDIT_TOOL_NAME} for cell edits.`,
              errorCode: 5,
              meta: {
                code: 'PATCH_NOTEBOOK_REQUIRES_NOTEBOOK_TOOL',
                operation: 'add',
                path: fullFilePath,
              },
            }
          }
          const fileContent = prepared.existing
            ? await readFileContentForValidation(prepared.existing)
            : null
          if (fileContent !== null) {
            return {
              result: false,
              behavior: 'ask',
              message: `Cannot add ${fullFilePath} because it already exists. Use "*** Update File:" to modify it, or choose a different path.`,
              errorCode: 3,
              meta: {
                code: 'PATCH_TARGET_EXISTS',
                operation: 'add',
                path: fullFilePath,
              },
            }
          }
          continue
        }

        const fileContent = prepared.existing
          ? await readFileContentForValidation(prepared.existing)
          : null
        if (fileContent === null) {
          return {
            result: false,
            behavior: 'ask',
            message: `Cannot ${operation.type} ${fullFilePath} because it does not exist. ${FILE_PATCH_TOOL_NAME} resolved it relative to the current session working directory ${getCwd()}. Check the path, or use "*** Add File:" to create a new file.`,
            errorCode: 4,
            meta: {
              code: 'PATCH_TARGET_MISSING',
              operation: operation.type,
              path: fullFilePath,
            },
          }
        }

        if (fullFilePath.endsWith('.ipynb')) {
          return {
            result: false,
            behavior: 'ask',
            message: `File is a Jupyter Notebook. Use the ${NOTEBOOK_EDIT_TOOL_NAME} to edit this file.`,
            errorCode: 5,
          }
        }

        if (operation.type === 'delete') {
          const readState = toolUseContext.readFileState.get(fullFilePath)
          if (
            !isCompleteUnboundedRead(readState) ||
            readState.fileIdentity === undefined
          ) {
            return {
              result: false,
              behavior: 'ask',
              message: missingDeleteReadMessage(fullFilePath),
              errorCode: 7,
              meta: {
                code: 'PATCH_DELETE_REQUIRES_FULL_READ',
                operation: 'delete',
                path: fullFilePath,
              },
            }
          }
          const currentIdentity = {
            canonicalPath: prepared.canonicalPath,
            ...prepared.existing!.identity,
          }
          if (!fileIdentitiesEqual(readState.fileIdentity, currentIdentity)) {
            return {
              result: false,
              behavior: 'ask',
              message: `${FILE_UNEXPECTEDLY_MODIFIED_ERROR} The delete target snapshot for ${fullFilePath} no longer matches the stored Read identity.`,
              errorCode: 7,
              meta: {
                code: 'PATCH_SNAPSHOT_CONFLICT',
                operation: 'delete',
                path: fullFilePath,
              },
            }
          }
          continue
        }

        if (operation.type === 'update') {
          const settingsValidationResult = validateInputForSettingsFileEdit(
            operation.moveTo ?? fullFilePath,
            operation.moveTo ? '{}' : fileContent,
            () =>
              applyPatchToSingleFile(
                operation,
                currentFileState(fullFilePath, fileContent),
              ),
          )
          if (settingsValidationResult !== null) {
            return {
              ...settingsValidationResult,
              meta: {
                code: 'SETTINGS_VALIDATION_FAILED',
                operation: 'update',
                path: operation.moveTo ?? fullFilePath,
                ...(operation.moveTo
                  ? { moveTo: operation.moveTo }
                  : {}),
                hunkCount: operation.hunks.length,
              },
            }
          }
        }
      }

      for (const operation of operations) {
        if (operation.type !== 'update' || !operation.moveTo) {
          continue
        }
        const destPath = operation.moveTo

        if (destPath.endsWith('.ipynb')) {
          return {
            result: false,
            behavior: 'ask',
            message: `File is a Jupyter Notebook. Use the ${NOTEBOOK_EDIT_TOOL_NAME} to edit this file.`,
            errorCode: 5,
          }
        }

        if (isUncPath(destPath)) continue

        const destination = preparedFiles.byPath.get(destPath)
        const destContent = destination?.existing
          ? await readFileContentForValidation(destination.existing)
          : null
        if (destContent !== null) {
          return {
            result: false,
            behavior: 'ask',
            message: `Cannot move ${operation.path} to ${destPath} because the target already exists.`,
            errorCode: 6,
            meta: {
              code: 'PATCH_TARGET_EXISTS',
              operation: 'update',
              path: destPath,
              moveTo: destPath,
              hunkCount: operation.hunks.length,
            },
          }
        }
      }

      return { result: true }
    } catch (error) {
      if (error instanceof FilePatchError) {
        return {
          result: false,
          behavior: 'ask',
          message: error.message,
          errorCode: 1,
          meta: {
            code: error.code,
            patchSourceSpan: error.patchSourceSpan,
            omittedFailureCount: error.omittedFailureCount,
            ...(error.operation !== undefined
              ? { operation: error.operation }
              : {}),
            ...(error.path !== undefined ? { path: error.path } : {}),
            ...(error.moveTo !== undefined ? { moveTo: error.moveTo } : {}),
            ...(error.hunkIndex !== undefined
              ? { hunkIndex: error.hunkIndex }
              : {}),
            ...(error.hunkCount !== undefined
              ? { hunkCount: error.hunkCount }
              : {}),
            ...(error.details !== undefined ? { details: error.details } : {}),
            ...(error.diagnostics !== undefined
              ? { diagnostics: error.diagnostics }
              : {}),
          },
        }
      }
      if (error instanceof Error) {
        return {
          result: false,
          message: error.message,
          errorCode: 1,
        }
      }
      throw error
    }
  },
  async call(input, context, _, parentMessage) {
    const editGuard = getCodeModePatchEditGuard(context.toolUseId)
    const { readFileState, updateFileHistoryState } = context
    const preparedFiles = getPreparedFileMutationSet(
      context,
      FILE_PATCH_TOOL_NAME,
      input,
    )
    if (!preparedFiles) {
      throw new Error('FilePatch requires prepared filesystem capabilities')
    }
    const materializedUnc: PreparedFileMutation[] = []
    try {
      if (process.platform === 'win32') {
        for (const path of mutationPathsForOperations(normalizeOperations(input))) {
          const prepared = preparedFiles.byPath.get(path)
          if (!prepared?.pathnameLimited) continue
          const authorized = await prepareApprovedUncFileMutation(path)
          const protectedPath = [
            authorized.canonicalPath,
            ...(authorized.actualPath ? [authorized.actualPath] : []),
          ].find(actualPath =>
            validateEditDenyRule(actualPath, context, 2),
          )
          if (protectedPath !== undefined) {
            await authorized.cleanup()
            throw new Error(`Permission to edit ${protectedPath} has been denied.`)
          }
          preparedFiles.byPath.set(path, authorized)
          materializedUnc.push(authorized)
        }
      }
    } catch (error) {
      await Promise.all(materializedUnc.map(prepared => prepared.cleanup()))
      throw error
    }
    let operations: FilePatchOperation[]
    try {
      operations = normalizeOperations(input)
      if (editGuard) verifyCodeModePatchEditInput(editGuard, operations)
    } catch (error) {
      await Promise.all(materializedUnc.map(prepared => prepared.cleanup()))
      throw errorWithMutationOutcome(error, 'no-mutation')
    }

    try {
      validateOperationIndependence(operations)
    } catch (error) {
      await Promise.all(materializedUnc.map(prepared => prepared.cleanup()))
      throw errorWithMutationOutcome(error, 'no-mutation')
    }

    let releaseMutationLocks: () => Promise<void>
    try {
      releaseMutationLocks = await acquireFileMutationLocks(
        mutationPathsForOperations(operations),
      )
    } catch (error) {
      await Promise.all(materializedUnc.map(prepared => prepared.cleanup()))
      throw errorWithMutationOutcome(error, 'no-mutation')
    }

    try {
    const currentFiles = new Map<string, ApplyPatchFileState>()

    // Read-only phase: gather every affected path before mutating disk.
    for (const path of mutationPathsForOperations(operations)) {
      const {
        content,
        rawContent,
        fileExists,
        encoding,
        lineEndings,
        identity,
      } = await readFileForEdit(
        path,
        preparedFiles.byPath.get(path),
        Boolean(editGuard),
        editGuard?.snapshot.identity,
      )
      if (editGuard) verifyCodeModePatchEditSnapshot(editGuard, rawContent, identity, encoding, lineEndings)
      currentFiles.set(path, {
        path,
        exists: fileExists,
        identity,
        buffer: {
          content,
          encoding,
          lineEndings,
          noNewlineAtEndOfFile: content.length > 0 && !content.endsWith('\n'),
        },
      })
    }

    validateOperationIndependence(operations, currentFiles)

    for (const operation of operations) {
      if (operation.type !== 'delete') continue
      const readState = readFileState.get(operation.path)
      const current = currentFiles.get(operation.path)
      if (
        !isCompleteUnboundedRead(readState) ||
        readState.fileIdentity === undefined
      ) {
        throw new FilePatchError(
          missingDeleteReadMessage(operation.path),
          {
            code: 'PATCH_DELETE_REQUIRES_FULL_READ',
            path: operation.path,
            operation: 'delete',
          },
        )
      }
      if (
        current?.exists === true &&
        (current.identity === undefined ||
          !fileIdentitiesEqual(readState.fileIdentity, current.identity))
      ) {
        throw new FilePatchError(
          `${FILE_UNEXPECTEDLY_MODIFIED_ERROR} The delete target snapshot for ${operation.path} no longer matches the stored Read identity.`,
          {
            code: 'PATCH_SNAPSHOT_CONFLICT',
            path: operation.path,
            operation: 'delete',
          },
        )
      }
    }

    const moveTargetMeta = new Map<string, { encoding: BufferEncoding; lineEndings: 'LF' | 'CRLF' }>()
    for (const op of operations) {
      if (op.type === 'update' && op.moveTo) {
        const src = currentFiles.get(op.path)
        if (src) {
          moveTargetMeta.set(op.moveTo, {
            encoding: src.buffer.encoding ?? 'utf8',
            lineEndings: src.buffer.lineEndings ?? 'LF',
          })
        }
      }
    }

    const applied = applyPatchToBuffersPlanned(operations, currentFiles, {
      includeSourceText: true,
    })
    if (editGuard) {
      verifyCodeModePatchEditResult(editGuard, applied.files)
      if (editGuard.replacements === 0) {
        const output: FilePatchToolOutput = { contractVersion: 2, files: [] }
        recordCodeModePatchEditReceipt(output, editGuard)
        return { data: output }
      }
    }

    for (const file of applied.files) {
      if (file.after === null) continue
      const operation = operationForResultFile(file, operations)
      const secretFailure = validateTeamMemorySecrets(file.path, file.after)
      if (secretFailure) {
        throw new FilePatchError(secretFailure.message, {
          code: 'TEAM_MEMORY_SECRET',
          path: file.path,
          ...(operation === undefined ? {} : { operation: operation.type }),
        })
      }
    }

    validateAppliedSettings(operations, currentFiles, applied.files)

    const moveDestinations = new Set(
      operations
        .filter(
          (op): op is Extract<FilePatchOperation, { type: 'update' }> =>
            op.type === 'update' && op.moveTo !== undefined,
        )
        .map(op => op.moveTo as string),
    )
    const moveSourcePaths = new Set(
      operations
        .filter(
          (op): op is Extract<FilePatchOperation, { type: 'update' }> =>
            op.type === 'update' && op.moveTo !== undefined,
        )
        .map(op => op.path),
    )
    const filesForMutation = [
      ...applied.files.filter(file => moveDestinations.has(file.path)),
      ...applied.files.filter(
        file =>
          !moveDestinations.has(file.path) && !moveSourcePaths.has(file.path),
      ),
      ...applied.files.filter(file => moveSourcePaths.has(file.path)),
    ]
    const writtenFiles: FileMutationPublication[] = []
    let mutatingFile: ApplyPatchSuccess | undefined

    try {
      for (const file of filesForMutation) {
        mutatingFile = file
        const originalState = currentFiles.get(file.path)
        const fileOperation = operationForResultFile(file, operations)
        const moveMeta = moveTargetMeta.get(file.path)
        if (!originalState && !moveMeta) {
          continue
        }

        const encoding =
          (originalState?.exists ? originalState.buffer.encoding : undefined) ??
          moveMeta?.encoding ??
          'utf8'
        const lineEndings =
          (originalState?.exists ? originalState.buffer.lineEndings : undefined) ??
          moveMeta?.lineEndings ??
          'LF'

        // Deferred until the in-memory apply succeeded (above): create the
        // parent dir (covers a move into a not-yet-existing directory) and
        // record file history right before we touch disk.
        if (!isUncPath(file.path)) {
          await prepareFileMutation(
            preparedFiles.byPath.get(file.path)!.canonicalPath,
            updateFileHistoryState,
            parentMessage.uuid as never,
            preparedFiles.byPath.get(file.path),
          )
        }

        // Every await above yields, and `file.after` was computed from the
        // read-only phase's buffer, so a write landing in between would be
        // overwritten silently. Re-read and compare against that same buffer
        // right before touching disk. Please avoid async operations between
        // here and the mutation below to preserve atomicity.
        const preparedMutation = preparedFiles.byPath.get(file.path)
        if (!preparedMutation) {
          throw new Error(`Missing prepared filesystem capability for ${file.path}`)
        }
        const onDisk = await readFileForEdit(
          file.path, preparedMutation, Boolean(editGuard), editGuard?.snapshot.identity,
        )
        if (editGuard) {
          verifyCodeModePatchEditSnapshot(editGuard, onDisk.rawContent, onDisk.identity, onDisk.encoding, onDisk.lineEndings)
        }
        if (
          onDisk.fileExists !== (originalState?.exists ?? false) ||
          onDisk.content !== (originalState?.buffer.content ?? '') ||
          (originalState?.exists === true &&
            (originalState.identity === undefined ||
              onDisk.identity === undefined ||
              !fileIdentitiesEqual(originalState.identity, onDisk.identity)))
        ) {
          throw new FilePatchError(
            `${FILE_UNEXPECTEDLY_MODIFIED_ERROR} The execution snapshot for ${file.path} no longer matches.`,
            {
              code: 'PATCH_SNAPSHOT_CONFLICT',
              path: file.path,
              ...(fileOperation === undefined
                ? {}
                : { operation: fileOperation.type }),
              ...(fileOperation?.type === 'update'
                ? {
                    hunkCount: fileOperation.hunks.length,
                  }
                : {}),
            },
          )
        }

        if (file.type === 'delete') {
          if (originalState?.identity === undefined) {
            throw new FilePatchError(
              `${FILE_UNEXPECTEDLY_MODIFIED_ERROR} The execution snapshot for ${file.path} has no file identity.`,
              {
                code: 'PATCH_SNAPSHOT_CONFLICT',
                path: file.path,
                ...(fileOperation === undefined
                  ? {}
                  : { operation: fileOperation.type }),
                ...(fileOperation?.type === 'update'
                  ? {
                      hunkCount: fileOperation.hunks.length,
                    }
                  : {}),
              },
            )
          }
          await deleteFileWithSideEffects({
            absoluteFilePath: file.path,
            originalFileContents: file.before ?? '',
            encoding,
            lineEndings,
            readFileState,
            expectedIdentity: originalState.identity,
            preparedMutation,
            onPublished: publication => writtenFiles.push(publication),
          })
          continue
        }

        await writeFileWithSideEffects({
          absoluteFilePath: file.path,
          originalFileContents: file.before,
          updatedFile: file.after ?? '',
          encoding,
          lineEndings,
          readFileState,
          expectedIdentity: originalState?.identity,
          preparedMutation:
            preparedMutation.parent === undefined
              ? undefined
              : preparedMutation,
          onPublished: publication => writtenFiles.push(publication),
        })
      }
    } catch (error) {
      const unrestored = await rollbackAppliedFiles(writtenFiles, readFileState)
      throw errorWithMutationOutcome(
        addMutationContext(
          error,
          operationForResultFile(mutatingFile, operations),
        ),
        error instanceof ContainedPublicationPartialMutationError
          ? 'incomplete-recovery'
          : writtenFiles.length === 0
          ? 'no-mutation'
          : unrestored.length === 0
            ? 'complete-rollback'
            : 'incomplete-recovery',
        unrestored,
      )
    }

    try {
      for (const file of applied.files) {
        const op = file.type === 'add' ? 'write' : file.type === 'update' ? 'edit' : null
        if (op) {
          logFileOperation({ operation: op, tool: 'FilePatchTool', filePath: file.path })
        }
      }

      // Built field by field, never spread from the applier result: `before`/
      // `after` hold the whole file twice and this object is serialized verbatim
      // onto the transcript. Only bounded display fields belong here.
      let remainingSnippetChars = MAX_FILE_PATCH_RESULT_SNIPPET_CHARS
      const publishedPaths = parentMessage.codeMode && new Map(writtenFiles.map(publication => [
        publication.absoluteFilePath,
        publication.publishedIdentity?.canonicalPath ?? publication.preparedMutation?.canonicalPath ?? publication.absoluteFilePath,
      ]))
      const output: FilePatchToolOutput = {
        ...(applied.contractVersion === 2 ? { contractVersion: 2 as const } : {}),
        files: applied.files.map(file => {
          const patch = getPatchFromContents({
            filePath: file.path,
            oldContent: file.before ?? '',
            newContent: file.after ?? '',
          })
          const snippet = file.after === null ? {} : patchResultSnippet(
            file.after,
            patch,
            Math.min(MAX_FILE_PATCH_SNIPPET_CHARS, remainingSnippetChars),
          )
          remainingSnippetChars -= snippet.snippet?.length ?? 0
          const entry: FilePatchToolOutput['files'][number] = {
            path: publishedPaths ? publishedPaths.get(file.path) ?? file.path : file.path,
            type: file.type,
            firstLine: firstLineForLanguageDetection(file.before ?? file.after),
            structuredPatch: boundPatchLinesForPersistence(patch),
            ...snippet,
            ...(file.placements === undefined
              ? {}
              : { placements: file.placements }),
            ...(file.placementOmittedCount === undefined
              ? {}
              : { placementOmittedCount: file.placementOmittedCount }),
          }
          return entry
        }),
      }

      if (editGuard) {
        const publishedIdentity = writtenFiles[0]?.publishedIdentity
        if (!publishedIdentity) throw new Error('apply_patch could not verify publication for the exact edit.')
        editGuard.snapshot.identity = publishedIdentity
        recordCodeModePatchEditReceipt(output, editGuard)
      }
      return { data: output }
    } catch (error) {
      const unrestored = await rollbackAppliedFiles(writtenFiles, readFileState)
      throw errorWithMutationOutcome(
        addMutationContext(
          error,
          operationForResultFile(mutatingFile, operations),
          mutatingFile,
        ),
        writtenFiles.length === 0
          ? 'no-mutation'
          : unrestored.length === 0
            ? 'complete-rollback'
            : 'incomplete-recovery',
        unrestored,
      )
    }
    } catch (error) {
      throw errorWithMutationOutcome(
        error,
        error instanceof FilePatchError ? error.mutationOutcome : 'no-mutation',
      )
    } finally {
      try {
        await releaseMutationLocks()
      } finally {
        await Promise.all(materializedUnc.map(prepared => prepared.cleanup()))
      }
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    const count = output.files.length
    const noun = count === 1 ? 'file' : 'files'
    const lines = output.files.map(file => {
      const verb =
        file.type === 'add'
          ? 'Added'
          : file.type === 'delete'
            ? 'Deleted'
            : 'Updated'
      const placements = file.placements
        ?.map(placement => {
          const repairs = [
            ...(placement.forwardMatchCount === undefined ? [] : [
              `brace-only forward placement: first of ${placement.forwardMatchCount} exact matches`,
            ]),
            ...(placement.reordered ? ['applied in file order'] : []),
            ...(placement.indentationAdjustment ? [
              `indentation adjusted: ${JSON.stringify(placement.indentationAdjustment.from)} to ${JSON.stringify(placement.indentationAdjustment.to)}`,
            ] : []),
          ]
          return `hunk ${placement.hunk} at old source coordinates [${placement.oldStart}, ${placement.oldEnd})${repairs.length ? `; ${repairs.join('; ')}` : ''}`
        })
        .join(', ')
      const omitted = file.placementOmittedCount
        ? `; ${file.placementOmittedCount} more omitted`
        : ''
      const snippet = file.snippet ? `\n${file.snippet}` : ''
      const snippetsOmitted = file.snippetsOmitted
        ? `\n${file.snippetsOmitted} more change snippet${file.snippetsOmitted === 1 ? '' : 's'} omitted.`
        : ''
      return `${verb} ${file.path}${placements ? ` (${placements}${omitted})` : ''}${snippet}${snippetsOmitted}`
    })
    const detail = lines.length > 0 ? `:\n${lines.join('\n')}` : '.'
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: `Applied patch to ${count} ${noun}${detail}`,
    }
  },
} satisfies ToolDef<ReturnType<typeof inputSchema>, FilePatchToolOutput>)

function patchResultSnippet(
  content: string,
  patch: FilePatchToolOutput['files'][number]['structuredPatch'],
  maxChars: number,
): Pick<FilePatchToolOutput['files'][number], 'snippet' | 'snippetsOmitted'> {
  const fileLines = content.split(/\r?\n/)
  const parts: string[] = []
  let remaining = maxChars
  let shown = 0
  for (const hunk of patch) {
    if (remaining < 80) break
    const snippet = getSnippetAtLine(
      fileLines,
      Math.max(0, hunk.newStart - 1),
      Math.min(hunk.newLines, 16),
      2,
    )
    const text = `${parts.length ? '\n...\n' : ''}${addLineNumbers({
      content: snippet.snippet.split('\n').map(line =>
        line.length > 512 ? `${line.slice(0, 490)}… [line truncated]` : line,
      ).join('\n'),
      startLine: snippet.startLine,
    })}${hunk.newLines > 16 ? '\n… [change excerpt]' : ''}`
    const truncated = '\n… [snippet truncated]'
    const bounded = text.length > remaining
      ? text.slice(0, remaining - truncated.length) + truncated
      : text
    parts.push(bounded)
    remaining -= bounded.length
    shown++
  }
  return {
    ...(parts.length ? { snippet: parts.join('') } : {}),
    ...(shown < patch.length ? { snippetsOmitted: patch.length - shown } : {}),
  }
}

// Resolve the first target path from any shape getPath/preparePermissionMatcher
// can receive: the structured `{ ops }` arm, the raw `{ input: envelope }` arm
// (the only shape the GPT custom-tool path emits), and the synthetic
// `{ file_path }` that checkPermissions builds per target to reuse
// checkSingleFileWritePermissions. Returning '' here makes the shared write
// permission helper resolve the path to cwd, so every deny/safety/rule/
// working-directory check keys to the project dir instead of the real target —
// in acceptEdits (and the auto-mode acceptEdits fast path) that silently
// auto-allows a patch to ANY path. See
// docs/reports/2026-07-12-apply-patch-tool-review.md F1/M1.
function firstOperationPath(input: unknown): string | undefined {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const filePath = (input as { file_path?: unknown }).file_path
    if (typeof filePath === 'string') {
      return filePath || undefined
    }
  }
  try {
    const ops =
      input && typeof input === 'object' && 'input' in input
        ? parseFilePatch((input as { input: string }).input).ops
        : (input as { ops?: FilePatchOperation[] }).ops
    return ops?.[0]?.path
  } catch {
    return undefined
  }
}

function normalizeOperations(input: FilePatchToolInput): FilePatchOperation[] {
  const parsed = parseFilePatchInput(input).ops

  const operations = parsed.map(operation => {
    const path = expandPath(operation.path)

    return {
      ...operation,
      path,
      ...(operation.type === 'update' && operation.moveTo
        ? { moveTo: expandPath(operation.moveTo) }
        : {}),
    }
  })

  const seen = new Set<string>()
  for (const operation of operations) {
    const paths = [
      operation.path,
      ...(operation.type === 'update' && operation.moveTo
        ? [operation.moveTo]
        : []),
    ]
    for (const path of paths) {
      if (seen.has(path)) {
        throw new FilePatchError(
          `Patch contains overlapping mutation paths: ${path}.`,
          {
            code: 'PATCH_OVERLAPPING_PATHS',
            path,
            operation: operation.type,
            ...(operation.type === 'update' && operation.moveTo
              ? { moveTo: operation.moveTo }
              : {}),
          },
        )
      }
      seen.add(path)
    }
  }

  return operations
}

type OperationPathRef = {
  path: string
  operation: FilePatchOperation
}

function operationPathRefs(
  operations: FilePatchOperation[],
): OperationPathRef[] {
  return operations.flatMap(operation => [
    { path: operation.path, operation },
    ...(operation.type === 'update' && operation.moveTo
      ? [{ path: operation.moveTo, operation }]
      : []),
  ])
}

function validateOperationIndependence(
  operations: FilePatchOperation[],
  currentFiles?: Map<string, ApplyPatchFileState>,
): void {
  const refs = operationPathRefs(operations)
  const routes: Array<{ key: string; ref: OperationPathRef }> = []

  for (const ref of refs) {
    const key = pathRouteKey(ref.path)
    const collision = routes.find(previous => pathsOverlap(previous.key, key))
    if (collision) {
      throw new FilePatchError(
        `Patch operations use overlapping paths ${collision.ref.path} and ${ref.path}. Keep every source and move destination disjoint.`,
        {
          code: 'PATCH_OVERLAPPING_PATHS',
          path: ref.path,
          operation: ref.operation.type,
          ...(ref.operation.type === 'update' && ref.operation.moveTo
            ? { moveTo: ref.operation.moveTo }
            : {}),
        },
      )
    }
    routes.push({ key, ref })
  }

  const objects = new Map<string, OperationPathRef>()
  for (const ref of refs) {
    if (isUncPath(ref.path)) continue
    const state = currentFiles?.get(ref.path)
    let identity = state?.exists ? state.identity : undefined
    if (currentFiles === undefined) {
      try {
        identity = getFileIdentity(ref.path)
      } catch (error) {
        if (isENOENT(error)) continue
        throw error
      }
    }
    if (identity === undefined) continue

    const identityKey =
      identity.inode === 0
        ? `path:${identity.canonicalPath}`
        : `object:${identity.device}:${identity.inode}`
    const previous = objects.get(identityKey)
    if (previous) {
      throw new FilePatchError(
        `Patch paths ${previous.path} and ${ref.path} name the same filesystem object. Keep every source and move destination independent.`,
        {
          code: 'PATCH_ALIASED_PATHS',
          path: ref.path,
          operation: ref.operation.type,
          ...(ref.operation.type === 'update' && ref.operation.moveTo
            ? { moveTo: ref.operation.moveTo }
            : {}),
        },
      )
    }
    objects.set(identityKey, ref)
  }
}

function pathRouteKey(path: string): string {
  if (isUncPath(path)) return path

  const fs = getFsImplementation()
  const normalizedPath = normalize(path).normalize('NFC')
  const route =
    resolveDeepestExistingAncestorSync(fs, normalizedPath) ?? normalizedPath
  return isCaseInsensitiveDirectory(dirname(route))
    ? route.toLocaleLowerCase()
    : route
}

function pathsOverlap(first: string, second: string): boolean {
  if (first === second) return true
  return (
    first.startsWith(`${second}${sep}`) ||
    second.startsWith(`${first}${sep}`)
  )
}

function isCaseInsensitiveDirectory(directory: string): boolean {
  if (isUncPath(directory)) return false
  const fs = getFsImplementation()
  let current = directory

  while (true) {
    try {
      const parent = dirname(current)
      const currentName = basename(current)
      const variant = toggleAsciiCase(currentName)
      if (variant !== currentName) {
        const entries = fs.readdirStringSync(parent)
        if (entries.includes(variant)) return false
        try {
          fs.lstatSync(join(parent, variant))
          return true
        } catch {
          // The current directory did not reveal its case rule.
        }
      }

      const entries = fs.readdirStringSync(current)
      for (const entry of entries) {
        const entryVariant = toggleAsciiCase(entry)
        if (entryVariant === entry) continue
        if (entries.includes(entryVariant)) return false
        try {
          fs.lstatSync(join(current, entryVariant))
          return true
        } catch {
          // Try an ancestor when this directory does not reveal its case rule.
        }
      }
    } catch {
      // Continue with the nearest readable ancestor.
    }

    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function toggleAsciiCase(value: string): string {
  return value.replace(/[A-Za-z]/g, character =>
    character === character.toLowerCase()
      ? character.toUpperCase()
      : character.toLowerCase(),
  )
}

function mutationPathsForOperations(
  operations: FilePatchOperation[],
): string[] {
  return Array.from(new Set(operations.flatMap(operation => [
    operation.path,
    ...(operation.type === 'update' && operation.moveTo
      ? [operation.moveTo]
      : []),
  ])))
}

function currentFileState(path: string, content: string): ApplyPatchFileState {
  return {
    path,
    exists: true,
    buffer: {
      content,
      encoding: 'utf8',
      lineEndings: 'LF',
      noNewlineAtEndOfFile: content.length > 0 && !content.endsWith('\n'),
    },
  }
}

function applyPatchToSingleFile(
  operation: Extract<FilePatchOperation, { type: 'update' }>,
  fileState: ApplyPatchFileState,
): string {
  const result = applyPatchToBuffersPlanned(
    [operation],
    new Map([[fileState.path, fileState]]),
  )
  return (
    result.files.find(
      file => file.path === (operation.moveTo ?? operation.path) && file.after !== null,
    )?.after ?? fileState.buffer.content
  )
}

function operationForResultFile(
  file: ApplyPatchSuccess | undefined,
  operations: FilePatchOperation[],
): FilePatchOperation | undefined {
  if (file === undefined) return undefined

  if (file.type === 'delete') {
    return operations.find(
      operation =>
        operation.path === file.path &&
        (operation.type === 'delete' ||
          (operation.type === 'update' && operation.moveTo === undefined)),
    ) ??
      operations.find(
        operation =>
          operation.type === 'update' && operation.path === file.path,
      )
  }

  if (file.type === 'add') {
    return (
      operations.find(
        operation => operation.type === 'add' && operation.path === file.path,
      ) ??
      operations.find(
        operation =>
          operation.type === 'update' && operation.moveTo === file.path,
      )
    )
  }

  return operations.find(
    operation => operation.type === 'update' && operation.path === file.path,
  )
}

function validateAppliedSettings(
  operations: FilePatchOperation[],
  currentFiles: Map<string, ApplyPatchFileState>,
  files: ApplyPatchSuccess[],
): void {
  for (const file of files) {
    if (file.after === null) continue
    const operation = operationForResultFile(file, operations)
    if (operation === undefined) continue
    const before = currentFiles.get(file.path)
    const validation = validateInputForSettingsFileEdit(
      file.path,
      before?.exists === true ? before.buffer.content : '{}',
      () => file.after ?? '',
    )
    if (validation !== null) {
      throw new FilePatchError(validation.message, {
        code: 'SETTINGS_VALIDATION_FAILED',
        path: file.path,
        operation: operation.type,
        ...(operation.type === 'update' && operation.moveTo
          ? { moveTo: operation.moveTo }
          : {}),
        ...(operation.type === 'update'
          ? { hunkCount: operation.hunks.length }
          : {}),
      })
    }
  }
}

function addMutationContext(
  error: unknown,
  operation: FilePatchOperation | undefined,
  file?: ApplyPatchSuccess,
): unknown {
  if (error instanceof FilePatchError && error.operation !== undefined) {
    return error
  }

  const message = error instanceof Error ? error.message : String(error)
  if (operation === undefined) {
    return error instanceof FilePatchError
      ? error
      : new FilePatchError(message, { code: 'PATCH_MUTATION_FAILED' })
  }

  return new FilePatchError(message, {
    code:
      message.includes(FILE_UNEXPECTEDLY_MODIFIED_ERROR)
        ? 'PATCH_SNAPSHOT_CONFLICT'
        : error instanceof FilePatchError
          ? error.code
          : 'PATCH_MUTATION_FAILED',
    path: error instanceof FilePatchError ? error.path : file?.path ?? operation.path,
    operation: operation.type,
    ...(operation.type === 'update' && operation.moveTo
      ? { moveTo: operation.moveTo }
      : {}),
    ...(operation.type === 'update'
      ? {
          hunkIndex: error instanceof FilePatchError ? error.hunkIndex : undefined,
          hunkCount: operation.hunks.length,
        }
      : {}),
    ...(error instanceof FilePatchError ? { omittedFailureCount: error.omittedFailureCount, patchSourceSpan: error.patchSourceSpan } : {}),
    ...(error instanceof FilePatchError && error.details !== undefined
      ? { details: error.details }
      : {}),
    ...(error instanceof FilePatchError && error.diagnostics !== undefined
      ? { diagnostics: error.diagnostics }
      : {}),
  })
}

async function rollbackAppliedFiles(
  writtenFiles: FileMutationPublication[],
  readFileState: ToolUseContext['readFileState'],
): Promise<string[]> {
  const unrestored: string[] = []

  for (const file of [...writtenFiles].reverse()) {
    try {
      const result = await restoreFileMutation(file)
      if (result === 'conflict') {
        unrestored.push(file.absoluteFilePath)
        continue
      }

      try {
        const restoredIdentity = file.existedBefore
          ? getFileIdentity(file.absoluteFilePath)
          : undefined
        applyFileMutationSideEffects({
          publication: {
            absoluteFilePath: file.absoluteFilePath,
            beforeContent: file.afterContent,
            afterContent: file.existedBefore ? file.beforeContent : null,
            encoding: file.encoding,
            lineEndings: file.lineEndings,
            existedBefore: true,
            publishedIdentity: restoredIdentity,
          },
          readFileState,
        })
      } catch (sideEffectError) {
        logError(
          sideEffectError instanceof Error
            ? sideEffectError
            : new Error(String(sideEffectError)),
        )
      }
    } catch (rollbackError) {
      unrestored.push(file.absoluteFilePath)
      logError(
        rollbackError instanceof Error
          ? rollbackError
          : new Error(String(rollbackError)),
      )
    }
  }

  return unrestored
}

// A failing operation can name a file that was restored successfully, while
// an earlier publication remains unresolved. Preserve those names up front
// so a bounded Script receipt still identifies what to check.
function recoveryNotice(paths: readonly string[]): string {
  if (!paths.length) return ''
  let notice = `Could not restore ${paths.length} path${paths.length === 1 ? '' : 's'}.`
  for (const path of paths) {
    const item = ' ' + JSON.stringify(path)
    if (notice.length + item.length > 480) return notice + ' Additional paths omitted. '
    notice += item
  }
  return notice + ' '
}

function errorWithMutationOutcome(
  error: unknown,
  mutationOutcome: FilePatchMutationOutcome,
  unrestored: readonly string[] = [],
): FilePatchError {
  const originalMessage = recoveryNotice(unrestored) + (error instanceof Error ? error.message : String(error))
  const message =
    mutationOutcome === 'no-mutation'
      ? originalMessage.includes('No files were changed by this patch.')
        ? originalMessage
        : `${originalMessage} No files were changed by this patch.`
      : mutationOutcome === 'complete-rollback'
        ? originalMessage.includes('Patch changes were rolled back completely.')
          ? originalMessage
          : `${originalMessage} Patch changes were rolled back completely.`
        : originalMessage.includes(
              'Patch failed after changing files. Recovery was incomplete; some published changes may remain.',
            )
          ? originalMessage
          : `${originalMessage} Patch failed after changing files. Recovery was incomplete; some published changes may remain.`

  if (error instanceof FilePatchError) {
    return new FilePatchError(message, {
      code: error.code,
      path: error.path,
      operation: error.operation,
      moveTo: error.moveTo,
      hunkIndex: error.hunkIndex,
      hunkCount: error.hunkCount,
      details: error.details,
      omittedFailureCount: error.omittedFailureCount,
      patchSourceSpan: error.patchSourceSpan,
      diagnostics: error.diagnostics,
      mutationOutcome,
    })
  }
  return new FilePatchError(message, { mutationOutcome })
}

function getOperationContentPreview(operation: FilePatchOperation): string {
  switch (operation.type) {
    case 'add':
      return operation.noNewlineAtEndOfFile
        ? operation.lines.join('\n')
        : `${operation.lines.join('\n')}\n`
    case 'update':
      return operation.hunks
        .flatMap(hunk => hunk.lines)
        .filter(line => line.kind !== 'delete')
        .map(line => line.text)
        .join('\n')
    case 'delete':
      return ''
  }
}

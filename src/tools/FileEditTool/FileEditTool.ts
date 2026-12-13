import { isAbsolute, sep } from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  activateConditionalSkillsForPaths,
  addSkillDirectories,
  discoverSkillDirsForPaths,
} from '../../skills/loadSkillsDir.js'
import type { ToolUseContext } from '../../Tool.js'
import { buildTool, type ToolDef } from '../../Tool.js'
import { acquireFileMutationLock } from '../../utils/atomicFile.js'
import { getCwd } from '../../utils/cwd.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  boundPatchLinesForPersistence,
  countLinesChanged,
  firstLineForLanguageDetection,
  getPatchFromContents,
} from '../../utils/diff.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import {
  FILE_NOT_FOUND_CWD_NOTE,
  findSimilarFile,
  suggestPathUnderCwd,
} from '../../utils/file.js'
import { logFileOperation } from '../../utils/fileOperationAnalytics.js'
import {
  fetchSingleFileGitDiff,
  type ToolUseDiff,
} from '../../utils/gitDiff.js'
import { expandPath } from '../../utils/path.js'
import {
  bindPreparedFileInput,
  getPreparedFileMutation,
  prepareApprovedUncFileMutation,
  prepareFileMutationAuthorization,
} from '../../utils/fileAuthorization.js'
import { validateInputForSettingsFileEdit } from '../../utils/settings/validateEditTool.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from '../NotebookEditTool/constants.js'
import { FILE_EDIT_TOOL_NAME } from './constants.js'
import {
  applyExactCodeModeEdit,
  getCodeModeEditGuard,
  recordCodeModeEditReplacements,
  verifyCodeModeEditSnapshot,
} from './codeModeEditGuard.js'
import { getEditToolDescription } from './prompt.js'
import {
  backfillObservableFilePath,
  checkSingleFileWritePermissions,
  isUncPath,
  prepareFileMutation,
  prepareFilePermissionMatcher,
  readFileContentForValidation,
  readFileForEdit,
  validateEditableFileSize,
  validateEditDenyRule,
  validateTeamMemorySecrets,
  writeFileWithSideEffects,
} from './shared.js'
import {
  type FileEditInput,
  type FileEditOutput,
  inputSchema,
  outputSchema,
} from './types.js'
import {
  getToolUseSummary,
  renderToolResultMessage,
  renderToolUseErrorMessage,
  renderToolUseMessage,
  renderToolUseRejectedMessage,
  userFacingName,
} from './UI.js'
import {
  areFileEditsInputsEquivalent,
  applyEditToFile,
  getPatchForEdit,
  resolveEditStrings,
} from './utils.js'

export const FileEditTool = buildTool({
  name: FILE_EDIT_TOOL_NAME,
  searchHint: 'modify file contents in place',
  maxResultSizeChars: 100_000,
  strict: true,
  async description() {
    return 'A tool for editing files'
  },
  async prompt({ provider }) {
    return getEditToolDescription(provider)
  },
  userFacingName,
  getToolUseSummary,
  getActivityDescription(input) {
    const summary = getToolUseSummary(input)
    return summary ? `Editing ${summary}` : 'Editing file'
  },
  get inputSchema() {
    return inputSchema()
  },
  get outputSchema() {
    return outputSchema()
  },
  toAutoClassifierInput(input) {
    return {
      file_path: input.file_path,
      removes: input.old_string,
      adds: input.new_string,
      replaceAll: input.replace_all ?? false,
    }
  },
  getPath(input): string {
    return input.file_path
  },
  backfillObservableInput(input) {
    backfillObservableFilePath(input)
  },
  async preparePermissionMatcher({ file_path }) {
    return prepareFilePermissionMatcher(file_path)
  },
  retryPermissionsInAcceptEdits: true,
  async checkPermissions(input, context) {
    const originalDecision = checkSingleFileWritePermissions(
      FileEditTool,
      input,
      context,
    )
    if (originalDecision.behavior !== 'allow') return originalDecision
    const prepared = getPreparedFileMutation(
      context,
      FILE_EDIT_TOOL_NAME,
      input,
    )
    if (!prepared) return originalDecision
    const actualPaths = [
      ...new Set([
        prepared.canonicalPath,
        prepared.actualPath ?? prepared.canonicalPath,
      ]),
    ]
    for (const filePath of actualPaths) {
      const actualDecision = checkSingleFileWritePermissions(
        FileEditTool,
        { ...input, file_path: filePath },
        context,
        [filePath],
      )
      if (actualDecision.behavior !== 'allow') return actualDecision
    }
    return {
      ...originalDecision,
      updatedInput:
        context.preparedExecution?.toolName === FILE_EDIT_TOOL_NAME
          ? context.preparedExecution.input
          : input,
    }
  },
  async prepareExecution(input) {
    const filePath = expandPath(input.file_path)
    if (isUncPath(filePath)) {
      const state = bindPreparedFileInput(
        {
          originalPath: filePath,
          canonicalPath: filePath,
          relativePath: filePath,
          pathnameLimited: true,
          async cleanup() {},
        },
        input,
        value => inputSchema().parse(value),
      )
      return {
        state,
        cleanup() {},
      }
    }
    const prepared = await prepareFileMutationAuthorization(input.file_path)
    bindPreparedFileInput(prepared, input, value => inputSchema().parse(value))
    return { state: prepared, cleanup: prepared.cleanup }
  },
  renderToolUseMessage,
  renderToolResultMessage,
  renderToolUseRejectedMessage,
  renderToolUseErrorMessage,
  async validateInput(input: FileEditInput, toolUseContext: ToolUseContext) {
    const { file_path, old_string, new_string, replace_all = false } = input
    // Normalize paths consistently with the prepared filesystem capability.
    const fullFilePath = expandPath(file_path)
    const prepared = getPreparedFileMutation(
      toolUseContext,
      FILE_EDIT_TOOL_NAME,
      input,
    )
    if (!prepared) {
      return {
        result: false,
        message: 'FileEdit requires a prepared filesystem capability.',
        errorCode: 4,
      }
    }

    const secretValidation = validateTeamMemorySecrets(fullFilePath, new_string)
    if (secretValidation) {
      return secretValidation
    }
    const scriptEdit = getCodeModeEditGuard(toolUseContext.toolUseId)
    if (old_string === new_string && !scriptEdit) {
      return {
        result: false,
        behavior: 'ask',
        message:
          'No changes to make: old_string and new_string are exactly the same.',
        errorCode: 1,
      }
    }

    const denyValidation = validateEditDenyRule(fullFilePath, toolUseContext, 2)
    if (denyValidation) {
      return denyValidation
    }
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

    if (isUncPath(fullFilePath)) {
      return { result: true }
    }

    const sizeValidation = prepared.existing
      ? await validateEditableFileSize(prepared.existing)
      : null
    if (sizeValidation) {
      return sizeValidation
    }

    if (scriptEdit && !fullFilePath.endsWith('.ipynb')) {
      return { result: true, meta: { actualOldString: old_string } }
    }
    const fileContent = prepared.existing
      ? await readFileContentForValidation(prepared.existing)
      : null

    // File doesn't exist
    if (fileContent === null) {
      // Empty old_string on nonexistent file means new file creation — valid
      if (old_string === '') {
        return { result: true }
      }
      // Try to find a similar file with a different extension
      const similarFilename = findSimilarFile(fullFilePath)
      const cwdSuggestion = await suggestPathUnderCwd(fullFilePath)
      let message = `File does not exist. ${FILE_NOT_FOUND_CWD_NOTE} ${getCwd()}.`

      if (cwdSuggestion) {
        message += ` Did you mean ${cwdSuggestion}?`
      } else if (similarFilename) {
        message += ` Did you mean ${similarFilename}?`
      }

      return {
        result: false,
        behavior: 'ask',
        message,
        errorCode: 4,
      }
    }

    // File exists with empty old_string — only valid if file is empty
    if (old_string === '') {
      // Only reject if the file has content (for file creation attempt)
      if (fileContent.trim() !== '') {
        return {
          result: false,
          behavior: 'ask',
          message: 'Cannot create new file - file already exists.',
          errorCode: 3,
        }
      }

      // Empty file with empty old_string is valid - we're replacing empty with content
      return {
        result: true,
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

    const file = fileContent
    const resolved = resolveEditStrings(file, old_string, new_string)
    if (!resolved) {
      return {
        result: false,
        behavior: 'ask',
        message: `String to replace not found in file, ambiguous, or cannot be replaced with one consistent indentation adjustment. Use exact source text and preserve relative indentation.\nString: ${old_string}`,
        meta: {
          isFilePathAbsolute: String(isAbsolute(file_path)),
        },
        errorCode: 8,
      }
    }
    const { actualOldString, actualNewString } = resolved

    const matches = file.split(actualOldString).length - 1

    // Check if we have multiple matches but replace_all is false
    if (matches > 1 && !replace_all) {
      return {
        result: false,
        behavior: 'ask',
        message: `Found ${matches} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${old_string}`,
        meta: {
          isFilePathAbsolute: String(isAbsolute(file_path)),
          actualOldString,
        },
        errorCode: 9,
      }
    }

    // Additional validation for Claude settings files
    const settingsValidationResult = validateInputForSettingsFileEdit(
      fullFilePath,
      file,
      () => {
        // Simulate the edit to get the final content using the exact same logic as the tool
        return applyEditToFile(file, actualOldString, actualNewString, replace_all)
      },
    )

    if (settingsValidationResult !== null) {
      return settingsValidationResult
    }

    return { result: true, meta: { actualOldString } }
  },
  inputsEquivalent(input1, input2) {
    return areFileEditsInputsEquivalent(
      {
        file_path: input1.file_path,
        edits: [
          {
            old_string: input1.old_string,
            new_string: input1.new_string,
            replace_all: input1.replace_all ?? false,
          },
        ],
      },
      {
        file_path: input2.file_path,
        edits: [
          {
            old_string: input2.old_string,
            new_string: input2.new_string,
            replace_all: input2.replace_all ?? false,
          },
        ],
      },
    )
  },
  async call(
    input: FileEditInput,
    context,
    _,
    parentMessage,
  ) {
    const {
      readFileState,
      userModified,
      updateFileHistoryState,
      dynamicSkillDirTriggers,
    } = context
    let prepared = getPreparedFileMutation(
      context,
      FILE_EDIT_TOOL_NAME,
      input,
    )
    if (!prepared) {
      throw new Error('FileEdit requires a prepared filesystem capability')
    }
    const { file_path, old_string, new_string, replace_all = false } = input

    const scriptEdit = getCodeModeEditGuard(context.toolUseId)
    const batchGuard = scriptEdit && scriptEdit !== true ? scriptEdit : undefined
    const absoluteFilePath = expandPath(file_path)
    const materializedUnc =
      prepared.pathnameLimited && process.platform === 'win32'
    if (materializedUnc) {
      prepared = await prepareApprovedUncFileMutation(absoluteFilePath)
      for (const actualPath of [
        prepared.canonicalPath,
        ...(prepared.actualPath ? [prepared.actualPath] : []),
      ]) {
        const actualDeny = validateEditDenyRule(actualPath, context, 2)
        if (actualDeny) {
          await prepared.cleanup()
          throw new Error(actualDeny.message)
        }
      }
    }

    let releaseMutationLock: (() => Promise<void>) | undefined
    try {
    // Discover skills from this file's path (fire-and-forget, non-blocking)
    // Skip in simple mode - no skills available
    const cwd = getCwd()
    if (!isEnvTruthy(process.env.CLAUDE_CODE_SIMPLE)) {
      const newSkillDirs = await discoverSkillDirsForPaths(
        [prepared.canonicalPath],
        cwd,
      )
      if (newSkillDirs.length > 0) {
        // Store discovered dirs for attachment display
        for (const dir of newSkillDirs) {
          dynamicSkillDirTriggers?.add(dir)
        }
        // Don't await - let skill loading happen in the background
        addSkillDirectories(newSkillDirs).catch(() => {})
      }

      // Activate conditional skills whose path patterns match this file
      activateConditionalSkillsForPaths([prepared.canonicalPath], cwd)
    }

    releaseMutationLock = await acquireFileMutationLock(absoluteFilePath)
    } catch (error) {
      if (materializedUnc) await prepared.cleanup()
      throw error
    }
    try {
      if (!scriptEdit) {
        await prepareFileMutation(prepared.canonicalPath, updateFileHistoryState, parentMessage.uuid as never, prepared)
      }

    // Match against the execution snapshot; publication verifies its identity.
    const {
      content: originalFileContents,
      rawContent,
      fileExists,
      encoding,
      lineEndings: endings,
        identity,
    } = await readFileForEdit(
      absoluteFilePath, prepared, Boolean(scriptEdit), batchGuard?.snapshot.identity,
    )

    let actualOldString: string
    let actualNewString: string
    let indentationAdjustment: FileEditOutput['indentationAdjustment']
    let replacements = 0
    let patch: ReturnType<typeof getPatchFromContents>
    let updatedFile: string
    const exactText = fileExists ? rawContent : ''
    if (scriptEdit) {
      if (absoluteFilePath.endsWith('.ipynb')) throw new Error(`Use ${NOTEBOOK_EDIT_TOOL_NAME} to edit this notebook.`)
      if (exactText === undefined) throw new Error('Edit could not verify the exact file text.')
      if (batchGuard) {
        if (old_string !== batchGuard.input.old_string || new_string !== batchGuard.input.new_string ||
            replace_all !== (batchGuard.input.replace_all ?? false)) {
          throw new Error('Edit input changed after batch preflight.')
        }
        verifyCodeModeEditSnapshot(batchGuard, exactText, identity)
      }
      const edit = applyExactCodeModeEdit(exactText, old_string, new_string, replace_all, Boolean(batchGuard), encoding)
      if (batchGuard && edit.replacements !== batchGuard.replacements) throw new Error('Batch edit count changed after preflight.')
      if (edit.replacements) {
        const settingsValidation = validateInputForSettingsFileEdit(absoluteFilePath, exactText, () => edit.text)
        if (settingsValidation && !settingsValidation.result) throw new Error(settingsValidation.message)
      }
      updatedFile = edit.text
      replacements = edit.replacements
      actualOldString = old_string
      actualNewString = new_string
      patch = replacements ? getPatchFromContents({ filePath: absoluteFilePath, oldContent: exactText, newContent: updatedFile }) : []
    } else {
      const resolved = resolveEditStrings(originalFileContents, old_string, new_string)
      if (!resolved) {
        throw new Error('String to replace not found in file, ambiguous, or cannot be replaced with one consistent indentation adjustment. Use exact source text and preserve relative indentation.')
      }
      actualOldString = resolved.actualOldString
      actualNewString = resolved.actualNewString
      indentationAdjustment = resolved.indentationAdjustment
      if (old_string !== '' && !replace_all) {
        const matches = originalFileContents.split(actualOldString).length - 1
        if (matches !== 1) {
          throw new Error(`Found ${matches} matches of the string to replace. Provide more context to identify one occurrence.`)
        }
      }
      const edit = getPatchForEdit({
        filePath: absoluteFilePath,
        fileContents: originalFileContents,
        oldString: actualOldString,
        newString: actualNewString,
        replaceAll: replace_all,
      })
      patch = edit.patch
      updatedFile = edit.updatedFile
    }

    if (scriptEdit && replacements === 0) {
      const data: FileEditOutput = {
        filePath: prepared.canonicalPath === absoluteFilePath ? file_path : prepared.canonicalPath,
        oldString: actualOldString,
        newString: actualNewString,
        firstLine: firstLineForLanguageDetection(exactText!),
        structuredPatch: [],
        userModified: userModified ?? false,
        replaceAll: replace_all,
        noChange: true,
      }
      recordCodeModeEditReplacements(data, 0)
      return { data }
    }
    if (scriptEdit) {
      await prepareFileMutation(prepared.canonicalPath, updateFileHistoryState, parentMessage.uuid as never, prepared)
    }
    const publication = await writeFileWithSideEffects({
      absoluteFilePath,
      originalFileContents: scriptEdit ? (fileExists ? exactText! : null) : originalFileContents,
      updatedFile,
      encoding,
      lineEndings: scriptEdit ? 'LF' : endings,
      readFileState,
      expectedIdentity: fileExists ? identity : undefined,
      preparedMutation: prepared.parent === undefined ? undefined : prepared,
    })
    if (batchGuard && publication.publishedIdentity) batchGuard.snapshot.identity = publication.publishedIdentity

    // 7. Log events
    if (absoluteFilePath.endsWith(`${sep}CLAUDE.md`)) {
      logEvent('tengu_write_claudemd', {})
    }
    countLinesChanged(patch)

    logFileOperation({
      operation: 'edit',
      tool: 'FileEditTool',
      filePath: absoluteFilePath,
    })

    logEvent('tengu_edit_string_lengths', {
      oldStringBytes: Buffer.byteLength(old_string, 'utf8'),
      newStringBytes: Buffer.byteLength(new_string, 'utf8'),
      replaceAll: replace_all,
    })

    let gitDiff: ToolUseDiff | undefined
    if (
      isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_quartz_lantern', false)
    ) {
      const startTime = Date.now()
      const diff = await fetchSingleFileGitDiff(absoluteFilePath)
      if (diff) gitDiff = diff
      logEvent('tengu_tool_use_diff_computed', {
        isEditTool: true,
        durationMs: Date.now() - startTime,
        hasDiff: !!diff,
      })
    }

    // 8. Yield result
    // This object is serialized verbatim onto the transcript JSONL, so it
    // carries the compact diff plus the one line language detection keys off,
    // never the whole pre-edit file: `originalFile` held a full copy of every
    // edited file and only ever reached ColorDiff's prefixContent, which the
    // renderer voids (src/native-ts/color-diff/index.ts:868).
    const publishedPath = publication.publishedIdentity?.canonicalPath ?? prepared.canonicalPath
    const usePublishedPath = parentMessage.codeMode && (
      publishedPath !== absoluteFilePath ||
      file_path.trim() !== file_path ||
      file_path.normalize('NFC') !== file_path
    )
    const data = {
      filePath: usePublishedPath ? publishedPath : file_path,
      oldString: actualOldString,
      newString: actualNewString,
      firstLine: firstLineForLanguageDetection(originalFileContents),
      structuredPatch: boundPatchLinesForPersistence(patch),
      userModified: userModified ?? false,
      replaceAll: replace_all,
      ...(indentationAdjustment ? { indentationAdjustment } : {}),
      ...(gitDiff && { gitDiff }),
    }
    if (scriptEdit) recordCodeModeEditReplacements(data, replacements)
    return {
      data,
      }
    } finally {
      try {
        await releaseMutationLock?.()
      } finally {
        if (materializedUnc) await prepared.cleanup()
      }
    }
  },
  mapToolResultToToolResultBlockParam(data: FileEditOutput, toolUseID) {
    const { filePath, userModified, replaceAll } = data
    if (data.noChange) return { tool_use_id: toolUseID, type: 'tool_result', content: `No changes needed in ${filePath}.` }
    const modifiedNote = userModified
      ? '.  The user modified your proposed changes before accepting them. '
      : ''
    const indentationNote = data.indentationAdjustment
      ? ` Leading indentation was adjusted consistently from ${JSON.stringify(data.indentationAdjustment.from)} to ${JSON.stringify(data.indentationAdjustment.to)} on nonblank replacement lines.`
      : ''

    if (replaceAll) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: `The file ${filePath} has been updated${modifiedNote}. All occurrences were successfully replaced.${indentationNote}`,
      }
    }

    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: `The file ${filePath} has been updated successfully${modifiedNote}.${indentationNote}`,
    }
  },
} satisfies ToolDef<ReturnType<typeof inputSchema>, FileEditOutput>)


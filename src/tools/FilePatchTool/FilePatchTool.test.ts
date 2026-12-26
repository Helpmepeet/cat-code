import {
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, test } from 'bun:test'
import { diagnosticTracker } from '../../services/diagnosticTracking.js'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import { localScriptsForReview } from '../../utils/permissions/localScriptEvidence.js'
import { getFileIdentity } from '../../utils/file.js'
import {
  getFsImplementation,
  setFsImplementation,
} from '../../utils/fsOperations.js'
import { FILE_UNEXPECTEDLY_MODIFIED_ERROR } from '../FileEditTool/constants.js'
import { FilePatchTool } from './FilePatchTool.js'
import {
  getFilePatchToolDescription,
  getPlannedFilePatchToolDescription,
} from './prompt.js'
import {
  FilePatchError,
  MAX_FILE_PATCH_RESULT_SNIPPET_CHARS,
  MAX_FILE_PATCH_SNIPPET_CHARS,
  type FilePatchOperation,
} from './types.js'

const tempDirs: string[] = []
const realBeforeFileEdited = diagnosticTracker.beforeFileEdited
const originalFsImplementation = getFsImplementation()

afterEach(() => {
  diagnosticTracker.beforeFileEdited = realBeforeFileEdited
  setFsImplementation(originalFsImplementation)
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'file-patch-tool-'))
  tempDirs.push(dir)
  return dir
}

function callPatch(
  patch: string,
  readFileState = createFileStateCacheWithSizeLimit(10),
  beforeCall?: (state: unknown) => void,
) {
  const input = { input: patch }
  const context = {
    readFileState,
    updateFileHistoryState: () => undefined,
  }
  return callPatchPreparedInput(input, context, beforeCall)
}

function callPatchPreparedInput(
  input: Record<string, unknown>,
  context: Record<string, unknown>,
  beforeCall?: (state: unknown) => void,
) {
  return FilePatchTool.prepareExecution!(input as never).then(
    prepared => {
      Object.assign(context, {
        preparedExecution: {
          toolName: FilePatchTool.name,
          input,
          state: prepared.state,
        },
      })
      beforeCall?.(prepared.state)
      return FilePatchTool.call(
        input as never,
        context as never,
        undefined as never,
        { uuid: 'test-parent' } as never,
      ).finally(prepared.cleanup)
    },
  )
}

async function validatePreparedPatch(
  input: Record<string, unknown>,
  context: Record<string, unknown>,
) {
  const prepared = await FilePatchTool.prepareExecution!(input as never)
  Object.assign(context, {
    preparedExecution: {
      toolName: FilePatchTool.name,
      input,
      state: prepared.state,
    },
  })
  try {
    return await FilePatchTool.validateInput(input as never, context as never)
  } finally {
    await prepared.cleanup()
  }
}

// prepareFileMutation awaits an IDE round trip, a mkdir and a file-history
// write before the tool touches disk. Standing in for the first of those
// awaits lands an external write in exactly the window a concurrent editor,
// formatter or agent session would hit, with no sleep and no IDE connection.
function externalWriteDuringMutationPrep(
  onNthCall: number,
  write: () => void,
): void {
  let calls = 0
  diagnosticTracker.beforeFileEdited = async () => {
    calls += 1
    if (calls === onNthCall) {
      write()
    }
  }
}

const FIRST_ORIGINAL = 'alpha\nbeta\ngamma\n'
const FIRST_PATCHED = 'alpha\nbeta patched\ngamma\n'
const SECOND_ORIGINAL = 'one\ntwo\nthree\n'

function updateFirst(path: string): string {
  return `*** Update File: ${path}
@@
 alpha
-beta
+beta patched
 gamma
`
}

function updateSecond(path: string): string {
  return `*** Update File: ${path}
@@
 one
-two
+two patched
 three
`
}

function seedFullRead(
  path: string,
  content: string,
  overrides: Record<string, unknown> = {},
) {
  const readFileState = createFileStateCacheWithSizeLimit(10)
  readFileState.set(path, {
    content,
    timestamp: Math.floor(Date.now()),
    offset: 1,
    limit: undefined,
    isWriteAuthorizedRead: true,
    fileIdentity: getFileIdentity(path),
    ...overrides,
  })
  return readFileState
}

function validationContext(readFileState = createFileStateCacheWithSizeLimit(10)) {
  return {
    readFileState,
    getAppState: () => ({
      toolPermissionContext: {
        mode: 'default',
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: true,
      },
    }),
  } as never
}

describe('FilePatchTool concurrent write safety', () => {
  test('move validation does not reopen a destination introduced after preparation', async () => {
    const dir = makeTempDir()
    const source = join(dir, 'source.txt')
    const destination = join(dir, 'destination.txt')
    const outside = join(dir, 'outside.txt')
    writeFileSync(source, 'old\n')
    writeFileSync(outside, 'outside-marker\n')
    const input = {
      input: `*** Begin Patch
*** Update File: ${source}
*** Move to: ${destination}
@@
-old
+new
*** End Patch`,
    }
    const context = {
      ...(validationContext(seedFullRead(source, 'old\n')) as Record<string, unknown>),
      updateFileHistoryState: () => undefined,
    }
    const prepared = await FilePatchTool.prepareExecution!(input as never)
    Object.assign(context, {
      preparedExecution: {
        toolName: FilePatchTool.name,
        input,
        state: prepared.state,
      },
    })
    symlinkSync(outside, destination)
    try {
      const validation = await FilePatchTool.validateInput(
        input as never,
        context as never,
      )
      expect(validation.result).toBe(true)
      await expect(
        FilePatchTool.call(
          input as never,
          context as never,
          undefined as never,
          { uuid: 'test-parent' } as never,
        ),
      ).rejects.toThrow()
      expect(readFileSync(outside, 'utf8')).toBe('outside-marker\n')
      expect(readFileSync(source, 'utf8')).toBe('old\n')
    } finally {
      await prepared.cleanup()
    }
  })

  test('compound actual-path checks preserve the original patch input shape', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'permission-shape.txt')
    writeFileSync(filePath, 'before\n')
    const input = {
      input: `*** Begin Patch
*** Update File: ${filePath}
@@
 before
-before
+after
*** End Patch`,
    }
    const permissionContext = {
      mode: 'acceptEdits',
      additionalWorkingDirectories: new Map([[dir, dir]]),
      alwaysAllowRules: {},
      alwaysDenyRules: {},
      alwaysAskRules: {},
      isBypassPermissionsModeAvailable: true,
    }
    const context = {
      readFileState: createFileStateCacheWithSizeLimit(10),
      getAppState: () => ({ toolPermissionContext: permissionContext }),
    }
    const prepared = await FilePatchTool.prepareExecution!(input as never)
    Object.assign(context, {
      preparedExecution: {
        toolName: FilePatchTool.name,
        input,
        state: prepared.state,
      },
    })
    try {
      const parsed = FilePatchTool.inputSchema.parse(input)
      const decision = await FilePatchTool.checkPermissions(
        parsed as never,
        context as never,
      )
      expect(decision.behavior).toBe('allow')
      if (decision.behavior === 'allow') {
        expect(decision.updatedInput).toBe(input)
      }
    } finally {
      await prepared.cleanup()
    }
  })

  test('an add remains beneath its prepared parent after a symlink swap', async () => {
    const base = makeTempDir()
    const allowed = join(base, 'allowed')
    const outside = join(base, 'outside')
    const alias = join(base, 'parent-link')
    mkdirSync(allowed)
    mkdirSync(outside)
    symlinkSync(allowed, alias)
    const input = {
      ops: [
        {
          type: 'add' as const,
          path: join(alias, 'nested', 'deep', 'created.txt'),
          lines: ['safe'],
          noNewlineAtEndOfFile: false,
        },
      ],
    }
    const context = {
      readFileState: createFileStateCacheWithSizeLimit(10),
      updateFileHistoryState: () => undefined,
    }
    const prepared = await FilePatchTool.prepareExecution!(input as never)
    Object.assign(context, {
      preparedExecution: {
        toolName: FilePatchTool.name,
        input,
        state: prepared.state,
      },
    })
    try {
      rmSync(alias)
      symlinkSync(outside, alias)
      await FilePatchTool.call(
        input as never,
        context as never,
        undefined,
        { uuid: 'test-parent' } as never,
      )
      expect(
        readFileSync(join(allowed, 'nested', 'deep', 'created.txt'), 'utf8'),
      ).toBe('safe\n')
      expect(
        existsSync(join(outside, 'nested', 'deep', 'created.txt')),
      ).toBe(false)
    } finally {
      await prepared.cleanup()
    }
  })

  test('applies the patch when nothing else touches the file', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'target.txt')
    writeFileSync(filePath, FIRST_ORIGINAL)

    await callPatch(
      `*** Begin Patch\n${updateFirst(filePath)}*** End Patch\n`,
    )

    expect(readFileSync(filePath, 'utf8')).toBe(FIRST_PATCHED)
  })

  test('uses the complete-envelope planner in the production call', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'later-hunk-fence.txt')
    writeFileSync(filePath, 'x\nkeep\nx\nfence\n')

    await callPatch(`*** Begin Patch
*** Update File: ${filePath}
@@
 x
+changed
@@
 x
 fence
+later
*** End Patch
`)

    expect(readFileSync(filePath, 'utf8')).toBe(
      'x\nchanged\nkeep\nx\nfence\nlater\n',
    )
  })

  test('uses the current snapshot when the read cache is stale', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'stale-cache.txt')
    const current = 'alpha\nbeta from shell\ngamma\n'
    writeFileSync(filePath, current)

    const readFileState = createFileStateCacheWithSizeLimit(10)
    readFileState.set(filePath, {
      content: FIRST_ORIGINAL,
      timestamp: Math.floor(Date.now()) - 60_000,
      offset: 1,
      limit: undefined,
      isWriteAuthorizedRead: true,
      fileIdentity: getFileIdentity(filePath),
    })

    const validation = await validatePreparedPatch(
      {
        ops: [
          {
            type: 'update',
            path: filePath,
            hunks: [
              {
                scopeHints: [],
                lines: [
                  { kind: 'context', text: 'alpha' },
                  { kind: 'delete', text: 'beta from shell' },
                  { kind: 'add', text: 'beta patched' },
                  { kind: 'context', text: 'gamma' },
                ],
                isEndOfFile: false,
                noNewlineAtEndOfFile: false,
              },
            ],
          },
        ],
      },
      validationContext(readFileState),
    )
    expect(validation.result).toBe(true)

    await callPatch(
      `*** Begin Patch
*** Update File: ${filePath}
@@
 alpha
-beta from shell
+beta patched
 gamma
*** End Patch
`,
      readFileState,
    )

    expect(readFileSync(filePath, 'utf8')).toBe(FIRST_PATCHED)
  })

  test('allows a current update after a same-session shell-style mutation', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'shell-mutated.txt')
    writeFileSync(filePath, FIRST_ORIGINAL)
    const readFileState = seedFullRead(filePath, FIRST_ORIGINAL)

    writeFileSync(filePath, 'alpha\nbeta changed by shell\ngamma\n')
    await callPatch(
      `*** Begin Patch
*** Update File: ${filePath}
@@
 alpha
-beta changed by shell
+beta patched
 gamma
*** End Patch
`,
      readFileState,
    )

    expect(readFileSync(filePath, 'utf8')).toBe(FIRST_PATCHED)
  })

  test('fails when the current snapshot has no applicable anchor', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'missing-anchor.txt')
    writeFileSync(filePath, 'alpha\nreplacement\ngamma\n')

    let error: unknown
    try {
      await callPatch(
        `*** Begin Patch
*** Update File: ${filePath}
@@
 alpha
-beta
+beta patched
 gamma
*** End Patch
`,
      )
    } catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(FilePatchError)
    expect((error as FilePatchError).code).toBe('PATCH_ANCHOR_NOT_FOUND')
    expect((error as FilePatchError).message).toContain(
      'does not occur in the immutable source snapshot',
    )
    expect((error as FilePatchError).message).not.toContain('read cache')
    expect(readFileSync(filePath, 'utf8')).toBe('alpha\nreplacement\ngamma\n')
  })

  test('cache presence and eviction do not alter a current successful update', async () => {
    const dir = makeTempDir()
    const cachedPath = join(dir, 'cached.txt')
    const evictedPath = join(dir, 'evicted.txt')
    writeFileSync(cachedPath, FIRST_ORIGINAL)
    writeFileSync(evictedPath, FIRST_ORIGINAL)

    const cachedState = seedFullRead(cachedPath, FIRST_ORIGINAL)
    const evictedState = createFileStateCacheWithSizeLimit(1)
    evictedState.set(evictedPath, {
      content: 'unrelated cache entry',
      timestamp: Date.now(),
      offset: 1,
      limit: undefined,
      isWriteAuthorizedRead: true,
    })
    evictedState.set(join(dir, 'evicted-other.txt'), {
      content: 'another entry',
      timestamp: Date.now(),
      offset: 1,
      limit: undefined,
      isWriteAuthorizedRead: true,
    })

    const patchFor = (path: string) => `*** Begin Patch
*** Update File: ${path}
@@
 alpha
-beta
+beta patched
 gamma
*** End Patch
`
    await callPatch(patchFor(cachedPath), cachedState)
    await callPatch(patchFor(evictedPath), evictedState)

    expect(readFileSync(cachedPath, 'utf8')).toBe(FIRST_PATCHED)
    expect(readFileSync(evictedPath, 'utf8')).toBe(FIRST_PATCHED)
  })

  test('preserves the source line-ending style while publishing an update', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'crlf.txt')
    writeFileSync(filePath, 'alpha\r\nbeta\r\ngamma\r\n')

    await callPatch(`*** Begin Patch
*** Update File: ${filePath}
@@
 alpha
-beta
+beta patched
 gamma
*** End Patch
`)

    expect(readFileSync(filePath, 'utf8')).toBe(
      'alpha\r\nbeta patched\r\ngamma\r\n',
    )
  })

  // The re-read compares against the read-only phase's snapshot, and these two
  // shapes have no snapshot entry (a move destination) or an absent one (an
  // add), so they are where a wrong comparison would reject valid work.
  test('still adds a new file and still moves one', async () => {
    const dir = makeTempDir()
    const sourcePath = join(dir, 'source.txt')
    const movedPath = join(dir, 'nested', 'moved.txt')
    const addedPath = join(dir, 'added.txt')
    writeFileSync(sourcePath, FIRST_ORIGINAL)

    await callPatch(`*** Begin Patch
*** Update File: ${sourcePath}
*** Move to: ${movedPath}
@@
 alpha
-beta
+beta patched
 gamma
*** Add File: ${addedPath}
+created
*** End Patch
`)

    expect(readFileSync(movedPath, 'utf8')).toBe(FIRST_PATCHED)
    expect(readFileSync(addedPath, 'utf8')).toBe('created\n')
    expect(() => readFileSync(sourcePath, 'utf8')).toThrow()
  })

  test('keeps a write that lands while the tool waits to mutate', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'target.txt')
    writeFileSync(filePath, FIRST_ORIGINAL)

    const external = 'alpha\nbeta rewritten elsewhere\ngamma\n'
    externalWriteDuringMutationPrep(1, () => writeFileSync(filePath, external))

    await expect(
      callPatch(`*** Begin Patch\n${updateFirst(filePath)}*** End Patch\n`),
    ).rejects.toThrow(FILE_UNEXPECTEDLY_MODIFIED_ERROR)

    // The patch was computed from the pre-write content, so applying it would
    // have silently discarded the external change.
    expect(readFileSync(filePath, 'utf8')).toBe(external)
  })

  test('rolls the already-written file back when a later file changes', async () => {
    const dir = makeTempDir()
    const firstPath = join(dir, 'first.txt')
    const secondPath = join(dir, 'second.txt')
    writeFileSync(firstPath, FIRST_ORIGINAL)
    writeFileSync(secondPath, SECOND_ORIGINAL)

    const external = 'one\ntwo rewritten elsewhere\nthree\n'
    externalWriteDuringMutationPrep(2, () =>
      writeFileSync(secondPath, external),
    )

    let error: unknown
    try {
      await callPatch(
        `*** Begin Patch\n${updateFirst(firstPath)}${updateSecond(
          secondPath,
        )}*** End Patch\n`,
      )
    } catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(FilePatchError)
    expect((error as Error).message).toContain(
      FILE_UNEXPECTEDLY_MODIFIED_ERROR,
    )
    expect((error as FilePatchError).mutationOutcome).toBe('complete-rollback')
    expect((error as Error).message).not.toContain('No files were changed')
    expect(
      ((error as Error).message.match(/Patch changes were rolled back completely\./g) ??
        []),
    ).toHaveLength(1)
    expect(readFileSync(firstPath, 'utf8')).toBe(FIRST_ORIGINAL)
    expect(readFileSync(secondPath, 'utf8')).toBe(external)
  })

  test('preserves an intervening edit when recovery sees a changed file', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'target.txt')
    writeFileSync(filePath, FIRST_ORIGINAL)
    const external = 'alpha\nedited during recovery\ngamma\n'
    const readFileState = createFileStateCacheWithSizeLimit(10)
    const originalSet = readFileState.set.bind(readFileState)
    let observerFailed = false
    readFileState.set = ((path, state) => {
      if (!observerFailed) {
        observerFailed = true
        writeFileSync(path, external)
        throw new Error('observer failed after publication')
      }
      return originalSet(path, state)
    }) as typeof readFileState.set

    let error: unknown
    try {
      await callPatch(
        `*** Begin Patch\n${updateFirst(filePath)}*** End Patch\n`,
        readFileState,
      )
    } catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(FilePatchError)
    expect((error as FilePatchError).mutationOutcome).toBe(
      'incomplete-recovery',
    )
    expect((error as Error).message).not.toContain('No files were changed')
    expect(readFileSync(filePath, 'utf8')).toBe(external)
  })

  test('records a publication before a post-write observer can fail', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'observer.txt')
    writeFileSync(filePath, FIRST_ORIGINAL)
    const readFileState = createFileStateCacheWithSizeLimit(10)
    const originalSet = readFileState.set.bind(readFileState)
    let observerFailed = false
    readFileState.set = ((path, state) => {
      if (!observerFailed) {
        observerFailed = true
        throw new Error('observer failed after publication')
      }
      return originalSet(path, state)
    }) as typeof readFileState.set

    let error: unknown
    try {
      await callPatch(
        `*** Begin Patch\n${updateFirst(filePath)}*** End Patch\n`,
        readFileState,
      )
    } catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(FilePatchError)
    expect((error as FilePatchError).mutationOutcome).toBe(
      'complete-rollback',
    )
    expect(readFileSync(filePath, 'utf8')).toBe(FIRST_ORIGINAL)
    expect(localScriptsForReview(readFileState, 'bash observer.txt', dir)).toEqual([])
  })

  test('preserves a replacement at a newly created path during recovery', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'created.txt')
    const external = 'replacement from another writer\n'
    const readFileState = createFileStateCacheWithSizeLimit(10)
    const originalSet = readFileState.set.bind(readFileState)
    let observerFailed = false
    readFileState.set = ((path, state) => {
      if (!observerFailed) {
        observerFailed = true
        writeFileSync(path, external)
        throw new Error('observer failed after publication')
      }
      return originalSet(path, state)
    }) as typeof readFileState.set

    let error: unknown
    try {
      await callPatch(
        `*** Begin Patch\n*** Add File: ${filePath}\n+created\n*** End Patch\n`,
        readFileState,
      )
    } catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(FilePatchError)
    expect((error as FilePatchError).mutationOutcome).toBe(
      'incomplete-recovery',
    )
    expect(readFileSync(filePath, 'utf8')).toBe(external)
  })

  test('does not overwrite a file that reappears while restoring a deletion', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'deleted.txt')
    writeFileSync(filePath, 'original\n')
    const external = 'replacement after deletion\n'
    const readFileState = createFileStateCacheWithSizeLimit(10)
    readFileState.set(filePath, {
      content: 'original\n',
      timestamp: Math.floor(Date.now()),
      offset: 1,
      limit: undefined,
      isWriteAuthorizedRead: true,
      fileIdentity: getFileIdentity(filePath),
    })
    const originalDelete = readFileState.delete.bind(readFileState)
    let observerFailed = false
    readFileState.delete = path => {
      if (!observerFailed) {
        observerFailed = true
        writeFileSync(path, external)
        throw new Error('observer failed after deletion')
      }
      return originalDelete(path)
    }

    let error: unknown
    try {
      await callPatch(
        `*** Begin Patch\n*** Delete File: ${filePath}\n*** End Patch\n`,
        readFileState,
      )
    } catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(FilePatchError)
    expect((error as FilePatchError).mutationOutcome).toBe(
      'incomplete-recovery',
    )
    expect(readFileSync(filePath, 'utf8')).toBe(external)
  })

  test.each([false, true])('explains bare delete requirements with a prior Script Read: %s', async readInScript => {
    const dir = makeTempDir()
    const filePath = join(dir, 'read-in-script.txt')
    writeFileSync(filePath, 'content\n')
    const readFileState = readInScript
      ? seedFullRead(filePath, 'content\n', { isWriteAuthorizedRead: false })
      : createFileStateCacheWithSizeLimit(10)
    const message = `Cannot delete ${filePath}. Delete File requires a complete, unbounded model-visible Read from the beginning with file identity recorded. Only a standalone Read qualifies. Repeating Read inside Script cannot satisfy this check.`

    const result = await validatePreparedPatch(
      { ops: [{ type: 'delete', path: filePath }] },
      validationContext(readFileState),
    )

    expect(result).toMatchObject({
      result: false,
      errorCode: 7,
      message,
      meta: { code: 'PATCH_DELETE_REQUIRES_FULL_READ' },
    })
    await expect(
      callPatch(
        `*** Begin Patch\n*** Delete File: ${filePath}\n*** End Patch\n`,
        readFileState,
      ),
    ).rejects.toMatchObject({
      code: 'PATCH_DELETE_REQUIRES_FULL_READ',
      message: `${message} No files were changed by this patch.`,
    })
    expect(readFileSync(filePath, 'utf8')).toBe('content\n')
  })

  test('rejects partial and stale bare-delete read identities', async () => {
    const dir = makeTempDir()
    const partialPath = join(dir, 'partial.txt')
    const stalePath = join(dir, 'stale.txt')
    writeFileSync(partialPath, 'partial\n')
    writeFileSync(stalePath, 'before\n')

    const partialState = seedFullRead(partialPath, 'partial\n', {
      isPartialView: true,
    })
    const partialResult = await validatePreparedPatch(
      { ops: [{ type: 'delete', path: partialPath }] },
      validationContext(partialState),
    )
    expect(partialResult.result).toBe(false)
    expect(
      (partialResult as { meta?: { code?: string } }).meta?.code,
    ).toBe('PATCH_DELETE_REQUIRES_FULL_READ')

    const staleState = seedFullRead(stalePath, 'before\n')
    writeFileSync(stalePath, 'after\n')
    const staleResult = await validatePreparedPatch(
      { ops: [{ type: 'delete', path: stalePath }] },
      validationContext(staleState),
    )
    expect(staleResult.result).toBe(false)
    expect((staleResult as { meta?: { code?: string } }).meta?.code).toBe(
      'PATCH_SNAPSHOT_CONFLICT',
    )

    let error: unknown
    try {
      await callPatch(
        `*** Begin Patch
*** Delete File: ${stalePath}
*** End Patch
`,
        staleState,
      )
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(FilePatchError)
    expect((error as FilePatchError).code).toBe('PATCH_SNAPSHOT_CONFLICT')
    expect(existsSync(stalePath)).toBe(true)
  })

  test('deletes after an exact complete read and identity recheck', async () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'delete.txt')
    writeFileSync(filePath, 'content\n')
    const readFileState = seedFullRead(filePath, 'content\n')

    await callPatch(
      `*** Begin Patch
*** Delete File: ${filePath}
*** End Patch
`,
      readFileState,
    )

    expect(existsSync(filePath)).toBe(false)
  })

  test('validates the actual resulting settings content before writing', async () => {
    const dir = makeTempDir()
    const settingsDir = join(dir, '.claude')
    mkdirSync(settingsDir)
    const filePath = join(settingsDir, 'settings.json')
    writeFileSync(filePath, '{}\n')

    let error: unknown
    try {
      await callPatch(`*** Begin Patch
*** Update File: ${filePath}
@@
-{}
+{"unknownSetting":true}
*** End Patch
`)
    } catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(FilePatchError)
    expect((error as FilePatchError).code).toBe('SETTINGS_VALIDATION_FAILED')
    expect((error as FilePatchError).mutationOutcome).toBe('no-mutation')
    expect(readFileSync(filePath, 'utf8')).toBe('{}\n')
  })

  test('does not reveal source text during pre-permission settings validation', async () => {
    const dir = makeTempDir()
    const settingsDir = join(dir, '.claude')
    mkdirSync(settingsDir)
    const filePath = join(settingsDir, 'settings.json')
    const source = '{"model":"private-source-value"}'
    writeFileSync(filePath, `${source}\n`)
    const patch = `*** Begin Patch\n*** Update File: ${filePath}\n@@\n-{"model":"private-source-other"}\n+{}\n*** End Patch\n`
    const validation = await validatePreparedPatch({ input: patch }, validationContext())
    expect(validation.result).toBe(false)
    expect(JSON.stringify(validation)).not.toContain(source)
    let error: unknown
    try {
      await callPatch(patch)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(FilePatchError)
    expect((error as FilePatchError).details?.[0]?.diagnostics?.nearMatches[0]?.actual).toBe(source)
    expect(readFileSync(filePath, 'utf8')).toBe(`${source}\n`)
  })

  test('bounds snippets across a multi-file patch and makes omissions explicit', async () => {
    const dir = makeTempDir()
    const sections = Array.from({ length: 4 }, (_, i) => {
      const path = join(dir, `file-${i}.txt`)
      writeFileSync(path, 'old\n')
      const added = Array.from({ length: 16 }, (_, j) => `+${i}-${j}-${'x'.repeat(500)}`).join('\n')
      return `*** Update File: ${path}\n@@\n-old\n${added}\n`
    })
    const result = await callPatch(`*** Begin Patch\n${sections.join('')}*** End Patch\n`)
    const files = result.data.files
    expect(files.every(file => (file.snippet?.length ?? 0) <= MAX_FILE_PATCH_SNIPPET_CHARS)).toBe(true)
    expect(files.reduce((sum, file) => sum + (file.snippet?.length ?? 0), 0))
      .toBeLessThanOrEqual(MAX_FILE_PATCH_RESULT_SNIPPET_CHARS)
    expect(files.at(-1)?.snippetsOmitted).toBe(1)
    expect(FilePatchTool.mapToolResultToToolResultBlockParam(result.data, 'snippet-test').content)
      .toContain('more change snippet omitted')
  })

  test('validates settings content at a new move destination', async () => {
    const dir = makeTempDir()
    const settingsDir = join(dir, '.claude')
    mkdirSync(settingsDir)
    const sourcePath = join(dir, 'source.txt')
    const destinationPath = join(settingsDir, 'settings.json')
    writeFileSync(sourcePath, '{"unknownSetting":true}\n')

    let error: unknown
    try {
      await callPatch(`*** Begin Patch
*** Update File: ${sourcePath}
*** Move to: ${destinationPath}
@@
-{"unknownSetting":true}
+{"unknownSetting":true}
*** End Patch
`)
    } catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(FilePatchError)
    expect((error as FilePatchError).code).toBe('SETTINGS_VALIDATION_FAILED')
    expect(existsSync(destinationPath)).toBe(false)
    expect(readFileSync(sourcePath, 'utf8')).toBe('{"unknownSetting":true}\n')
  })

  test('validates the patched content before moving into settings', async () => {
    const dir = makeTempDir()
    const settingsDir = join(dir, '.claude')
    mkdirSync(settingsDir)
    const sourcePath = join(dir, 'source.txt')
    const destinationPath = join(settingsDir, 'settings.json')
    writeFileSync(sourcePath, '{}\n')

    const result = await validatePreparedPatch(
      {
        input: `*** Begin Patch
*** Update File: ${sourcePath}
*** Move to: ${destinationPath}
@@
-{}
+{"unknownSetting":true}
*** End Patch
`,
      },
      validationContext(),
    )

    expect(result.result).toBe(false)
    expect(result.message).toContain('settings.json validation failed')
    expect(existsSync(destinationPath)).toBe(false)
  })

  test('checks a move destination before deleting its source', async () => {
    const dir = makeTempDir()
    const sourcePath = join(dir, 'source.txt')
    const destinationPath = join(dir, 'destination.txt')
    writeFileSync(sourcePath, FIRST_ORIGINAL)
    externalWriteDuringMutationPrep(1, () =>
      writeFileSync(destinationPath, 'appeared during move\n'),
    )

    await expect(
      callPatch(`*** Begin Patch
*** Update File: ${sourcePath}
*** Move to: ${destinationPath}
@@
 alpha
-beta
+beta patched
 gamma
*** End Patch
`),
    ).rejects.toThrow(FILE_UNEXPECTEDLY_MODIFIED_ERROR)
    expect(readFileSync(sourcePath, 'utf8')).toBe(FIRST_ORIGINAL)
    expect(readFileSync(destinationPath, 'utf8')).toBe(
      'appeared during move\n',
    )
  })

  test('keeps the source when source deletion fails after destination publication', async () => {
    const dir = makeTempDir()
    const sourcePath = join(dir, 'source.txt')
    const destinationPath = join(dir, 'destination.txt')
    writeFileSync(sourcePath, FIRST_ORIGINAL)
    await expect(
      callPatch(`*** Begin Patch
*** Update File: ${sourcePath}
*** Move to: ${destinationPath}
@@
 alpha
-beta
+beta patched
 gamma
*** End Patch
`,
        undefined,
        state => {
          const prepared = state as {
            byPath: Map<
              string,
              {
                parent: {
                  removeFile: (...args: never[]) => Promise<boolean>
                }
              }
            >
          }
          prepared.byPath.get(sourcePath)!.parent.removeFile = async () => {
            throw new Error('forced source deletion failure')
          }
        },
      ),
    ).rejects.toThrow('forced source deletion failure')
    expect(readFileSync(sourcePath, 'utf8')).toBe(FIRST_ORIGINAL)
    expect(() => readFileSync(destinationPath, 'utf8')).toThrow()
  })
})

describe('FilePatchTool operation independence', () => {
  function updateOperation(
    path: string,
  ): Extract<FilePatchOperation, { type: 'update' }> {
    return {
      type: 'update',
      path,
      hunks: [
        {
          scopeHints: [],
          lines: [
            { kind: 'context', text: 'old' },
            { kind: 'delete', text: 'old' },
            { kind: 'add', text: 'new' },
          ],
          isEndOfFile: false,
          noNewlineAtEndOfFile: false,
        },
      ],
    }
  }

  async function callError(
    ops: FilePatchOperation[],
  ): Promise<FilePatchError> {
    let error: unknown
    try {
      const input = { ops }
      await callPatchPreparedInput(
        input,
        {
          readFileState: createFileStateCacheWithSizeLimit(10),
          updateFileHistoryState: () => undefined,
        },
      )
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(FilePatchError)
    return error as FilePatchError
  }

  test('rejects duplicate normalized paths and move chains', async () => {
    const dir = makeTempDir()
    const first = join(dir, 'first.txt')
    const second = join(dir, 'second.txt')
    const third = join(dir, 'third.txt')
    writeFileSync(first, 'old\n')
    writeFileSync(second, 'old\n')

    const duplicate = await callError([
      updateOperation(first),
      updateOperation(join(dir, '.', 'first.txt')),
    ])
    expect(duplicate.code).toBe('PATCH_OVERLAPPING_PATHS')

    const chain = await callError([
      { ...updateOperation(first), moveTo: second },
      { ...updateOperation(second), moveTo: third },
    ])
    expect(chain.code).toBe('PATCH_OVERLAPPING_PATHS')
    expect(readFileSync(first, 'utf8')).toBe('old\n')
    expect(readFileSync(second, 'utf8')).toBe('old\n')
  })

  test('rejects hard-link aliases to one existing filesystem object', async () => {
    const dir = makeTempDir()
    const first = join(dir, 'first.txt')
    const alias = join(dir, 'alias.txt')
    writeFileSync(first, 'old\n')
    linkSync(first, alias)

    const error = await callError([
      updateOperation(first),
      updateOperation(alias),
    ])
    expect(error.code).toBe('PATCH_ALIASED_PATHS')
    expect(readFileSync(first, 'utf8')).toBe('old\n')
    expect(readFileSync(alias, 'utf8')).toBe('old\n')
  })

  test('rejects symlinked routes and duplicate move destinations', async () => {
    const dir = makeTempDir()
    const realDir = join(dir, 'real')
    const linkedDir = join(dir, 'linked')
    const first = join(realDir, 'new.txt')
    const second = join(linkedDir, 'new.txt')
    const sourceA = join(dir, 'a.txt')
    const sourceB = join(dir, 'b.txt')
    const destination = join(dir, 'destination.txt')
    writeFileSync(sourceA, 'old\n')
    writeFileSync(sourceB, 'old\n')
    writeFileSync(join(dir, 'route-marker.txt'), 'marker\n')
    mkdirSync(realDir)
    symlinkSync(realDir, linkedDir, 'dir')

    const routeError = await callError([
      {
        type: 'add',
        path: first,
        lines: ['one'],
        noNewlineAtEndOfFile: false,
      },
      {
        type: 'add',
        path: second,
        lines: ['two'],
        noNewlineAtEndOfFile: false,
      },
    ])
    expect(routeError.code).toBe('PATCH_OVERLAPPING_PATHS')

    const destinationError = await callError([
      { ...updateOperation(sourceA), moveTo: destination },
      { ...updateOperation(sourceB), moveTo: destination },
    ])
    expect(destinationError.code).toBe('PATCH_OVERLAPPING_PATHS')
  })

  test('rejects case-equivalent targets on a case-insensitive filesystem', async () => {
    const dir = makeTempDir()
    const first = join(dir, 'case-target.txt')
    const equivalent = join(dir, 'CASE-TARGET.TXT')
    writeFileSync(first, 'probe\n')
    const caseInsensitive = existsSync(equivalent)
    rmSync(first)
    if (!caseInsensitive) return

    const error = await callError([
      {
        type: 'add',
        path: first,
        lines: ['one'],
        noNewlineAtEndOfFile: false,
      },
      {
        type: 'add',
        path: equivalent,
        lines: ['two'],
        noNewlineAtEndOfFile: false,
      },
    ])
    expect(error.code).toBe('PATCH_OVERLAPPING_PATHS')
  })

  test('aggregates independent invalid files and writes nothing', async () => {
    const dir = makeTempDir()
    const paths = [0, 1, 2].map(index => join(dir, `invalid-${index}.txt`))
    for (const path of paths) {
      writeFileSync(path, 'actual\n')
    }

    const error = await callError(
      paths.map(
        (path): FilePatchOperation => ({
          type: 'update',
          path,
          hunks: [
            {
              scopeHints: [],
              lines: [
                { kind: 'context', text: 'missing' },
                { kind: 'add', text: 'replacement' },
              ],
              isEndOfFile: false,
              noNewlineAtEndOfFile: false,
            },
          ],
        }),
      ),
    )

    expect(error.code).toBe('PATCH_PREFLIGHT_FAILED')
    expect(error.details).toHaveLength(3)
    expect(error.details?.map(detail => detail.path)).toEqual(paths)
    for (const path of paths) {
      expect(readFileSync(path, 'utf8')).toBe('actual\n')
    }
  })

  test('does not publish a valid operation beside an invalid one', async () => {
    const dir = makeTempDir()
    const validPath = join(dir, 'valid.txt')
    const invalidPath = join(dir, 'invalid.txt')
    writeFileSync(validPath, 'old\n')
    writeFileSync(invalidPath, 'actual\n')

    const error = await callError([
      updateOperation(validPath),
      {
        ...updateOperation(invalidPath),
        hunks: [
          {
            ...updateOperation(invalidPath).hunks[0]!,
            lines: [{ kind: 'context', text: 'missing' }],
          },
        ],
      },
    ])

    expect(error.code).toBe('PATCH_PREFLIGHT_FAILED')
    expect(readFileSync(validPath, 'utf8')).toBe('old\n')
    expect(readFileSync(invalidPath, 'utf8')).toBe('actual\n')
  })
})

describe('FilePatchTool model contract', () => {
  test('states the active planner placement and preflight rules', () => {
    const description = getFilePatchToolDescription()
    expect(description).toContain('exactly one operation for each affected source path')
    expect(description).toContain('move destinations disjoint')
    expect(description).toContain('Put update hunks in file order')
    expect(description).toContain('complete source line')
    expect(description).toContain('not a substring or containment rule')
    expect(description).toContain('complete ordered hunk set')
    expect(description).toContain('later hunk may disambiguate')
    expect(description).toContain('Ambiguous code statements remain errors')
    expect(description).toContain('Unique, non-overlapping exact hunks')
    expect(description).toContain('without forward placement or reordering')
    expect(description).toContain('immediately after the affected line')
    expect(description).toContain('preflights every independent operation in memory')
    expect(description).toContain('Never force or fuzzy-apply a rejected patch')
    expect(description).toContain('Prefer Write for a standalone new file')
    expect(description).toContain('Use Write to create a new .ipynb file')
    expect(description).toContain('put independent edits in separate calls')
    expect(description).toContain('writes nothing')
    expect(description).toContain('current file snapshot at execution time')
    expect(description).toContain('complete, unbounded model-visible Read')
    expect(description).toContain('does not make multi-file writes crash-atomic')
  })

  test('keeps the frozen evaluation prompt aligned with production', () => {
    expect(getPlannedFilePatchToolDescription()).toBe(
      getFilePatchToolDescription(),
    )
  })
})

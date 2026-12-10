import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionId, getSessionProjectDir, isFreshSession, switchSession } from '../../bootstrap/state.js'
import { writeFileWithSideEffects } from '../../tools/FileEditTool/shared.js'
import { createFileStateCacheWithSizeLimit } from '../fileStateCache.js'
import { localScriptsForReview } from './localScriptEvidence.js'

test('only bind a published wrapper while its location, contents and session are known', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'review-wrapper-'))
  const session = getSessionId()
  const project = getSessionProjectDir()
  const fresh = isFreshSession()
  const readFileState = createFileStateCacheWithSizeLimit(10)
  const scripts = (command: string) => localScriptsForReview(readFileState, command, cwd)
  try {
    await writeFileWithSideEffects({
      absoluteFilePath: join(cwd, 'run'), originalFileContents: null,
      updatedFile: 'printf original', encoding: 'utf8', lineEndings: 'LF', readFileState,
    })
    expect(scripts('bash ./run')[0]?.source).toBe('printf original')
    for (const command of [
      'command cd subdir && bash ./run', 'builtin cd subdir && bash ./run',
      'printf changed > run; bash ./run', 'bash ./run > run',
    ]) expect(scripts(command)).toEqual([])
    readFileState.clear()
    switchSession(randomUUID() as typeof session)
    expect(scripts('bash ./run')).toEqual([])
  } finally {
    switchSession(session, project, { fresh })
    rmSync(cwd, { recursive: true, force: true })
  }
})

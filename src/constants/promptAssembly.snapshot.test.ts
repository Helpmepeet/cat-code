import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test'
import { feature } from 'bun:bundle'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSystemPrompt, LEAN_SYSTEM_PROMPT_ENV } from './prompts.js'
import { clearSystemPromptSections } from './systemPromptSections.js'
import * as outputStyles from './outputStyles.js'
import { currentClaudeRelease, currentCodexRelease } from '../utils/model/configs.js'
import { getAutoMemPath } from '../memdir/paths.js'
import { getGPTPromptFamily } from './promptStyle.js'
import { mapClaudeModelToCodex } from '../services/api/codex-fetch-adapter.js'
import { buildProviderInstructionAssembly } from '../services/api/instructionAssembly.js'
import {
  getCyberPolicyInstruction,
  HOOK_AUTHORITY_RULE,
  OUTCOME_REPORTING_RULE,
  PROJECT_INSTRUCTION_AUTHORITY_RULE,
  PROMPT_INJECTION_RULE,
  RETRY_RULE,
  RUNTIME_METADATA_RULE,
  TOOL_OUTPUT_IS_DATA_RULE,
} from './corePolicy.js'
import {
  getAllowedSettingSources,
  getFlagSettingsInline,
  getFlagSettingsPath,
  setAllowedSettingSources,
  setFlagSettingsInline,
  setFlagSettingsPath,
} from '../bootstrap/state.js'
import {
  getManagedSessionPolicy,
  setManagedSessionPolicy,
} from '../utils/managedSessionPolicy.js'
import { clearMdmSettingsCache } from '../utils/settings/mdm/settings.js'
import {
  getManagedFilePath,
  getManagedSettingsDropInDir,
} from '../utils/settings/managedPath.js'
import { resetSettingsCache } from '../utils/settings/settingsCache.js'
import { _setGlobalConfigCacheForTesting } from '../utils/config.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'

// The targeted assertions in prompts.test.ts pin under a quarter of the
// assembled prompt, so a refactor can drop the rest and leave every test green.
// These snapshots hold the whole assembly instead: they prove nothing about
// quality, only that a change moved exactly the text it meant to move.
//
// Regenerate after an intended change, then read the diff:
//   UPDATE_PROMPT_SNAPSHOTS=1 bun test src/constants/promptAssembly.snapshot.test.ts

const SNAPSHOT_DIR = join(import.meta.dir, '__prompt_snapshots__')
const UPDATING = process.env.UPDATE_PROMPT_SNAPSHOTS === '1'
const environmentNames = [
  'HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_MANAGED_SETTINGS_PATH',
  'CLAUDE_CODE_DISABLE_AUTO_MEMORY',
  'CLAUDE_CODE_SIMPLE',
  'NODE_ENV',
  'USER_TYPE',
] as const
const originalEnvironment = new Map(
  environmentNames.map(name => [name, process.env[name]]),
)
const originalSettingSources = getAllowedSettingSources()
const originalFlagSettingsPath = getFlagSettingsPath()
const originalFlagSettingsInline = getFlagSettingsInline()
const originalManagedSessionPolicy = getManagedSessionPolicy()
let isolatedSettingsDirectory: string

beforeAll(() => {
  isolatedSettingsDirectory = mkdtempSync(
    join(tmpdir(), 'prompt-assembly-settings-'),
  )
  const home = join(isolatedSettingsDirectory, 'home')
  const config = join(isolatedSettingsDirectory, 'config')
  const managed = join(isolatedSettingsDirectory, 'managed')
  mkdirSync(home)
  mkdirSync(config)
  mkdirSync(managed)
  const skillDir = join(config, 'skills', 'snapshot-fixture')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: snapshot-fixture\ndescription: Offline prompt fixture.\n---\nFixture instructions.')
  process.env.HOME = home
  process.env.CLAUDE_CONFIG_DIR = config
  process.env.CLAUDE_CODE_MANAGED_SETTINGS_PATH = managed
  process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
  process.env.NODE_ENV = 'test'
  delete process.env.CLAUDE_CODE_SIMPLE
  setAllowedSettingSources(['userSettings'])
  setFlagSettingsPath(undefined)
  setFlagSettingsInline(null)
  setManagedSessionPolicy(null)
  getManagedSettingsDropInDir.cache.clear?.()
  getManagedFilePath.cache.clear?.()
  getManagedFilePath.cache.set(undefined, managed)
  getClaudeConfigHomeDir.cache.clear?.()
  clearMdmSettingsCache()
  resetSettingsCache()
  _setGlobalConfigCacheForTesting(null)
})

afterAll(() => {
  for (const [name, value] of originalEnvironment) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  setAllowedSettingSources(originalSettingSources)
  setFlagSettingsPath(originalFlagSettingsPath)
  setFlagSettingsInline(originalFlagSettingsInline)
  setManagedSessionPolicy(originalManagedSessionPolicy)
  getManagedSettingsDropInDir.cache.clear?.()
  getManagedFilePath.cache.clear?.()
  getClaudeConfigHomeDir.cache.clear?.()
  clearMdmSettingsCache()
  resetSettingsCache()
  _setGlobalConfigCacheForTesting(null)
  rmSync(isolatedSettingsDirectory, { recursive: true, force: true })
})

type ToolList = Parameters<typeof getSystemPrompt>[0]

const toolList = (...names: string[]) =>
  names.map(name => ({ name })) as unknown as ToolList

// A representative tool-rich assembly. Task tools and editing fallbacks need
// focused fixtures; this list does not exercise every conditional insertion.
const FULL_TOOLS = toolList(
  'Agent',
  'apply_patch',
  'AskUserQuestion',
  'Bash',
  'Edit',
  'Grep',
  'Read',
  'Skill',
)

// The absence branches: no edit tool, no Agent, no AskUserQuestion, no Skill.
const MINIMAL_TOOLS = toolList('Bash', 'Read')

// Values that differ per machine or per checkout. Anything volatile that is not
// listed here must be added, or the snapshot churns for everyone else.
function normalizeMachine(prompt: string): string {
  return prompt
    .split('\n')
    .filter(line => !line.includes('This is a git worktree'))
    .join('\n')
    .replace(/(Primary working directory: ).*/g, '$1<cwd>')
    .replace(/(Working directory: ).*/g, '$1<cwd>')
    .replace(/(Is a git repository: ).*/g, '$1<is-git>')
    .replace(/(Is directory a git repo: ).*/g, '$1<is-git>')
    .replace(/(Platform: ).*/g, '$1<platform>')
    .replace(/(Shell: ).*/g, '$1<shell>')
    .replace(/(OS Version: ).*/g, '$1<os-version>')
}

function normalizeModelIdentity(prompt: string): string {
  return prompt
    .replace(/You are powered by the model[^\n]*/g, 'You are powered by <model>.')
    .replace(/The most recent Claude models are the [^\n]*?\. Model IDs — [^\n]*?\. When building/g,
      'The most recent Claude models are the <lineup>. Model IDs — <models>. When building')
    .replace(/Assistant knowledge cutoff is[^\n]*/g, 'Assistant knowledge cutoff is <cutoff>.')
}

async function assemble(tools: ToolList, model: string, clearCache = true): Promise<string> {
  const savedOpenAi = process.env.OPENAI_API_KEY
  const savedAnthropic = process.env.ANTHROPIC_API_KEY
  process.env.OPENAI_API_KEY = savedOpenAi ?? 'test-key'
  process.env.ANTHROPIC_API_KEY = savedAnthropic ?? 'test-key'
  try {
    if (clearCache) clearSystemPromptSections()
    return normalizeMachine((await getSystemPrompt(tools, model)).join('\n'))
  } finally {
    restore('OPENAI_API_KEY', savedOpenAi)
    restore('ANTHROPIC_API_KEY', savedAnthropic)
  }
}

function restore(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

function checkAgainstSnapshot(name: string, actual: string): void {
  const suffix = feature('NONBLOCKING_ASK_USER_QUESTION') ? '.nonblocking-questions' : ''
  const path = join(SNAPSHOT_DIR, `${name}${suffix}.txt`)
  if (UPDATING) {
    writeFileSync(path, actual)
    return
  }
  if (!existsSync(path)) {
    throw new Error(`Missing prompt snapshot ${name}. Generate with UPDATE_PROMPT_SNAPSHOTS=1 and review the diff.`)
  }
  const expected = readFileSync(path, 'utf8')
  if (actual === expected) return

  // A whole-prompt string diff is thousands of lines, so report the first
  // divergence and how to accept it instead.
  const actualLines = actual.split('\n')
  const expectedLines = expected.split('\n')
  let i = 0
  while (
    i < actualLines.length &&
    i < expectedLines.length &&
    actualLines[i] === expectedLines[i]
  ) {
    i++
  }
  throw new Error(
    [
      `Assembled prompt "${name}" no longer matches its snapshot.`,
      `First divergence at line ${i + 1} of ${expectedLines.length}:`,
      `  snapshot: ${expectedLines[i] ?? '<end of file>'}`,
      `  built:    ${actualLines[i] ?? '<end of file>'}`,
      `Line count ${expectedLines.length} -> ${actualLines.length}.`,
      'If the change was intended, review the full diff and accept it with:',
      '  UPDATE_PROMPT_SNAPSHOTS=1 bun test src/constants/promptAssembly.snapshot.test.ts',
    ].join('\n'),
  )
}

describe('assembled system prompt', () => {
  let outputStyleSpy: ReturnType<typeof spyOn>
  let savedOpenAi: string | undefined
  let savedAnthropic: string | undefined
  beforeEach(() => {
    savedOpenAi = process.env.OPENAI_API_KEY
    savedAnthropic = process.env.ANTHROPIC_API_KEY
    process.env.OPENAI_API_KEY = savedOpenAi ?? 'test-key'
    process.env.ANTHROPIC_API_KEY = savedAnthropic ?? 'test-key'
    // Snapshots describe product defaults, not the operator's saved style.
    outputStyleSpy = spyOn(outputStyles, 'getOutputStyleConfig').mockResolvedValue(null)
  })
  afterEach(() => {
    outputStyleSpy.mockRestore()
    restore('OPENAI_API_KEY', savedOpenAi)
    restore('ANTHROPIC_API_KEY', savedAnthropic)
    clearSystemPromptSections()
  })

  const opus = currentClaudeRelease('opus').wire.firstParty
  const astraModel = currentCodexRelease('astra').id
  const cases: [name: string, model: string, tools: ToolList][] = [
    ['gpt-5.6.full', 'gpt-5.6-terra', FULL_TOOLS],
    ['gpt-5.6.minimal', 'gpt-5.6-terra', MINIMAL_TOOLS],
    ['gpt-6.full', astraModel, FULL_TOOLS],
    ['gpt-6.minimal', astraModel, MINIMAL_TOOLS],
    ['claude.full', opus, FULL_TOOLS],
    ['claude.lean', opus, FULL_TOOLS],
  ]

  for (const [name, model, tools] of cases) {
    test(`${name} matches its checked-in snapshot`, async () => {
      const saved = process.env[LEAN_SYSTEM_PROMPT_ENV]
      if (name === 'claude.full') process.env[LEAN_SYSTEM_PROMPT_ENV] = '0'
      if (name === 'claude.lean') delete process.env[LEAN_SYSTEM_PROMPT_ENV]
      try {
        checkAgainstSnapshot(name, normalizeModelIdentity(await assemble(tools, model)))
      } finally {
        restore(LEAN_SYSTEM_PROMPT_ENV, saved)
      }
    })
  }

  test('historical prompt keeps the release label and exact ID', async () => {
    expect(await assemble(MINIMAL_TOOLS, 'gpt-5.6-terra')).toContain(
      'You are powered by the model named GPT-5.6 Terra. The exact model ID is gpt-5.6-terra.',
    )
    expect(await assemble(MINIMAL_TOOLS, 'gpt-6.2-astra')).toContain(
      'You are powered by the model named GPT-6.2 Astra. The exact model ID is gpt-6.2-astra.',
    )
  })

  // A normalization gap would otherwise show up as a snapshot that churns on
  // someone else's machine instead of as a failure here.
  test('no machine-specific value survives normalization', async () => {
    const prompt = await assemble(FULL_TOOLS, 'gpt-5.6-terra')
    expect(prompt).not.toContain(process.cwd())
    expect(prompt).not.toContain('/Users/')
  })

  // The shipped GPT-6 family templates are identical. Preserve that equivalence while
  // pinning the generation-specific differences from the GPT-5.6 baseline.
  test('active and replayed GPT-6 models share the same prompt family', async () => {
    const astra = normalizeModelIdentity(
      await assemble(FULL_TOOLS, astraModel),
    )
    for (const model of ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol']) {
      const prompt = normalizeModelIdentity(await assemble(FULL_TOOLS, model))
      expect({ model, prompt }).toEqual({ model, prompt: astra })
    }
  })

  test('GPT-6 family differs only in task execution, actions and tone from GPT-5.6 baseline, with shared contracts intact', async () => {
    const baseline = normalizeModelIdentity(await assemble(FULL_TOOLS, 'gpt-5.6-terra'))
    const astra = normalizeModelIdentity(await assemble(FULL_TOOLS, astraModel))
    const sol = normalizeModelIdentity(await assemble(FULL_TOOLS, 'gpt-6.2-sol'))
    const replayedSol = normalizeModelIdentity(await assemble(FULL_TOOLS, 'gpt-6-sol'))
    const luna = normalizeModelIdentity(await assemble(FULL_TOOLS, 'gpt-6-luna'))
    const sharedSections = (prompt: string) => prompt.split(/(?=^# )/m).filter(
      section => !/^# (Getting Work Done|Acting and Asking|Tone and Style)\n/.test(section),
    )
    expect(sharedSections(astra)).toEqual(sharedSections(baseline))
    expect(sharedSections(sol)).toEqual(sharedSections(baseline))
    expect(sharedSections(replayedSol)).toEqual(sharedSections(baseline))
    expect(sharedSections(luna)).toEqual(sharedSections(baseline))
    for (const gpt6Prompt of [astra, sol, replayedSol, luna]) {
      for (const calibration of [
        'Infer action intent from context',
        'Check whether a file or skill requirement applies',
        'Use familiar language. Avoid invented jargon',
      ]) {
        expect(gpt6Prompt).toContain(calibration)
        expect(baseline).not.toContain(calibration)
      }
    }
    for (const prompt of [baseline, astra, sol, replayedSol, luna]) {
      for (const contract of [
        getCyberPolicyInstruction(), TOOL_OUTPUT_IS_DATA_RULE, RUNTIME_METADATA_RULE,
        PROMPT_INJECTION_RULE, HOOK_AUTHORITY_RULE, PROJECT_INSTRUCTION_AUTHORITY_RULE,
        RETRY_RULE, OUTCOME_REPORTING_RULE,
      ]) {
        expect(prompt.split(contract).length - 1).toBe(1)
      }
      expect(prompt).toContain('does not by itself authorize implementation')
      expect(prompt).toContain('Judge pushes and cleanup by their scope and effects.')
      expect(prompt).toContain('Prefer prose and light formatting')
      expect(prompt).toContain('Run the relevant checks for changed behavior')
      expect(prompt).toContain('Scale discretionary')
      expect(prompt).not.toContain('Once those checks pass, broaden or repeat them only')
    }
  })

  test('individual memory follows the prompt family across cached model switches', async () => {
    const saved = process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE
    process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE = join(isolatedSettingsDirectory, 'memory')
    process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '0'
    getAutoMemPath.cache.clear?.()
    try {
      const full = await assemble(MINIMAL_TOOLS, 'gpt-5.6-terra')
      const compact = await assemble(MINIMAL_TOOLS, 'gpt-6.2-sol', false)
      expect(compact).toContain('A reaction to one design or answer')
      expect(compact).toContain('## Before recommending from memory')
      expect(compact).not.toContain('## Memory and other forms of persistence')
      expect(full).toContain('## Memory and other forms of persistence')
      expect(await assemble(MINIMAL_TOOLS, opus, false)).toContain('## Memory and other forms of persistence')
      expect(await assemble(MINIMAL_TOOLS, 'gpt-5.6-terra', false)).toBe(full)
    } finally {
      restore('CLAUDE_COWORK_MEMORY_PATH_OVERRIDE', saved)
      process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
      getAutoMemPath.cache.clear?.()
    }
  })

  test('transcript guidance names Bash only when directly available without Script', async () => {
    const direct = await assemble(MINIMAL_TOOLS, astraModel)
    const script = await assemble(toolList('Bash', 'Read', 'REPL'), astraModel, false)
    expect(direct).toContain('Use Bash with find and grep')
    expect(script).toContain('Use shell commands such as find and grep')
    expect(await assemble(MINIMAL_TOOLS, astraModel, false)).toBe(direct)
  })

  test('model and tool switches rebuild family guidance without clearing section caches', async () => {
    clearSystemPromptSections()
    const first = await assemble(FULL_TOOLS, 'gpt-5.6-terra', false)
    // Keep tools identical here: changing them could hide a missing family key.
    const astra = await assemble(FULL_TOOLS, astraModel, false)
    const last = await assemble(FULL_TOOLS, 'gpt-5.6-terra', false)
    expect(last).toBe(first)
    expect(first).not.toContain('Infer action intent from context')
    expect(astra).toContain('Infer action intent from context')
    const minimal = await assemble(MINIMAL_TOOLS, astraModel, false)
    // Loaded file/skill instructions can affect work without a current Skill tool.
    expect(minimal).toContain('Check whether a file or skill requirement applies')
    expect(minimal).not.toContain('Work directly unless delegation has a concrete benefit')
    expect(minimal).not.toContain('Inspect the relevant current contents of an existing file before changing it')
    expect(first).toContain('Work directly unless delegation has a concrete benefit')
  })

  test('family selection matches exact transport identity, including malformed names', async () => {
    const gpt6Models = [astraModel, 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna']
    const otherModels = [astraModel.toUpperCase(), astraModel + ' ', astraModel + '-future', 'gpt-5.6-terra', 'gpt-5.6-sol', 'claude-opus-5']
    for (const model of [...gpt6Models, ...otherModels]) {
      const expected = gpt6Models.includes(model)
      expect(getGPTPromptFamily(model) === 'gpt-6').toBe(expected)
      const prompt = (await getSystemPrompt(MINIMAL_TOOLS, model, [], [], 'openai')).join('\n')
      expect(prompt.includes('Infer action intent from context')).toBe(expected)
    }
  })

  test('shell inspection supports mutations while patch deletion requires a recorded Read', async () => {
    const patch = await assemble(toolList('apply_patch', 'Bash'), astraModel)
    expect(patch).toContain('Shell reads can supply this understanding.')
    expect(patch).toContain('Bare apply_patch Delete requires a complete recorded Read and unchanged file identity.')
    for (const mutationTool of ['Edit', 'Write']) {
      const prompt = await assemble(toolList(mutationTool, 'Read', 'Bash'), astraModel)
      expect(prompt).toContain('Inspect the relevant current contents of an existing file before changing it')
      expect(prompt).toContain('Shell reads can supply this understanding.')
      expect(prompt).not.toContain('recorded Read')
      expect(prompt).not.toContain('mutation tool\'s Read prerequisites')
    }
    expect(await assemble(MINIMAL_TOOLS, astraModel)).not.toContain('Inspect the relevant current contents of an existing file before changing it')
  })

  test('task tools retain optional routing without repeating their lifecycle descriptions', async () => {
    for (const taskTool of ['TodoWrite', 'TaskCreate']) {
      const prompt = await assemble(toolList(taskTool, 'Bash'), 'gpt-5.6-terra')
      expect(prompt).toContain(`When task tracking helps, use ${taskTool}.`)
      expect(prompt).not.toContain('Do not batch completions')
    }
  })

  test('real family instructions survive final OpenAI request assembly', async () => {
    for (const model of ['gpt-5.6-terra', astraModel]) {
      const systemPrompt = await getSystemPrompt(MINIMAL_TOOLS, model)
      const assembly = buildProviderInstructionAssembly({
        provider: 'openai', messages: [], systemPrompt,
        userContext: { project: 'fixture user instructions' },
        systemContext: { gitStatus: 'fixture volatile status' },
      }).openAIInstructionAssembly!
      expect(assembly.instructions.includes('Infer action intent from context')).toBe(model === astraModel)
      expect(assembly.instructions).toContain(OUTCOME_REPORTING_RULE)
      expect(assembly.instructions).not.toContain('fixture user instructions')
      expect(assembly.instructions).not.toContain('fixture volatile status')
      expect(assembly.developerContext).toContain('fixture volatile status')
    }
  })

  test('family defaults preserve Learning pauses and Explanatory formatting', async () => {
    for (const style of ['Learning', 'Explanatory'] as const) {
      outputStyleSpy.mockResolvedValue(outputStyles.OUTPUT_STYLE_CONFIG[style])
      for (const model of ['gpt-5.6-terra', astraModel]) {
        const prompt = await assemble(MINIMAL_TOOLS, model)
        expect(prompt).toContain(outputStyles.OUTPUT_STYLE_CONFIG[style]!.prompt)
        expect(prompt).toContain('Respect the user\'s requested workflow and intentional pauses in the selected output style')
        expect(prompt).toContain('The requested artifact format and selected output style take precedence')
      }
    }
  })

  // The two providers must not converge silently: if this ever passes, the
  // GPT style stopped being applied.
  test('the GPT and Claude assemblies stay distinct', async () => {
    const gpt = normalizeModelIdentity(await assemble(FULL_TOOLS, 'gpt-5.6-terra'))
    const claude = normalizeModelIdentity(
      await assemble(FULL_TOOLS, 'claude-opus-5'),
    )
    expect(gpt).not.toBe(claude)
  })
})

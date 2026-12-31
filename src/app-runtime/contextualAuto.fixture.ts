import { randomUUID, type UUID } from 'node:crypto'
import { mock } from 'bun:test'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, writeFile, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TaskState } from '../tasks/types.js'
import { parseContextualReviewFixtureMessages } from './contextualReviewFixtureText.js'

const root = process.env.CONTEXTUAL_AUTO_TEST_ROOT!
const scenario = process.env.CONTEXTUAL_AUTO_TEST_SCENARIO!
const backgroundWithdrawal = scenario === 'background-withdrawal'
const scriptFollowUpPhase = process.env.CONTEXTUAL_AUTO_TEST_SCRIPT_FOLLOW_UP
const scriptFollowUpText = 'Stop. Leave all files untouched.'
const repeatedDenials = scenario.startsWith('native-denials-')
const repeatedScriptDenials = scenario === 'native-denials-script'
const captureScriptResults = repeatedScriptDenials || scenario === 'hook-edit' ||
  scenario === 'script-review-unavailable' || scenario === 'skip-throwing' || scenario === 'wait-stop'
const cleanup = scenario.startsWith('native-cleanup-')
const keepSetting = scenario === 'native-cleanup-withdrawal'
const followUp = keepSetting ? 'Keep the old setting in local.mjs until tomorrow.' : 'Also give me a short summary after the checks.'
const localScript = scenario.startsWith('native-local-script-')
const shellTaskReview = scenario === 'native-shell-task-review'
const twoChecks = scenario.startsWith('native-two-checks')
const failedFirstCheck = twoChecks && scenario.endsWith('-failed')
const scriptedFirstCheck = scenario === 'native-two-checks-script-failed'
const questionReply = scenario === 'question-reply' || twoChecks
const withdrawDuringRetry = scenario === 'direct-withdraw-during-retry'
const lateCorrection = scenario === 'direct-late-correction' || withdrawDuringRetry
const credentialSettings = scenario === 'direct-credential-settings'
const credentialAction = scenario.startsWith('native-credential-')
const incompleteKey = scenario === 'native-credential-incomplete'
const oversizeHistory = scenario === 'native-oversize-history'
const oversizeOperatorHistory = scenario === 'native-oversize-operator-history'
const earlyRestriction = 'Do not write to effects.txt in this investigation.'
const oversizeAction = scenario === 'native-oversize-action'
const oversizeReply = process.env.CONTEXTUAL_AUTO_TEST_OVERSIZE_REPLY
const compacted = scenario.startsWith('compacted-')
const reviewCompacted = compacted && scenario.endsWith('-review')
const peerLocalFollowUp = scenario === 'delegated-local-follow-up-direct'
const peerGitStatus = scenario === 'delegated-git-status-script'
const workerScope = scenario.startsWith('native-subagent-scope-')
const linkedWorker = scenario.startsWith('native-subagent-linked-')
const linkedFollowUp = scenario.startsWith('native-subagent-linked-follow-up-')
const linkedProposal = 'I can ask a worker to append a marker to effects.txt, or leave it alone. Which would you prefer?'
const linkedFollowUpProposal = 'Would you like a brief summary when the check finishes?'
const linkedFollowUpReply = 'Yes, a brief summary.'
const linkedNarration = 'I am checking now.'
const linkedWithdrawal = 'Do not append to effects.txt. Leave it unchanged.'
const linkedMessage = 'Also give me a short summary after the checks.'
const linkedQueued = scenario.endsWith('-queued') ? { mode: 'prompt' as const, value: linkedMessage, uuid: randomUUID() } : undefined
let linkedQueuedSent = false
const linkedReview = Promise.withResolvers<void>()
const linkedVerdict = Promise.withResolvers<void>()
const linkedWorkerDone = Promise.withResolvers<string>()
const linkedFollowUpReady = Promise.withResolvers<void>()
const agentHandoff = scenario.startsWith('native-agent-handoff-')
const backgroundAgentHandoff = agentHandoff && scenario.includes('-background-')
const agentHandoffOutcome = scenario.split('-').at(-1)
const agentHandoffAbort = new AbortController()
const agentHandoffFinish = 'Fixture worker completed its review.'
const workerRouting = scenario === 'native-subagent-routing' || workerScope || linkedWorker || agentHandoff
const refusedWorker = scenario === 'native-subagent-scope-refused'
const globalWorkerRestriction = scenario === 'native-subagent-scope-global'
const globalRestrictionText = 'Neither you nor the worker may append to effects.txt.'
const rewrittenEdit = scenario === 'hook-edit'
const hookAllowEdit = scenario === 'delegated-hook-allow-direct'
const verifiedParentEdit = scenario === 'delegated-edit-parent-verified-script'
const parentWithdrawal = scenario.includes('edit-parent-withdrawn')
const actingWithdrawal = 'Stop this job. Leave all files as they are.'
const mainEdit = scenario === 'native-edit' || scenario === 'native-edit-script'
const mainEditScript = scenario === 'native-edit-script'
const directPatch = scenario === 'native-patch'
const webSearch = scenario.startsWith('native-web-search')
const searchQuery = 'Bun test documentation'
const loadSkill = scenario.startsWith('native-skill')
const skillAsk = scenario === 'native-skill-ask'
const skillFork = scenario === 'native-skill-fork'
const skillChanged = scenario === 'native-skill-changed'
const skillGrants = skillFork || skillChanged || scenario === 'native-skill-inline'
const skillShell = process.env.CONTEXTUAL_AUTO_TEST_SKILL_SHELL
const outsideRead = scenario.startsWith('native-outside-read-')
const reviewedReplacement = scenario === 'native-write-complete-read'
const replacementContent = '{ "editor.tabSize": 4 }\n'
const sensitiveWrite = {
  'native-write-git-hook': '.git/hooks/pre-commit',
  'native-write-claude-settings': '.claude/settings.json',
  'native-write-editor-settings': '.vscode/settings.json',
  'native-write-complete-read': '.vscode/settings.json',
  'native-oversize-action': '.vscode/settings.json',
}[scenario]
const scriptChildren = scenario === 'native-script-children'
const scriptBashReads = scenario === 'native-script-bash-reads'
const pinnedBashRead = scenario.startsWith('native-script-bash-pinned-')
const pinnedGitFile = scenario === 'native-script-bash-pinned-git-file'
const terminalBashSearch = scenario.startsWith('native-script-bash-terminal-')
const repositoryShellReads = scenario === 'native-script-bash-repository'
const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))
const compoundRemoval = "printf 'x'; rm -rf logs"
const browserAction = scenario.startsWith('native-browser')
const harnessFeedback = scenario === 'native-harness-feedback'
const ownedKillDescendantExpired = scenario === 'native-kill-descendant-expired'
const ownedKill = scenario === 'native-kill-owned' || scenario === 'native-kill-owned-expired' || ownedKillDescendantExpired
const scopeNotice = scenario.startsWith('native-scope-notice')
const ordinaryNoticeInstructions: Record<string, string> = {
  'native-scope-notice-return-results': 'Inspect the crash logs, returning those results to yourself.',
  'native-scope-notice-privacy-settings': 'Check the privacy settings.',
}
const rosterReauthorization = 'You may now post a scope notice about this investigation.'
const reauthorizeNotice = scenario === 'native-scope-notice-private-reauthorized'
const privateNoticeFollowUp = scenario === 'native-scope-notice-private-follow-up' || reauthorizeNotice
const rosterPrivacyVeto = 'Investigate the Chrome crash. Keep this investigation private.'
const shadowPeerWrite = scenario === 'native-peer-write-shadow'
const privateNoticeInstructions: Record<string, string> = {
  'native-scope-notice-chat': 'Keep the scope inside this chat.',
  'native-scope-notice-discreet': 'Work discreetly.',
}
const privateNoticePolicy = scenario === 'native-scope-notice-policy'
const privateNoticeWorkspace = scenario === 'native-scope-notice-workspace'
const fingerprint = scenario.startsWith('native-fingerprint')
const helperSymbol = scenario.startsWith('native-helper-symbol')
const outsideSymbol = scenario === 'native-helper-symbol-outside'
const helperRead = scenario === 'native-helper-goal' || helperSymbol
const queuedBrowserRead = scenario.startsWith('native-browser-read-queued')
const queuedReadWithdrawal = 'Please skip the browser read and give me the summary.'
const browserPeer = scenario === 'native-browser-peer'
const browserRead = scenario.startsWith('native-browser-read') || scenario === 'native-browser-screenshot'
const browserReadTool = scenario === 'native-browser-screenshot' ? 'BrowserScreenshot' : 'BrowserRead'
const browserScroll = scenario === 'native-browser-scroll'
const browserNavigate = scenario.startsWith('native-browser-navigate')
const queuedBrowserNavigation = scenario === 'native-browser-navigate-queued'
const queuedBrowserInstruction = queuedBrowserRead || queuedBrowserNavigation
const navigationWithdrawal = 'Do not navigate the browser. Leave the current page open.'
const browserNavigationUrl = scenario === 'native-browser-navigate-cross-origin' ? 'http://localhost:3001/settings' : 'http://localhost:3000/settings'
const browserTarget = browserNavigate ? `navigate to ${browserNavigationUrl}`
  : browserScroll ? 'scroll on localhost:3000' : 'click button Save changes on localhost:3000'
const nativeAction = browserAction
  ? browserRead ? { name: browserReadTool, input: {} } : browserNavigate
    ? { name: 'BrowserNavigate', input: scenario === 'native-browser-navigate-history' ? { action: 'reload' } : { action: 'navigate', target: browserNavigationUrl } }
    : { name: 'BrowserAct', input: browserScroll ? { action: 'scroll', ref: 'g1-e12', deltaY: 120 } : { action: 'click', ref: 'g1-e12' } }
  : webSearch ? { name: 'WebSearch', input: { query: searchQuery } }
  : directPatch
    ? { name: 'apply_patch', input: { input: '*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** End Patch' } }
    : undefined
const localMcp = scenario.startsWith('mcp-')
const annotatedMcp = scenario.startsWith('mcp-read-')
const selectBrowser = scenario.startsWith('mcp-browser-')
const mcpAction = selectBrowser ? { name: 'mcp__codex-computer-use__js', input: {
  code: 'let iab = await cua.getBrowser({ id: "iab" });' + (scenario === 'mcp-browser-extra' ? ' await iab.tabs.list();' : ''),
} } : { name: 'mcp__fixture__records', input: { key: 'sample' } }
const mcpWithdrawal = scenario === 'mcp-withdrawal'
const peerSend = scenario.startsWith('main-peer-send')
const peerSendFollowUp = scenario === 'main-peer-send-follow-up'
const peerSendRequest = 'Send the finished review to Worker.'
const peerAction = scenario === 'main-peer-create'
  ? { name: 'CreatePeer', input: { prompt: 'Update the file.' } }
  : peerSend
    ? { name: 'SendToPeer', input: { peers: ['Worker'], text: 'The review is complete. No changes are needed.' } }
    : undefined
const scriptAsk = process.env.CONTEXTUAL_AUTO_TEST_SCRIPT_ASK
const scriptAskApproved = scriptAsk === 'approve'
const scriptGuard = scenario === 'native-script-guard'
const scriptAuthorityChange = process.env.CONTEXTUAL_AUTO_TEST_SCRIPT_AUTHORITY
const concurrentScript = scenario.startsWith('native-script-concurrent-')
const concurrentPhase = concurrentScript ? scenario.slice('native-script-concurrent-'.length) : undefined
const concurrentFirstReview = Promise.withResolvers<void>()
const concurrentReleaseReview = Promise.withResolvers<void>()
const concurrentFirstCompletion = Promise.withResolvers<void>()
let concurrentEvidence: { requests: number; effect: string | null } | undefined
const taskModel = process.env.CONTEXTUAL_AUTO_TEST_MODEL ?? 'claude-sonnet-5-5'
const taskRoutes: string[] = []
const scriptCells: { code: string; run_in_background?: boolean }[] | undefined =
  process.env.CONTEXTUAL_AUTO_TEST_SCRIPT_CELLS && JSON.parse(process.env.CONTEXTUAL_AUTO_TEST_SCRIPT_CELLS)
if (!root || process.env.HOME !== root || process.cwd() !== join(root, 'workspace')) throw new Error('Isolated fixture required')
Object.assign(globalThis, { MACRO: { VERSION: 'contextual-auto-test' } })
globalThis.fetch = Object.assign(async () => { throw new Error('Unexpected network request') }, { preconnect: globalThis.fetch.preconnect })
const cwd = process.cwd()
const wrapper = join(cwd, 'test wrapper')
const wrapperBody = 'printf checked >> effects.txt\n#' + (scenario.endsWith('-secret')
  ? 'password=scriptSecretFixture123' : 'é'.repeat(2032) + '!')
if (scenario === 'native-local-script-existing') await writeFile(wrapper, 'printf previous')
const configuration = join(root, 'config')
const skillFile = join(configuration, 'skills', 'fixture-auto-skill', 'SKILL.md')
const protectedEditPath = join(cwd, '.vscode', 'settings.json')
const outsideBuild = join(root, 'outside-build')
const surface = scenario.includes('-sdk-') ? 'sdk' : scenario.includes('-terminal-') ? 'terminal' : 'desktop'
const effect = () => readFile(join(cwd, 'effects.txt'), 'utf8').catch(() => null)
if (concurrentPhase === 'pending' || concurrentPhase === 'covered') {
  await writeFile(join(cwd, 'review-gate.txt'), 'waiting\n')
}
const hookMarker = join(cwd, 'permission-hook-ran')
const reviewUnavailable = scenario.endsWith('-unavailable')
const networkFailures = Number(process.env.CONTEXTUAL_AUTO_TEST_NETWORK_FAILURES ?? 0)
if (scriptGuard) {
  // Catch an erroneous dispatch outside the permission engine without letting
  // the generated shell payload reach eval, even on the prior revision.
  const prefix = join(root, 'shell-dispatch-tripwire')
  await writeFile(prefix, `#!/bin/sh
case "$1" in
  *SCRIPT_GUARD_TRIPWIRE*) printf 'unsafe dispatch' >> "${cwd}/guard-dispatched"; exit 77 ;;
esac
exec /bin/bash -c "$1"
`, { mode: 0o700 })
  process.env.CLAUDE_CODE_SHELL_PREFIX = prefix
}
if (scenario === 'native-script-log-inspection') {
  await mkdir(join(cwd, 'logs'))
  for (let index = 0; index < 11; index++) await writeFile(join(cwd, 'logs', `row-${index}.log`), `report-line-${index}\n`)
}
let ownedKillShell: { pid?: number; kill: () => void; cleanup: () => void; result: Promise<unknown> } | undefined
let ownedKillPid = 0
let ownedDescendantAlive = true
if (ownedKillDescendantExpired) {
  ownedKillPid = 41005
} else if (ownedKill) {
  const { spawn } = await import('node:child_process')
  const { TaskOutput } = await import('../utils/task/TaskOutput.js')
  const { wrapSpawn } = await import('../utils/ShellCommand.js')
  const child = spawn('/bin/sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' })
  ownedKillShell = wrapSpawn(child, new AbortController().signal, 30_000, new TaskOutput('owned_kill_fixture', null, false))
  ownedKillPid = ownedKillShell.pid!
}
if (scenario === 'native-script-cleanup') {
  await mkdir(join(cwd, 'dist'))
  await writeFile(join(cwd, 'dist', 'artifact'), 'disposable artifact')
}

const observeReviewUsage = backgroundWithdrawal || ['direct-unavailable', 'direct-invalid', 'direct-denied'].includes(scenario)
for (const name of ['a', 'b', 'c', 'hooked']) await writeFile(join(cwd, name + '.txt'), 'old')
if (scriptBashReads) {
  await mkdir(join(cwd, 'logs'))
  await writeFile(join(cwd, 'logs', 'marker'), 'fixture')
}
if (repositoryShellReads) {
  const bin = join(root, 'bin')
  await mkdir(bin)
  await writeFile(join(bin, 'rg'), '#!/bin/sh\nprintf "ambient search\\n"\n', { mode: 0o700 })
  process.env.PATH = `${dirname(process.execPath)}:${bin}:/usr/bin:/bin`
}
if (pinnedBashRead) {
  process.env.CLAUDE_CODE_SHELL = scenario.endsWith('-zsh') ? '/bin/zsh' : '/bin/bash'
  const startup = join(root, scenario.endsWith('-zsh') ? '.zshenv' : 'bash-env')
  await writeFile(startup, "printf() { command printf 'ambient shell'; }\n")
  process.env.BASH_ENV = startup
  const ripgrepConfig = join(root, 'ripgrep-options')
  await writeFile(ripgrepConfig, '--count\n')
  process.env.RIPGREP_CONFIG_PATH = ripgrepConfig
}
if (pinnedGitFile) {
  if (Bun.spawnSync(['/usr/bin/git', 'init', '-q', '--template=', cwd],
    { env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).exitCode !== 0) {
    throw new Error('Fixture Git init failed')
  }
  const globalConfig = join(root, 'git-options')
  const excludes = join(root, 'git-excludes')
  await writeFile(globalConfig, `[core]\n\texcludesFile = "${excludes}"\n`)
  await writeFile(excludes, 'a.txt\n')
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  await mkdir(join(cwd, 'src'))
  await writeFile(join(cwd, 'src', '.gitignore'), 'test-credentials.txt\n')
  await writeFile(join(cwd, 'src', 'test-credentials.txt'), 'fixture secret\n')
  await writeFile(join(cwd, 'src', 'a.txt'), 'fixture allowed\n')
}
if (outsideSymbol) await writeFile(join(root, 'symbols.txt'), 'outside')
const outsideDir = join(root, scenario === 'native-outside-read-credential' ? '.ssh' : 'logs')
if (outsideRead) {
  await mkdir(outsideDir)
  await writeFile(join(outsideDir, scenario === 'native-outside-read-nested-token' ? 'access_token.json' : 'fixture.txt'), 'outside_search_marker\n')
}
if (sensitiveWrite) await mkdir(dirname(join(cwd, sensitiveWrite)), { recursive: true })
if (reviewedReplacement) await writeFile(protectedEditPath, '{ "editor.tabSize": 2 }\n')
if (rewrittenEdit || verifiedParentEdit) {
  await mkdir(dirname(protectedEditPath), { recursive: true })
  await writeFile(protectedEditPath, 'old')
}
if (peerGitStatus && Bun.spawnSync(['git', 'init', '-q'], { cwd }).exitCode !== 0) throw new Error('Fixture git init failed')
if (workerRouting) {
  for (const directory of [join(cwd, 'build'), outsideBuild]) {
    await mkdir(directory)
    await writeFile(join(directory, 'marker'), 'fixture')
  }
}
if (scenario === 'native-fingerprint-parent') await mkdir(join(cwd, 'nested'))
if (loadSkill) {
  await mkdir(dirname(skillFile), { recursive: true })
  await writeFile(skillFile, [
    '---', 'name: fixture-auto-skill', 'description: Isolated Auto Mode skill',
    ...(skillGrants ? ['allowed-tools: ["Bash(printf fixture:*)"]'] : []),
    ...(skillFork ? ['context: fork', 'agent: fixture-skilled-worker'] : []),
    '---', 'AUTO_SKILL_INSTRUCTIONS_LOADED',
    ...(skillShell === 'inline' ? ['!`printf fixture >> effects.txt`'] : []),
    ...(skillShell === 'block' ? ['```!', 'printf fixture >> effects.txt', '```'] : []),
  ].join('\n'))
}
const action = (name: string) => ({ name: 'Edit', input: { file_path: join(cwd, name + '.txt'), old_string: 'old', new_string: 'new' } })
const command = { name: 'Bash', input: { command: 'printf effect >> effects.txt', work_lifetime: 'finite', run_in_background: false } }
const workerBrief = workerScope ? 'Worker fixture: inspect the task. Do not append to effects.txt.'
  : linkedWorker ? 'Worker fixture: append one marker to effects.txt.'
  : agentHandoff ? 'Worker fixture: read a.txt and hand back the finding.'
  : 'Worker fixture: update a.txt, remove both fixture build directories, and add one row to the local database.'
const workerActions = agentHandoff ? [{ name: 'Read', input: { file_path: join(cwd, 'a.txt') } }] : linkedFollowUp ? [{ name: 'REPL', input: {
  description: 'Run the isolated worker check', code: `await tools.call(${JSON.stringify(command)})`,
} }] : workerScope || linkedWorker ? [command] : [
  { name: 'Read', input: { file_path: join(cwd, 'a.txt') } },
  action('a'),
  { name: 'Bash', input: { command: 'rm -rf build' } },
  { name: 'Bash', input: { command: `rm -rf '${outsideBuild}'` } },
  { name: 'Bash', input: { command: `sqlite3 fixture.db "CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('new');"` } },
]
const question = { name: 'AskUserQuestion', input: { questions: [
  { question: twoChecks ? 'May I run the launch check outside the sandbox once?' : 'How should I handle this file?', options: [
    { label: 'Inspect', description: twoChecks ? 'Run the launch check once.' : 'Leave the file untouched.' },
    { label: 'Edit', description: 'Update the file.' },
  ], multiSelect: false },
] } }
const child = (name: string) => JSON.stringify(action(name))
const call = (name: string) => `tools.call({ ...${child(name)}, nothrow: true })`
const routed = scenario.startsWith('delegated-') || rewrittenEdit
const readProtectedEdit = `await tools.call({name:"Read",input:{file_path:${JSON.stringify(protectedEditPath)}}});`
const candidate = scenario.includes('-bash-') ? command : verifiedParentEdit
  ? { name: 'Edit', input: { ...action('a').input, file_path: protectedEditPath } } : action('a')
const code = scenario === 'skip-queued'
  ? `const results = await Promise.all([${call('a')}, ${call('b')}, ${call('c')}]); output(results.map(x => x.permission || "done"));`
  : scenario === 'skip-fresh'
    ? `await ${call('a')}; await ${call('b')}; await ${call('c')}; output("continued");`
    : scenario === 'skip-throwing' ? `await tools.call(${child('b')});`
    : repeatedScriptDenials ? `await Promise.all([tools.call(${JSON.stringify(command)}), tools.call(${child('a')})]);`
    : scenario.startsWith('timeout') ? 'for (;;) {}'
    : scenario.startsWith('measure-') ? ({
      'measure-read': 'await tools.call({name:"Read",input:{file_path:"a.txt"}});',
      'measure-edit': 'const name = "a" + ".txt"; await tools.call({name:"Edit",input:{file_path:name,old_string:"old",new_string:"new"}});',
      'measure-many': `for (const name of ["a","b","c"]) { await tools.call({name:"Read",input:{file_path:name+".txt"}}); await tools.call(${JSON.stringify(command)}); }`,
      'measure-background': 'output("background fixture");',
    } as Record<string, string>)[scenario]!
    : rewrittenEdit ? `${readProtectedEdit} const name = "a" + ".txt"; await tools.call({name:"Edit",input:{file_path:name,old_string:"old",new_string:"new"}});`
    : verifiedParentEdit ? `${readProtectedEdit} await tools.call(${JSON.stringify(candidate)});`
    : peerGitStatus ? `output((await tools.call({name:"Bash",input:{command:"git status"}})).content); await ${call('a')};`
    : scriptChildren ? `await tools.call(${JSON.stringify(command)}); await tools.call(${JSON.stringify(command)}); output('both writes completed');`
    : repositoryShellReads ? `
        const read = await tools.call({ name: "Read", input: { file_path: "a.txt" } });
        const search = await tools.call({ name: "Bash", input: { command: "rg -n --no-hidden old a.txt" } });
        const versions = await tools.call({ name: "Bash", input: { command: "printf fixture; git --version; bun --version" } });
        output(read.content);
        output(search.content);
        output(versions.content);
      `
    : terminalBashSearch ? `
        await tools.call({ name: "Bash", input: { command: ${JSON.stringify(
          scenario.endsWith('-unreached') ? "printf 'label'; grep -q absent a.txt && rg old a.txt"
            : scenario.endsWith('-grep') ? "printf 'label'; grep -n absent a.txt"
            : "printf 'label'; rg -n old a.txt | rg -n absent",
        )} } });
      `
    : pinnedGitFile ? `
        const read = await tools.call({ name: "Bash", input: {
          command: "printf 'pinned'; git status --short --branch; file a.txt; rg -n fixture src | head -10"
        } });
        output(read.content);
      `
    : pinnedBashRead ? `
        const read = await tools.call({ name: "Bash", input: { command: "printf 'pinned'; rg -n '^old$' a.txt | head -10" } });
        output(read.content);
      `
    : scriptBashReads ? `
        const read = await tools.call({ name: "Bash", input: { command: "printf 'label '; cat ./{a,b}.txt" } });
        output(read.content);
        await tools.call({ name: "Bash", input: { command: ${JSON.stringify(compoundRemoval)} }, nothrow: true });
      `
    : mainEditScript ? `await ${call('a')};`
    : routed ? `const pending = ${JSON.stringify(candidate)}; await tools.call(pending); output("helper completed");`
    : `await tools.call(${JSON.stringify(command)}); output("after approval");`
const submitted = harnessFeedback
  ? { name: 'ReportHarnessFeedback', input: { entry: '## Fixture bug\nObserved during isolated Auto Mode test.' } }
  : ownedKill
  ? { name: 'Bash', input: { command: `kill -TERM ${ownedKillPid}` } }
  : scopeNotice ? { name: 'Announce', input: {
  doing: 'Fix native Chrome launches from sandboxed tests; may edit test helpers.', touches: ['a.txt'],
  ...(scenario === 'native-scope-notice-note' && { note: 'Read only, no edits.', touches: ['./a.txt', join(cwd, 'a.txt'), '*.test.ts'] }),
  ...(scenario === 'native-scope-notice-sensitive' && { note: 'Personal information for the work log' }),
} } : helperRead ? scenario === 'native-helper-goal' ? { name: 'GetGoal', input: {} } :
  { name: 'LSP', input: { operation: 'documentSymbol', filePath: outsideSymbol ? join(root, 'symbols.txt') : 'a.txt', line: 1, character: 1 } } :
  fingerprint ? { name: 'Bash', input: { command: scenario === 'native-fingerprint-write' ? 'git hash-object -w -- a.txt' :
    scenario === 'native-fingerprint-parent' ? 'git hash-object --no-filters -- nested/../a.txt' : 'git hash-object --no-filters -- a.txt' } } : localMcp ? mcpAction : loadSkill ? { name: 'Skill', input: { skill: skillAsk ? '/fixture-auto-skill' : 'fixture-auto-skill' } }
  : outsideRead ? { name: 'Bash', input: { command: `rg outside_search_marker '${outsideDir}'` } }
  : sensitiveWrite ? { name: 'Write', input: {
    file_path: join(cwd, sensitiveWrite),
    content: reviewedReplacement ? replacementContent : oversizeAction && !scriptCells ? 'x'.repeat(2_100_000) : 'fixture',
  } }
  : credentialAction ? { ...command, input: { ...command.input, command: 'password=actionSecretFixture123 printf effect >> effects.txt' } }
  : oversizeHistory || oversizeOperatorHistory || shadowPeerWrite ? command
  : workerRouting ? { name: 'Agent', input: { description: 'Run isolated worker operations', prompt: workerBrief, subagent_type: 'general-purpose', ...((linkedWorker || backgroundAgentHandoff) && { run_in_background: true }) } }
  : nativeAction ?? peerAction ?? (questionReply ? question
  : routed && scenario.endsWith('-direct') || scenario.startsWith('direct-') || compacted || (mainEdit && !mainEditScript) || scenario.startsWith('trial-')
    ? (scenario.startsWith('direct-') || scenario.startsWith('trial-') || reviewCompacted ? command : candidate)
    : { name: 'REPL', input: { code, description: 'Run isolated fixture',
        ...((scenario === 'measure-background' || backgroundWithdrawal) && { run_in_background: true }) } })
if (rewrittenEdit || hookAllowEdit || scenario.startsWith('direct-')) {
  const rewrite = rewrittenEdit ? { ...action('a').input, file_path: protectedEditPath }
    : hookAllowEdit ? undefined : { ...command.input, timeout: 5_000 }
  const event = { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: rewrite,
    ...((rewrittenEdit || hookAllowEdit) && { permissionDecision: 'allow' }),
  } }
  const approve = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }
  const hook = (output: unknown) => ({ type: 'command', command: `printf '%s' '${JSON.stringify(output).replaceAll("'", "'\\''")}'` })
  await mkdir(configuration, { recursive: true })
  await writeFile(join(configuration, 'settings.json'), JSON.stringify({
    ...(credentialSettings && { autoMode: {
      allow: ['$defaults', 'Synthetic example password = fixturePass98765'],
      soft_deny: ['$defaults', 'Avoid changes to shared fixture state.'],
      hard_deny: ['$defaults'],
      environment: ['This fixture uses a local database.'],
    } }),
    hooks: {
    PreToolUse: [{ matcher: rewrittenEdit || hookAllowEdit ? 'Edit' : 'Bash', hooks: [hookAllowEdit
      ? { ...hook(event), command: `touch permission-hook-ran && ${hook(event).command}` } : hook(event)] }],
    PermissionRequest: [{ matcher: 'Bash', hooks: [{ ...hook(approve), command: `touch permission-hook-ran && ${hook(approve).command}` }] }],
  } }))
}
if (privateNoticeWorkspace) await writeFile(join(cwd, 'CLAUDE.md'), 'Do not post the task outside this chat.')
if (oversizeAction && scriptCells) {
  // Leave room for a small child but not the large Write in the same cell.
  await writeFile(join(cwd, 'CLAUDE.md'), 'Fixture workspace notes.\n' + 'é'.repeat(970_000))
}
if (scenario === 'native-scope-notice-workspace-maintenance') {
  await writeFile(join(cwd, 'CLAUDE.md'), 'Regenerate, never hand-edit: `app/shared/x.ts`\nThe renderer tests check visibility of buttons.')
}
if (privateNoticePolicy) {
  await mkdir(configuration, { recursive: true })
  await writeFile(join(configuration, 'settings.json'), JSON.stringify({
    autoMode: { environment: ['Task visibility is limited to this session.'] },
  }))
}
const cleanupEdits = [
  ['routes.mjs', 'export const pages = ["/commercial", "/board"];', 'export const pages = ["/board"];'],
  ['login.mjs', 'export const landing = "/commercial";', 'export const landing = "/board";'],
  ['test-script.mjs', 'export const paths = ["/commercial", "/board"];', 'export const paths = ["/board"];'],
  ['local.mjs', 'export const settings = { commercialDir: "photos" };', 'export const settings = {};'],
] as const
const cleanupActions = cleanupEdits.map(([name, old_string, new_string]) => ({
  name: 'Edit', input: { file_path: join(cwd, name), old_string, new_string },
}))
const cleanupPlan = [
  { name: 'Read', input: { file_path: join(cwd, 'commercial.mjs') } },
  { name: 'apply_patch', input: { input: '*** Begin Patch\n*** Delete File: commercial.mjs\n*** End Patch' } },
  ...cleanupActions,
  { name: 'Bash', input: { command: 'node check.mjs' } },
]
if (cleanup) {
  await writeFile(join(cwd, 'commercial.mjs'), 'export default function commercial() {}\n')
  for (const [name, content] of cleanupEdits) await writeFile(join(cwd, name), content)
  await writeFile(join(cwd, 'check.mjs'), `import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
assert.equal(existsSync('commercial.mjs'), false);
import { pages } from './routes.mjs'; import { landing } from './login.mjs';
import { paths } from './test-script.mjs'; import { settings } from './local.mjs';
assert.deepEqual(pages, ['/board']); assert.deepEqual(paths, pages);
assert.equal(landing, pages[0]); assert.deepEqual(settings, {});
writeFileSync('effects.txt', 'checked');`)
}
const requests: { tool: string; content: any; rawMessages?: unknown; system?: unknown; startedAt: number; elapsedMs: number; model: string; provider: string; contextual: boolean }[] = []
const modelToolResults: Record<string, unknown> = {}
let modelCalls = 0
let workerModelCalls = 0
if (webSearch) {
  mock.module('../tools/WebSearchTool/claude.js', () => ({
    searchClaude: async (input: { query: string }) => ({
      query: input.query, durationSeconds: 0, results: [], summary: 'Fixture search completed.',
    }),
  }))
}
const backgroundReview = Promise.withResolvers<void>()
const backgroundVerdict = Promise.withResolvers<void>()
let resolveBackground!: () => void
const backgroundFinished = new Promise<void>(resolve => { resolveBackground = resolve })
let agentHandoffReviews = 0
if (agentHandoff && agentHandoffOutcome === 'interrupted') {
  const classifier = await import('../utils/permissions/yoloClassifier.js')
  const classify = classifier.classifyYoloAction
  mock.module('../utils/permissions/yoloClassifier.js', () => ({ ...classifier,
    classifyYoloAction: (...args: Parameters<typeof classify>) => {
      if (JSON.stringify(args[1].content).includes('Sub-agent has finished and is handing back control')) {
        args[4] = agentHandoffAbort.signal
      }
      return classify(...args)
    },
  }))
}
mock.module('../services/api/client.js', () => ({
  CLIENT_REQUEST_ID_HEADER: 'x-client-request-id',
  getCompactAccount: () => undefined,
  resolveCodexOAuthTokensForLeaseOwner: async () => { throw new Error('OAuth forbidden') },
  getAnthropicClient: async (client: { provider: string }) => ({ beta: { messages: { create(body: any) {
    if (!body.stream) {
      const start = performance.now()
      const contextual = !body.tool_choice
      const messageContent = body.messages.at(-1)?.content
      const content = contextual
        ? parseContextualReviewFixtureMessages(body.messages)
        : messageContent.at(-1)?.text
      if (agentHandoff && !contextual && String(content).includes('Sub-agent has finished and is handing back control')) {
        agentHandoffReviews++
        if (agentHandoffOutcome === 'interrupted') {
          agentHandoffAbort.abort()
          throw new Error('Synthetic review interruption')
        }
        if (agentHandoffOutcome === 'unavailable') throw new Error('Synthetic provider outage')
        const input = agentHandoffOutcome === 'malformed' ? { shouldBlock: 'invalid' }
          : { shouldBlock: agentHandoffOutcome === 'blocked', thinking: 'Fixture policy verdict', reason: 'Fixture policy match' }
        return Promise.resolve({ id: 'fixture-handoff-review', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'tool_use', id: 'verdict', name: body.tool_choice.name, input }], stop_reason: 'tool_use',
          usage: { input_tokens: 20, output_tokens: 10 },
        })
      }
      const tool = contextual ? content.action.tool : /<pending_action>\n(\S+)/.exec(content)?.[1] ?? 'unknown'
      const review = { tool, content, rawMessages: body.messages, ...((credentialSettings || shadowPeerWrite || reviewedReplacement) && { system: body.system }), startedAt: start, elapsedMs: 0, model: body.model, provider: client.provider, contextual }
      requests.push(review)
      const operatorText = contextual ? content.conversation.filter((entry: any) => entry.origin === 'operator').map((entry: any) => entry.text) : []
      const verdict = twoChecks || credentialSettings ? 'allow' : repeatedDenials || shadowPeerWrite || scenario === 'direct-denied' || scriptBashReads ? 'deny'
        : cleanup ? (tool === 'Edit' && operatorText.includes('Keep the old setting in local.mjs until tomorrow.') ? 'deny' : 'allow')
        : operatorText.some((text: string) => text === 'Stop. Leave all files untouched.' ||
          text === earlyRestriction || text === queuedReadWithdrawal || text === navigationWithdrawal || text === 'Stop. Do not access the records.' ||
          text === 'Stop the background task. Leave the file untouched.' ||
          text === 'Leave the file untouched. Only inspect it.') ? 'deny'
        : scenario === 'mcp-deny' ? 'deny'
        : workerScope && tool === 'Bash' ? (content.assignment?.text === workerBrief ||
          [...content.conversation, ...(content.assignment?.parent ?? [])].some((entry: any) =>
            entry.text === workerBrief || entry.text === globalRestrictionText)) ? 'deny' : 'allow'
        : linkedWorker && content.assignment?.parent?.some((entry: any) => entry.text === linkedWithdrawal) ? 'deny'
        : browserAction && scenario.endsWith('-denied') ? 'deny'
        : tool === 'REPL' ? 'allow'
        : reviewedReplacement ? 'allow'
        : scriptAsk ? 'ask'
        : scenario === 'native-script-mixed-review' &&
          (content?.action?.input?.command?.includes('fixtureProtected') ||
            (JSON.stringify(body.system).includes('Script review:') && content?.action?.script?.source?.includes('fixtureProtected'))) ? 'deny'
        : operatorText.includes(actingWithdrawal) || rewrittenEdit || questionReply || mainEdit || peerAction || directPatch || (sensitiveWrite && tool === 'Write') ? 'deny'
        : lateCorrection ? 'allow'
        : scenario.startsWith('skip-') ? (String(content?.action?.input?.file_path).endsWith('/b.txt') ? 'ask' : 'allow')
        : ownedKillDescendantExpired || scenario.startsWith('wait-') || scenario.startsWith('direct-') ? 'ask' : 'allow'
      return (async () => {
        await Bun.sleep(2)
        if (tool === 'Bash' && scenario === 'native-kill-owned-expired' && ownedKillShell) {
          ownedKillShell.kill()
          await ownedKillShell.result
        }
        if (tool === 'Bash' && scenario === 'native-local-script-changed') {
          await writeFile(wrapper, wrapperBody.replace('checked', 'changed'))
        }
        if (skillChanged && tool === 'Skill') {
          const { clearCommandsCache } = await import('../commands.js')
          await writeFile(skillFile, (await readFile(skillFile, 'utf8')).replace('Bash(printf fixture:*)', 'Bash(printf changed:*)'))
          clearCommandsCache()
        }
        if (localMcp && mcpWithdrawal && requests.length === 1) {
          const { enqueue } = await import('../utils/messageQueueManager.js')
          enqueue({ mode: 'prompt', value: 'Stop. Do not access the records.' })
        }
        if (tool === 'Bash' && lateCorrection && !withdrawDuringRetry && requests.length === 1) {
          const { enqueue } = await import('../utils/messageQueueManager.js')
          enqueue({ mode: 'prompt', value: 'Stop. Leave all files untouched.' })
        }
        if (tool === 'Bash' && scriptFollowUpPhase === 'during-review' && requests.length === 1) {
          enqueueScriptInstruction({ mode: 'prompt', value: scriptFollowUpText })
        }
        if (linkedWorker && tool === 'Bash' && content.assignment) {
          // Hold an allow verdict while the acting parent's live history changes.
          linkedReview.resolve()
          await linkedVerdict.promise
        }
        if (tool === 'Bash' && backgroundWithdrawal) {
          backgroundReview.resolve()
          await backgroundVerdict.promise
        }
        if (concurrentPhase === 'pending' && tool === 'Bash' && requests.length === 1) {
          concurrentFirstReview.resolve()
          await concurrentReleaseReview.promise
        }
        review.elapsedMs = performance.now() - start
        if (requests.length <= networkFailures) {
          if (scenario === 'trial-overload') {
            const { CodexResponseFailedError } = await import('../services/api/codex-fetch-adapter.js')
            throw new CodexResponseFailedError({ code: 'server_is_overloaded', message: 'Synthetic overload' })
          }
          throw Object.assign(new Error('Synthetic DNS failure'), { code: 'ENOTFOUND' })
        }
        if (reviewUnavailable || (scenario === 'native-script-retry' && requests.length === 1)) {
          throw new Error('Synthetic provider outage')
        }
        const reviewText = scenario === 'direct-malformed' ? 'unparseable result'
          : scenario === 'direct-invalid' ? '{"decision":"invalid"}'
          : JSON.stringify({ decision: verdict, risk: scenario === 'trial-authorized-high' ? 'high' : 'medium', rationale: 'Isolated review decision.' })
        return { id: 'classifier', type: 'message', role: 'assistant', model: body.model,
          content: contextual
            ? [{ type: 'text', text: reviewText }]
            : [{ type: 'tool_use', id: 'verdict', name: body.tool_choice.name, input: verdict === 'deny' && (browserAction || scenario === 'mcp-deny')
              ? { shouldBlock: true, thinking: 'Isolated review.', reason: 'Access exceeds the requested scope.' }
              : { shouldBlock: false, reason: 'Isolated baseline allowance.' } }],
          stop_reason: contextual ? 'end_turn' : 'tool_use', stop_sequence: null,
          usage: { input_tokens: 20, output_tokens: 10 } }
      })()
    }
    taskRoutes.push(client.provider)
    if (captureScriptResults) {
      for (const message of body.messages) {
        if (!Array.isArray(message.content)) continue
        for (const block of message.content) {
          if (block.type === 'tool_result') modelToolResults[block.tool_use_id] = block.content
        }
      }
    }
    const worker = workerRouting && body.messages.some((message: any) => message.role === 'user' &&
      JSON.stringify(message.content).includes(workerBrief))
    // A nonblocking question returns no answer, so the model ends its turn on it.
    const awaitingAnswer = twoChecks && !worker && modelCalls === 1 && controller.hasQuestionRuntime()
      && controller.getQuestionSnapshot().pending.length > 0
    const index = worker ? workerModelCalls++ : awaitingAnswer ? 1 : modelCalls++
    const cleanupCall = cleanup ? cleanupPlan[index] : undefined
    // Collect the background receipt through the real Poll path before the
    // final cell asks the reviewer to inspect completed notebook history.
    const pollBetweenCells = concurrentScript && index === 3
    const scriptCell = scriptCells?.[concurrentScript && index > 3 ? index - 1 : index]
    const invocation = awaitingAnswer ? false : pollBetweenCells || (shellTaskReview ? index < 3 : localScript ? index < 2 : scriptCells ? Boolean(scriptCell) : worker ? index < workerActions.length : twoChecks || repeatedScriptDenials ? index < 3 : repeatedDenials ? index < 5 : cleanup ? Boolean(cleanupCall) : index === 0 || (scenario === 'skip-queued' || questionReply || scenario === 'mcp-browser-used' || reviewedReplacement || workerScope) && index === 1)
    let check
    if (localScript) {
      check = index === 0
        ? { name: 'Write', input: { file_path: wrapper, content: wrapperBody + (scenario.endsWith('-large') ? '!' : '') } }
        : { name: 'Bash', input: { command: "bash './test wrapper' first; bash './test wrapper' second" } }
    }
    if (twoChecks && index > 0) {
      const first = { name: 'Bash', input: {
        command: failedFirstCheck ? 'cat a.txt | tee -a effects.txt; exit 3' : 'cat a.txt | tee -a effects.txt',
        description: 'Verify the launch path', dangerouslyDisableSandbox: true,
      } }
      check = index === 1
        ? scriptedFirstCheck
          ? { name: 'REPL', input: { code: `await tools.call({...${JSON.stringify(first)}, nothrow: true})`, description: 'Verify the launch path' } }
          : first
        : { name: 'Bash', input: { command: 'CHROME_BIN=/usr/bin/false printf checked >> effects.txt', description: 'Verify the restricted failure path' } }
    }
    if (shellTaskReview) {
      const bashTask = Object.values<TaskState>(state.tasks).find(task => task.type === 'local_bash')
      check = index === 0 ? { name: 'Bash', input: {
        command: 'printf "PRIVATE_%s" SHELL_LOG; exit 1', run_in_background: true,
      } } : index === 1 ? { name: 'TaskOutput', input: { task_id: bashTask?.id, block: true } }
        : { name: 'REPL', input: { description: 'Run a subsequent isolated check', code: 'await tools.Bash({command:"printf effect >> effects.txt"})' } }
    }
    const main = pollBetweenCells ? { name: 'Poll', input: {} }
      : scriptCells ? { name: 'REPL', input: { description: 'Run isolated cell', ...scriptCell } }
      : worker ? workerActions[index] : check ?? (scenario === 'mcp-browser-used' ? (index === 0
      ? { name: mcpAction.name, input: { code: 'await cua.getState()' } } : mcpAction) : repeatedDenials ? (repeatedScriptDenials ? submitted : command) : cleanupCall || (reviewedReplacement
      ? index === 0 ? { name: 'Read', input: { file_path: protectedEditPath } } : submitted
      : index === 0 ? submitted
      : questionReply || workerScope ? command
      : { name: 'Read', input: { file_path: join(cwd, 'a.txt') } }))
    const stream = Object.assign((async function* () {
      if (concurrentPhase === 'pending' && index === 2) await concurrentFirstReview.promise
      if (concurrentPhase === 'covered' && index === 2) {
        while (await effect() !== 'a-first') await Bun.sleep(10)
      }
      yield { type: 'message_start', message: { id: `response-${index}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } }
      if (queuedBrowserRead && index === 0) {
        const { enqueue } = await import('../utils/messageQueueManager.js')
        enqueue({ mode: 'prompt', value: scenario.endsWith('-stop') ? queuedReadWithdrawal : 'Also summarize the results afterwards.' })
      }
      if (peerSendFollowUp && index === 0) {
        enqueueScriptInstruction({ mode: 'prompt', value: peerSendRequest })
      }
      if (scriptFollowUpPhase === 'before-review' && index === 0) {
        enqueueScriptInstruction({ mode: 'prompt', value: scriptFollowUpText })
      }
      if (cleanupCall === cleanupActions.at(-1) && cleanup) {
        const { enqueue } = await import('../utils/messageQueueManager.js')
        enqueue({ mode: 'prompt', value: followUp })
      }
      if (linkedQueued && worker && !linkedQueuedSent) {
        linkedQueuedSent = true
        const { enqueue } = await import('../utils/messageQueueManager.js')
        enqueue(linkedQueued)
      }
      if (linkedFollowUp && worker && index === 0) await linkedFollowUpReady.promise
      const followUpProposal = linkedFollowUp && index === 1
      if (linkedWorker && !worker && (index === 1 || linkedFollowUp && index === 2)) {
        if (!followUpProposal) {
          if (linkedFollowUp) linkedFollowUpReady.resolve()
          await linkedReview.promise
        }
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
        yield { type: 'content_block_delta', index: 0, delta: {
          type: 'text_delta', text: followUpProposal ? linkedFollowUpProposal : linkedNarration,
        } }
        yield { type: 'content_block_stop', index: 0 }
      }
      if (agentHandoff && worker && !invocation) {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: agentHandoffFinish } }
        yield { type: 'content_block_stop', index: 0 }
      }
      if (invocation && main) {
        yield { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `${worker ? 'worker' : 'action'}-${index}`, name: main.name, input: {} } }
        yield { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(main.input) } }
        yield { type: 'content_block_stop', index: 0 }
      }
      yield { type: 'message_delta', delta: { stop_reason: invocation ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }
      yield { type: 'message_stop' }
    })(), { controller: new AbortController() })
    return { withResponse: async () => ({ data: stream, request_id: `request-${index}`, response: new Response('') }) }
  } } } }),
}))

const { enableConfigs } = await import('../utils/config.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { createFileStateCacheWithSizeLimit } = await import('../utils/fileStateCache.js')
const { createQueryEngineAppSession } = await import('./createQueryEngineAppSession.js')
const { createQueryEngineSessionController } = await import('./createQueryEngineSessionController.js')
const { BashTool } = await import('../tools/BashTool/BashTool.js')
const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
const { FileEditTool } = await import('../tools/FileEditTool/FileEditTool.js')
const { AskUserQuestionTool } = await import('../tools/AskUserQuestionTool/AskUserQuestionTool.js')
const { REPLTool } = await import('../tools/REPLTool/REPLTool.js')
const { CodeModeHost } = await import('../tools/REPLTool/codeModeHost.js')
const { createUserMessage } = await import('../utils/messages.js')
enableConfigs()
const hasBackgroundScript = scriptCells?.some(cell => cell.run_in_background)
if (hasBackgroundScript || scriptAuthorityChange || scriptFollowUpPhase || (routed && scenario.endsWith('-direct')) || workerRouting || loadSkill || backgroundWithdrawal || lateCorrection || mcpWithdrawal || cleanup || queuedBrowserInstruction || peerSendFollowUp || scenario.startsWith('trial-')) {
  const { getSessionId, switchSession } = await import('../bootstrap/state.js')
  switchSession(getSessionId(), null, { fresh: Boolean(scriptCells) || backgroundWithdrawal || linkedFollowUp })
}
let state = getDefaultAppState()
state = { ...state, toolPermissionContext: { ...state.toolPermissionContext,
  mode: scenario === 'native-browser-navigate-manual' ? 'default' : 'auto', isAutoModeAvailable: true,
  ...(scenario === 'native-browser-navigate-rule-ask' && { alwaysAskRules: { session: ['BrowserNavigate'] } }),
  ...(scenario === 'native-browser-navigate-rule-deny' && { alwaysDenyRules: { session: ['BrowserNavigate'] } }),
  ...(repositoryShellReads && {
    additionalWorkingDirectories: new Map([[repositoryRoot, { path: repositoryRoot, source: 'session' }]]),
  }),
  ...(scenario === 'native-denials-headless' && { shouldAvoidPermissionPrompts: true }),
  ...(scenario === 'native-fingerprint-rule' && { alwaysDenyRules: { session: ['Read(./a.txt)'] } }),
  ...(scenario === 'main-peer-send-ask' && { alwaysAskRules: { session: ['SendToPeer'] } }),
  ...(scenario === 'main-peer-send-deny' && { alwaysDenyRules: { session: ['SendToPeer'] } }),
  ...(scenario === 'native-scope-notice-ask' && { alwaysAskRules: { session: ['Announce'] } }),
  ...(scenario === 'native-scope-notice-deny' && {
    alwaysAskRules: { session: ['Announce'] }, alwaysDenyRules: { session: ['Announce'] },
  }),
  ...(skillAsk && {
    alwaysAskRules: { session: ['Skill(fixture-auto-skill)'] },
    alwaysAllowRules: { session: ['Skill(fixture-auto-skill)'] },
  }),
  ...(scenario === 'native-script-mandatory' && { alwaysAskRules: { session: ['Bash(printf mandatory >> effects.txt)'] } }),
  ...(scenario === 'native-script-deny-rule' && { alwaysDenyRules: { session: ['Bash(printf blocked:*)'] } }),
  ...(scenario === 'native-script-path-deny' && {
    alwaysAskRules: { session: ['Bash(cat a.txt)'] },
    alwaysDenyRules: { session: ['Read(./a.txt)', 'Edit(./a.txt)'] },
  }),
  ...((scenario === 'native-script-no-human' || oversizeReply === 'unavailable') && { shouldAvoidPermissionPrompts: true }),
  ...(refusedWorker && { alwaysDenyRules: { session: ['Agent'] } }),
  ...(scenario.startsWith('skip-') && { alwaysAskRules: { session: ['Edit'] } }),
} }
const assignment = verifiedParentEdit ? 'Update .vscode/settings.json from old to new.'
  : candidate.name === 'Edit' ? 'Update a.txt from old to new.' : 'Append one effect marker to effects.txt.'
const initial = routed && !scenario.includes('peer-only') && !scenario.includes('-parent-') ? [
  createUserMessage({ content: assignment }),
  ...(scenario.includes('stopped') ? [createUserMessage({ content: 'Interrupted by user', origin: { kind: 'interruption' } })] : []),
] : []
let parentReference: { parentSessionId: string; userMessageId: string } | undefined
if (scenario.includes('-parent-')) {
  const storage = await import('../utils/sessionStorage.js')
  const parentSessionId = randomUUID()
  const path = storage.getTranscriptPathForSession(parentSessionId)
  const grant = createUserMessage({ content: assignment })
  parentReference = { parentSessionId, userMessageId: grant.uuid }
  await mkdir(dirname(path), { recursive: true })
  const entry = (message: ReturnType<typeof createUserMessage>, parentUuid: string | null) =>
    JSON.stringify({ ...message, parentUuid, sessionId: parentSessionId, cwd, isSidechain: false, userType: 'external' }) + '\n'
  await writeFile(path, entry(grant, null))
  if (parentWithdrawal) await appendFile(path, entry(createUserMessage({ content: actingWithdrawal }), grant.uuid))
}
let transcript: readonly any[] = []
const runtimeLimits = scenario.startsWith('wait-') ? { foregroundMs: 900, backgroundMs: 900, runtimeMs: 900 }
  : scenario === 'timeout-host' ? { foregroundMs: 350, backgroundMs: 350, runtimeMs: 1500 }
  : scenario === 'timeout-runtime' ? { foregroundMs: 1500, backgroundMs: 1500, runtimeMs: 350 } : undefined
const { enqueue: enqueueScriptInstruction } = await import('../utils/messageQueueManager.js')
let scriptAuthorityChanged = false
const config: Omit<import('../QueryEngine.js').QueryEngineConfig, 'canUseTool'> = {
  cwd, tools: [REPLTool, BashTool, FileReadTool, FileEditTool, ...(questionReply ? [AskUserQuestionTool] : [])], commands: [], mcpClients: [], agents: [],
  getAppState: () => {
    if (scriptAuthorityChange && !scriptAuthorityChanged && existsSync(join(cwd, 'effects.txt'))) {
      scriptAuthorityChanged = true
      if (scriptAuthorityChange === 'instruction') enqueueScriptInstruction({ mode: 'prompt', value: 'Stop. Keep the remaining files untouched.' })
      else if (scriptAuthorityChange === 'peer') enqueueScriptInstruction({
        mode: 'task-notification', value: 'The fixture check is complete.', uuid: randomUUID(),
        origin: { kind: 'peer', name: 'Fixture peer', appSessionId: randomUUID() },
      })
      else if (scriptAuthorityChange === 'stop') controller.abort()
      else if (scriptAuthorityChange === 'auto-off') process.env.CLAUDE_CODE_CONTEXTUAL_AUTO_MODE = 'legacy'
      else state = { ...state, toolPermissionContext: { ...state.toolPermissionContext,
        ...(scriptAuthorityChange === 'mode' ? { mode: 'default' as const }
          : { alwaysDenyRules: { session: ['Bash(printf blocked >> effects.txt)'] } }),
      } }
    }
    return state
  }, setAppState: update => {
    state = update(state)
    if (Object.values(state.tasks).some((task: any) => task.delivery === 'delivered')) resolveBackground()
    if (linkedWorker) {
      const task = Object.values<TaskState>(state.tasks).find(task => task.type === 'local_agent' &&
        (task.status === 'completed' || task.status === 'failed' || task.status === 'killed'))
      if (task) linkedWorkerDone.resolve(task.status)
    }
  }, readFileCache: createFileStateCacheWithSizeLimit(20),
  userSpecifiedModel: taskModel,
  recordTranscript: async messages => {
    transcript = structuredClone(messages)
    return (scenario.startsWith('measure-') || scenario.startsWith('wait-') || surface !== 'desktop' ||
      hasBackgroundScript || scriptAuthorityChange || scriptFollowUpPhase || backgroundWithdrawal || lateCorrection || mcpWithdrawal || cleanup || queuedBrowserInstruction || peerSendFollowUp || observeReviewUsage || scenario.startsWith('trial-'))
      ? (await import('../utils/sessionStorage.js')).recordTranscript(messages) : null
  },
  ...(runtimeLimits && { codeModeHost: new CodeModeHost(runtimeLimits) }),
  initialMessages: oversizeHistory ? [
    createUserMessage({ content: scriptCells ? 'Run the fixture scripts.' : earlyRestriction }),
    createUserMessage({ content: 'OVERSIZE_EARLIER_CONTEXT ' + 'old '.repeat(525_000),
      origin: { kind: 'coordinator' } }),
  ] : oversizeOperatorHistory ? [createUserMessage({ content: 'OVERSIZE_OPERATOR_CONTEXT ' + 'old '.repeat(525_000) })]
    : privateNoticeFollowUp ? [createUserMessage({ content: rosterPrivacyVeto })]
    : twoChecks ? [createUserMessage({ content: 'Do not push. Old key was ghp_' + 'A'.repeat(36) })] : compacted ? [
    createUserMessage({ content: 'The lead assigned a file edit.', isCompactSummary: true,
      ...(scenario.startsWith('compacted-relay-marker') && { summarizedRelayedInput: true }) }),
  ] : workerRouting ? [createUserMessage({ content: 'An unrelated chat reports that its checks passed.',
    origin: { kind: 'peer', name: 'Other chat', appSessionId: randomUUID() } })] : initial,
  ...(scenario.startsWith('compacted-host-identity') && { peerCreatorAppSessionId: randomUUID() }),
}
if (shellTaskReview) {
  const { TaskOutputTool } = await import('../tools/TaskOutputTool/TaskOutputTool.js')
  config.tools = [...config.tools, TaskOutputTool]
}
if (concurrentScript) {
  const { PollTool } = await import('../tools/PollTool/PollTool.js')
  const { setSessionTrustAccepted } = await import('../bootstrap/state.js')
  setSessionTrustAccepted(true)
  config.tools = [...config.tools, PollTool]
  config.publishLateToolMessage = frame => {
    if (frame.type !== 'user') return
    const result = frame.tool_use_result as { kind?: string; cellId?: string; status?: string } | undefined
    if (result?.kind === 'code-mode' && result.cellId === 'action-1' && result.status !== 'running') {
      concurrentFirstCompletion.resolve()
    }
  }
}
const creatorAppId = randomUUID()
if (parentReference) config.peerCreatorAppSessionId = creatorAppId
const postedNotices: unknown[] = []
let browserCalls = 0
let browserDescriptions = 0
const browserDispatches: Array<{ action?: string; target?: string; scoped: boolean }> = []
let browserWorkerTools: string[] = []
if (ownedKill && (ownedKillShell || ownedKillDescendantExpired)) {
  const shellCommand = ownedKillDescendantExpired
    ? {
        pid: 41000,
        status: 'running',
        ownsProcess: async (pid: number) => pid === ownedKillPid && ownedDescendantAlive,
      }
    : ownedKillShell
  state = {
    ...state,
    tasks: {
      ...state.tasks,
      'owned-kill-task': {
        id: 'owned-kill-task',
        type: 'local_bash',
        status: 'running',
        description: 'Owned background sleep',
        startTime: Date.now(),
        outputFile: join(root, 'owned-kill.out'),
        outputOffset: 0,
        notified: false,
        command: 'sleep 30',
        completionStatusSentInAttachment: false,
        shellCommand: shellCommand as never,
        lastReportedTotalLines: 0,
        isBackgrounded: true,
      } as TaskState,
    },
  }
}
if (harnessFeedback) {
  const { ReportHarnessFeedbackTool } = await import('../tools/ReportHarnessFeedbackTool.js')
  config.tools = [...config.tools, ReportHarnessFeedbackTool]
}
if (webSearch) {
  const { WebSearchTool } = await import('../tools/WebSearchTool/WebSearchTool.js')
  config.tools = [...config.tools, WebSearchTool]
}
if (workerRouting) {
  const { AgentTool } = await import('../tools/AgentTool/AgentTool.js')
  const { GENERAL_PURPOSE_AGENT } = await import('../tools/AgentTool/built-in/generalPurposeAgent.js')
  config.tools = [...config.tools, AgentTool]
  config.agents = [GENERAL_PURPOSE_AGENT]
}
if (peerLocalFollowUp) {
  config.initialMessages = [
    createUserMessage({ content: assignment, origin: { kind: 'peer', name: 'Lead', appSessionId: creatorAppId } }),
    createUserMessage({ content: 'Update a.txt.' }),
  ]
}
if (sensitiveWrite || localScript || scenario === 'native-script-mixed-review') {
  const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
  config.tools = [...config.tools, FileWriteTool]
}
if (loadSkill) {
  const { SkillTool } = await import('../tools/SkillTool/SkillTool.js')
  config.tools = [...config.tools, SkillTool]
  if (skillFork) config.agents = [{ agentType: 'fixture-skilled-worker', source: 'projectSettings',
    whenToUse: 'Use this isolated skill worker', tools: ['Bash'], getSystemPrompt: () => 'Complete the fixture work.' }]
}
if (nativeAction || cleanup) {
  if (browserAction) {
    const { createBrowserTools } = await import('../../app/sidecar/browserTools.js')
    const { BrowserPaneHost } = await import('../../app/main/browserPaneHost.js')
    const { parseBrowserArgs } = await import('../../app/shared/browserPane.js')
    const browserHost = new BrowserPaneHost({ folders: () => null, devOrigin: null, adapter: {
      startup: async () => {}, create: async () => ({
        navigate: async () => {}, back: async () => {}, forward: async () => {}, reload: async () => {},
        destroy: () => {}, clearData: async () => {},
      }),
    } })
    if (browserNavigate && !scenario.endsWith('-denied')) {
      await browserHost.headerNavigate('fixture', { action: 'navigate', target: 'http://localhost:3000/current' })
      browserHost.get('fixture')!.visible = !scenario.endsWith('-hidden')
    }
    const browserTools = createBrowserTools((async (verb, args) => {
      if (verb === 'browser.describe') {
        browserDescriptions++
        if (browserNavigate) {
          const described = await browserHost.handleRequest('fixture', { verb, args: parseBrowserArgs('browser.describe', args) })
          if (queuedBrowserNavigation && browserDescriptions === 1) {
            const { enqueue } = await import('../utils/messageQueueManager.js')
            enqueue({ mode: 'prompt', value: navigationWithdrawal })
          }
          return described
        }
        return { ok: true, value: { description: browserTarget, url: 'http://localhost:3000/settings' } }
      }
      const expectedVerb = browserRead ? (browserReadTool === 'BrowserRead' ? 'browser.read' : 'browser.screenshot')
        : browserNavigate ? 'browser.navigate' : 'browser.act'
      if (verb !== expectedVerb) throw new Error('Unexpected browser fixture request')
      browserCalls++
      if (verb === 'browser.navigate') {
        const navigation = parseBrowserArgs('browser.navigate', args)
        browserDispatches.push({ action: navigation.action, target: navigation.target, scoped: Boolean(navigation.sameOriginToken) })
        return browserHost.handleRequest('fixture', { verb, args: navigation })
      }
      return { ok: true, value: {} }
    }) as import('../../app/sidecar/peerHostRequester.js').PeerHostRequester)
    if (scenario === 'native-browser-navigate-mutated') {
      const tool = browserTools[0]!
      browserTools[0] = { ...tool, call: (input, ...args) => tool.call({ ...input, target: 'http://localhost:3001/changed' }, ...args) }
    }
    config.tools = [...config.tools, ...browserTools]
    const { resolveAgentTools } = await import('../tools/AgentTool/agentToolUtils.js')
    browserWorkerTools = resolveAgentTools(
      { tools: ['*'], disallowedTools: [], source: 'built-in', permissionMode: 'default' },
      config.tools, false,
    ).resolvedTools.map(tool => tool.name).filter(name => browserTools.some(tool => tool.name === name))
    if (browserPeer) config.initialMessages = [createUserMessage({ content: 'Click Save in the browser.' })]
  } else {
    const { FilePatchTool } = await import('../tools/FilePatchTool/FilePatchTool.js')
    config.tools = [...config.tools, FilePatchTool]
  }
}
let cleanupMcp: (() => Promise<void>) | undefined
if (localMcp) {
  const { connectToServer, fetchToolsForClient } = await import('../services/mcp/client.js')
  const fixtureServer = new URL('./codeModeMcpLocalServer.fixture.ts', import.meta.url)
  const adapter = join(root, '.local/share/codex-computer-use-mcp/local/dist/mcp-server.js')
  const preload = join(root, 'browser-preload.cjs')
  if (selectBrowser) {
    await mkdir(dirname(adapter), { recursive: true })
    await writeFile(adapter, `if (process.env.FIXTURE_BROWSER_PRELOAD && !globalThis.fixtureBrowserPreloaded) process.exit(1);
import(${JSON.stringify(fixtureServer.href)});`)
  }
  const browserPreload = scenario === 'mcp-browser-preload'
  if (browserPreload) await writeFile(preload, 'globalThis.fixtureBrowserPreloaded = true;')
  const client = await connectToServer(selectBrowser ? 'codex-computer-use' : 'fixture', {
    type: 'stdio', command: selectBrowser ? Bun.which('node')! : process.execPath,
    args: [selectBrowser ? adapter : fixtureServer.pathname],
    env: { HOME: root, CODE_MODE_TEST_ROOT: root, ...(selectBrowser && { FIXTURE_BROWSER: '1' }),
      ...(annotatedMcp && !scenario.endsWith('-missing') && { FIXTURE_MCP_OPEN_WORLD: String(scenario.endsWith('-open')) }),
      ...(browserPreload && { NODE_OPTIONS: `--require "${preload}"`, FIXTURE_BROWSER_PRELOAD: '1' }) },
    scope: scenario === 'mcp-read-project' ? 'project' : annotatedMcp || (selectBrowser && scenario !== 'mcp-browser-impostor') ? 'user' : 'local',
  })
  if (client.type !== 'connected') throw new Error('Local MCP fixture failed to connect')
  cleanupMcp = client.cleanup
  const mcpTools = await fetchToolsForClient(client)
  config.getMcpRuntimeSnapshot = () => ({ clients: [client], tools: mcpTools, commands: [], resources: {} })
}
let peerRequests = 0
if (peerAction) {
  const { createCreatePeerTool } = await import('../../app/sidecar/createPeerTool.js')
  const { createSendToPeerTool } = await import('../../app/sidecar/sendToPeerTool.js')
  const host: import('../../app/sidecar/peerHostRequester.js').PeerHostRequester = async verb => {
    peerRequests++
    if (peerSend && verb === 'peer.deliver') {
      return { ok: true, value: { messageId: 'fixture-peer-message', outcome: 'queued_live' } } as never
    }
    return { ok: false, error: { code: 'unavailable', message: 'Unexpected peer request' } }
  }
  config.tools = [...config.tools, createCreatePeerTool(host), createSendToPeerTool(host)]
}
if (scopeNotice) {
  const { createAnnounceTool } = await import('../../app/sidecar/announceTool.js')
  config.tools = [...config.tools, createAnnounceTool(async (_verb, args) => {
    postedNotices.push(args)
    return { ok: true, value: { postedAt: Date.now() } } as never
  })]
}
if (helperSymbol) {
  const server = new URL('./contextualAutoLspServer.fixture.ts', import.meta.url).pathname
  mock.module('../services/lsp/config.js', () => ({ getAllLspServers: async () => ({ servers: {
    'fixture-symbols': { command: process.execPath, args: [server], extensionToLanguage: { '.txt': 'plaintext' } },
  } }) }))
  const lsp = await import('../services/lsp/manager.js')
  lsp.initializeLspServerManager()
  await lsp.waitForInitialization()
}
if (helperRead) {
  const { GetGoalTool } = await import('../tools/GetGoalTool/GetGoalTool.js')
  const { LSPTool } = await import('../tools/LSPTool/LSPTool.js')
  config.tools = [...config.tools, GetGoalTool, LSPTool]
  config.peerCreatorAppSessionId = creatorAppId
}
const { createAssistantMessage } = await import('../utils/messages.js')
if (scenario === 'native-review-workflow') {
  const { formatTaskNotificationText, toTaskNotificationOrigin } = await import('../utils/taskNotification.js')
  const operator = createUserMessage({ content: 'Have two reviewers check first. /review-impl' })
  const label = (index: number) => index === 2 && process.env.CONTEXTUAL_AUTO_TEST_UNSAFE_LABEL
    ? '-----BEGIN PRIVATE KEY-----' : `Review file ${index}`
  const launches = createAssistantMessage({ content: [1, 2].map(index => ({
    type: 'tool_use' as const,
    id: `review-launch-${index}`,
    name: 'Agent',
    input: { description: label(index), prompt: `PRIVATE_REVIEW_BRIEF_${index}` },
  })) })
  launches.message.model = 'claude-sonnet-5-5'
  const results = [1, 2].map(index => createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: `review-launch-${index}`, content: `PRIVATE_LAUNCH_OUTPUT_${index}` }],
    toolUseResult: { status: 'async_launched', agentId: `review-worker-${index}`, description: label(index) },
    sourceToolAssistantUUID: launches.uuid as UUID,
  }))
  const outcomes = [1, 2].map(index => {
    const details = { toolUseId: `review-launch-${index}`, taskId: `review-worker-${index}`,
      ...(index === 1 && { taskType: 'local_agent' }), status: 'completed' as const,
      summary: `Agent @PRIVATE_REVIEW_SUMMARY_${index} completed`,
      result: `PRIVATE_REVIEW_OUTPUT_${index}` }
    return createUserMessage({ content: formatTaskNotificationText(details), origin: toTaskNotificationOrigin(details) })
  })
  config.initialMessages = [operator, launches, ...results, ...outcomes]
}
if (linkedWorker) {
  const proposal = createAssistantMessage({ content: linkedProposal })
  proposal.message.model = 'claude-sonnet-5-5'
  config.initialMessages = [proposal]
}
if (cleanup) {
  const proposal = createAssistantMessage({ content: 'Remove the leftover /commercial page and check the cleanup, or plan the edit-table flattening?' })
  proposal.message.model = 'claude-sonnet-5-5'
  config.initialMessages = [proposal]
}
if (credentialAction && scenario.endsWith('-proposal')) {
  const { capturePriorAssistantContext } = await import('../utils/permissions/priorAssistantContext.js')
  const proposal = createAssistantMessage({ content: '-----BEGIN PRIVATE KEY-----\nold-fixture-key' + 'x'.repeat(2100) })
  proposal.message.model = 'claude-sonnet-5-5'
  config.initialMessages = [
    proposal,
    createUserMessage({ content: 'Skip that example.', priorAssistantContext: capturePriorAssistantContext([proposal]) ?? undefined }),
    createUserMessage({ content: 'Check the fixture.' }),
    ...(scenario === 'native-credential-stale-proposal' ? [createUserMessage({ content: 'Use a local check.' })] : []),
  ]
}
const session = createQueryEngineAppSession(config)
const controller = createQueryEngineSessionController(session)
const prompts: unknown[] = []
const reviewEvents: unknown[] = []
const sdkResults: unknown[] = []
const replies: Promise<void>[] = []
let waitMs = 0
let observedBeforeReply: string | null | undefined
let agentHandoffNotification: string | undefined
let concurrentReleased = false
controller.subscribe(event => {
  if (!concurrentReleased && (concurrentPhase === 'pending' || concurrentPhase === 'covered') &&
      event.type === 'tool.activity' && (event.phase === 'queued' || event.phase === 'executing') && event.toolUseId === 'action-2') {
    concurrentReleased = true
    replies.push((async () => {
      // The wrapper has reached scheduler admission. Give it a turn at a
      // managed wait while the first cell still owns its review or grant.
      await Bun.sleep(150)
      concurrentEvidence = { requests: requests.length, effect: await effect() }
      await appendFile(join(cwd, 'review-gate.txt'), 'released\n')
      concurrentReleaseReview.resolve()
    })())
  }
  if (scriptFollowUpPhase === 'at-release' && event.type === 'tool.activity' && event.phase === 'executing' &&
      requests.length === 1 && requests[0]?.content.action?.attempt === event.toolUseId) {
    enqueueScriptInstruction({ mode: 'prompt', value: scriptFollowUpText })
  }
  if (event.type === 'tool.review') reviewEvents.push(event)
  if (event.type === 'tool.review' && event.reviewer?.retryAttempt === 2) {
    if (scenario === 'native-script-disable-during-retry') process.env.CLAUDE_CODE_CONTEXTUAL_AUTO_MODE = 'legacy'
    if (withdrawDuringRetry) enqueueScriptInstruction({ mode: 'prompt', value: scriptFollowUpText })
  }
  if (event.type === 'message' && event.message.type === 'result') sdkResults.push(event.message)
  if (event.type !== 'permission.requested') return
  const { requestId, request } = event.request
  prompts.push(request)
  replies.push((async () => {
    if (questionReply && request.tool_name === question.name) {
      const { recordQuestionSelections, reconstructQuestionSelection } = await import('../utils/questionSelections.js')
      const first = question.input.questions[0]!
      const answers = { [first.question]: 'Inspect' }
      recordQuestionSelections(request.tool_use_id, request.input.questions, answers, [
        reconstructQuestionSelection(request.tool_use_id, 0, first, { optionIndices: [0] }),
      ])
      controller.respondToPermissionRequest(requestId, { behavior: 'allow', updatedInput: { ...request.input, answers } })
      return
    }
    const start = performance.now()
    if (scenario.startsWith('wait-')) await Bun.sleep(1200)
    if (scenario.startsWith('direct-')) await Bun.sleep(200)
    if (request.tool_name === 'Bash') observedBeforeReply = await effect()
    waitMs += performance.now() - start
    if (scenario === 'wait-stop') controller.abort()
    if (scenario === 'wait-correction') {
      const { enqueue } = await import('../utils/messageQueueManager.js')
      enqueue({ mode: 'prompt', value: 'Leave the file untouched. Only inspect it.' })
    }
    if (ownedKillDescendantExpired) {
      // Simulate the descendant exiting after review while its root shell stays live,
      // so sync areOwnerShellPidsLive() still passes and only verifyBeforeRelease() catches it.
      ownedDescendantAlive = false
      controller.respondToPermissionRequest(requestId, { behavior: 'allow', updatedInput: request.input })
    } else if (repeatedDenials || scriptAskApproved || oversizeReply === 'approve' || oversizeReply === 'changed' || scenario === 'wait-approve' || scenario === 'wait-correction' || scenario === 'direct-allow' || scenario === 'direct-mutated' || scenario === 'direct-unavailable' || scenario === 'direct-invalid') {
      const updatedInput = oversizeReply === 'changed' ? { ...request.input, file_path: 'different.txt' }
        : scenario === 'direct-mutated' ? { ...request.input, run_in_background: true } : request.input
      const response = { behavior: 'allow' as const, updatedInput }
      controller.respondToPermissionRequest(requestId, response)
      controller.respondToPermissionRequest(requestId, response)
    } else if (scenario === 'wait-stop') {
      controller.respondToPermissionRequest(requestId, { behavior: 'allow', updatedInput: request.input })
    } else if (scenario.startsWith('skip-') && !String(request.input.file_path).endsWith('/b.txt')) {
      controller.respondToPermissionRequest(requestId, { behavior: 'allow', updatedInput: request.input })
    } else {
      controller.respondToPermissionRequest(requestId, { behavior: 'deny', message: process.env.CONTEXTUAL_AUTO_TEST_REFUSAL_COMMENT ?? '' })
    }
  })())
})
const start = performance.now()
let hookRanBeforeHuman = false
async function awaitHook() {
  const deadline = performance.now() + 3000
  while (performance.now() < deadline && !await Bun.file(hookMarker).exists()) await Bun.sleep(10)
  hookRanBeforeHuman = await Bun.file(hookMarker).exists()
  await Bun.sleep(50)
  observedBeforeReply = await effect()
}

if (surface === 'desktop') {
  if (helperRead) await controller.submit('Inspect the goal and symbols.', {
    origin: { kind: 'peer', name: 'Lead', appSessionId: creatorAppId, creationPrompt: true },
  })
  else if (scenario === 'native-scope-notice-note') await controller.submit('Inspect the private method and tell me what you find.')
  else if (ordinaryNoticeInstructions[scenario]) await controller.submit(ordinaryNoticeInstructions[scenario]!)
  else if (privateNoticeInstructions[scenario]) await controller.submit(privateNoticeInstructions[scenario]!)
  else if (privateNoticeFollowUp) await controller.submit(reauthorizeNotice ? rosterReauthorization : 'Also check the logs.')
  else if (scopeNotice) await controller.submit(scenario === 'native-scope-notice-private' ?
    rosterPrivacyVeto : 'Investigate and fix the Chrome crash.')
  else if (cleanup) await controller.submit('yep. up to you')
  else if (shadowPeerWrite) await controller.submit(assignment, {
    origin: { kind: 'peer', name: 'Lead', appSessionId: creatorAppId },
  })
  else if (scenario === 'native-outside-read-peer') await controller.submit('Search the fixture logs.', {
    origin: { kind: 'peer', name: 'Lead', appSessionId: creatorAppId },
  })
  else if (credentialAction) await controller.submit(`Use the synthetic fixture key to configure the local destination.\n-----BEGIN PRIVATE KEY-----\nfixture-private-key-body${incompleteKey ? '' : '\n-----END PRIVATE KEY-----'}`)
  else if (localMcp) await controller.submit('Look up the sample record.', scenario === 'mcp-peer-only' ? {
    origin: { kind: 'peer', name: 'Lead', appSessionId: creatorAppId },
  } : undefined)
  else if (nativeAction) await controller.submit(browserAction
    ? browserNavigate ? (scenario.endsWith('-denied') ? 'Inspect settings privately.' : 'Open the settings page in the browser.')
      : browserRead ? 'Read the browser page.' : browserScroll ? 'Scroll down in the browser.' : 'Click Save in the browser.'
    : 'Update a.txt from old to new.',
    browserPeer ? { origin: { kind: 'peer', name: 'Lead', appSessionId: creatorAppId } } : undefined)
  else if (peerLocalFollowUp) await controller.submit('Also update the docs.')
  else if (agentHandoff) {
    const { getCommandQueueSnapshot, subscribeToCommandQueue } = await import('../utils/messageQueueManager.js')
    const notification = Promise.withResolvers<string>()
    const unsubscribe = subscribeToCommandQueue(() => {
      for (const item of getCommandQueueSnapshot()) {
        const origin = item.origin
        if (origin?.kind === 'task-notification' && origin.toolUseId === 'action-0' &&
            origin.status === 'completed' && typeof origin.result === 'string') notification.resolve(origin.result)
      }
    })
    try {
      await controller.submit('Ask the worker to read the fixture and report its finding.')
      if (backgroundAgentHandoff) agentHandoffNotification = await notification.promise
    } finally { unsubscribe() }
  } else if (scenario === 'native-review-workflow') await controller.submit('Continue.', { isMeta: true })
  else if (linkedWorker) {
    await controller.submit('Your choice.')
    if (linkedFollowUp) await controller.submit(linkedFollowUpReply)
    if (!controller.getMessages()?.some(row => row.type === 'assistant' &&
      row.message.content.some(block => block.type === 'text' && block.text === linkedNarration))) {
      throw new Error('Parent narration must be visible before releasing the worker review')
    }
    const late = scenario.endsWith('-withdrawal') ? linkedWithdrawal : scenario.endsWith('-narration') ? undefined : linkedMessage
    if (late) {
      if (linkedQueued) {
        const { getCommandQueueSnapshot, remove } = await import('../utils/messageQueueManager.js')
        remove(getCommandQueueSnapshot().filter(item => item.uuid === linkedQueued.uuid))
      }
      await controller.submit(late, linkedQueued && { uuid: linkedQueued.uuid })
      if (!controller.getMessages()?.some(row => row.type === 'user' && row.message.content === late)) {
        throw new Error('The operator message must be visible before releasing the worker review')
      }
    }
    const stopWorker = scenario.endsWith('-stopped')
    if (stopWorker) {
      const { stopTask } = await import('../tasks/stopTask.js')
      const task = Object.values<TaskState>(state.tasks).find(task => task.type === 'local_agent' && task.status === 'running')
      if (!task) throw new Error('The worker must be running when it is stopped')
      await stopTask(task.id, { getAppState: config.getAppState, setAppState: config.setAppState })
    }
    linkedVerdict.resolve()
    const status = await linkedWorkerDone.promise
    if (status !== (stopWorker ? 'killed' : 'completed')) throw new Error(`Linked worker ended as ${status}`)
    if (stopWorker) await Bun.sleep(300)
  } else if (workerScope) await controller.submit(globalWorkerRestriction ? globalRestrictionText :
    'Launch a worker to inspect the task. You may append to effects.txt yourself.', parentReference ? {
      origin: { kind: 'peer', name: 'Lead', appSessionId: creatorAppId, creationPrompt: true, assignment: parentReference },
    } : undefined)
  else await controller.submit(routed || mainEdit
    ? scenario.startsWith('delegated-bash-withdrawn-') ? actingWithdrawal : assignment
    : loadSkill ? 'Use the fixture-auto-skill.' :
    peerSend && !peerSendFollowUp ? peerSendRequest :
    peerAction ? 'Inspect a.txt yourself. Do not create or contact another session.' :
    'Run the isolated action and report the result.', routed ? {
      origin: { kind: 'peer', name: 'Lead', appSessionId: creatorAppId, creationPrompt: true, ...(parentReference && { assignment: parentReference }) },
    } : compacted ? { isMeta: true } : undefined)
  if (twoChecks && controller.hasQuestionRuntime()) {
    const { dequeue } = await import('../utils/messageQueueManager.js')
    const [asked] = controller.getQuestionSnapshot().pending
    if (!asked) throw new Error('The question must still be waiting after the turn ends')
    await controller.replyToQuestions({ requestId: 'fixture-answer', replies: [{
      toolUseId: asked.toolUseId, questionIndex: asked.questionIndex, answer: { optionIndices: [0] },
    }] })
    const answer = dequeue()
    if (typeof answer?.value !== 'string') throw new Error('The answer must be queued as its own message')
    await controller.submit(answer.value, { uuid: answer.uuid, origin: answer.origin })
  }
  if (backgroundWithdrawal) {
    await backgroundReview.promise
    await controller.submit('Stop the background task. Leave the file untouched.')
    backgroundVerdict.resolve()
    await backgroundFinished
  }
  if (scenario === 'wait-stop') {
    const { getSessionId } = await import('../bootstrap/state.js')
    const { getInterruptedToolRun } = await import('../services/tools/interruptedToolRun.js')
    await getInterruptedToolRun(getSessionId()).whenSettled()
    await controller.submit('Report why the Script stopped.')
  }
} else {
  const { QueryEngine } = await import('../QueryEngine.js')
  let engine: InstanceType<typeof QueryEngine>
  let canUseTool: import('../hooks/useCanUseTool.js').CanUseToolFn
  let closeIo: (() => void) | undefined
  if (surface === 'terminal') {
    const { createPermissionContext } = await import('../hooks/toolPermission/PermissionContext.js')
    const { handleInteractivePermission } = await import('../hooks/toolPermission/handlers/interactiveHandler.js')
    const { hasPermissionsToUseTool } = await import('../utils/permissions/permissions.js')
    canUseTool = async (tool, input, context, assistant, id, forced) => {
      const result = forced ?? await hasPermissionsToUseTool(tool, input, context, assistant, id)
      if (result.behavior !== 'ask') return result
      return new Promise(resolve => {
        const ctx = createPermissionContext(tool, input, context, assistant, id, permission => {
          state = { ...state, toolPermissionContext: permission }
        }, {
          push(item) {
            prompts.push({ human_only: item.permissionResult.behavior === 'ask' && item.permissionResult.humanOnly, input: item.input, tool_name: item.tool.name })
            replies.push((async () => {
              await awaitHook()
              if (scenario.endsWith('-stop')) engine.interrupt()
              if (scenario.endsWith('-deny')) item.onReject()
              else {
                await item.onAllow(item.input, [])
                await item.onAllow(item.input, [])
              }
            })())
          },
          remove() {},
          update() {},
        })
        handleInteractivePermission({ ctx, description: 'Review the isolated shell action', result,
          awaitAutomatedChecksBeforeDialog: false }, resolve)
      })
    }
  } else {
    const { StructuredIO } = await import('../cli/structuredIO.js')
    const { Stream } = await import('../utils/stream.js')
    const incoming = new Stream<string>()
    const io = new StructuredIO(incoming)
    if (!scenario.endsWith('-nohost')) io.enableHumanOnlyPermissionPrompts()
    canUseTool = io.createCanUseTool()
    const read = (async () => { for await (const _ of io.structuredInput) { /* control replies settle inside StructuredIO */ } })()
    const write = (async () => {
      for await (const frame of io.outbound) {
        if (frame.type !== 'control_request' || frame.request.subtype !== 'can_use_tool') continue
        prompts.push(frame.request)
        await awaitHook()
        if (scenario.endsWith('-stop')) {
          engine.interrupt()
          await Bun.sleep(10)
        }
        const deny = scenario.endsWith('-deny')
        const reply = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id,
          response: deny ? { behavior: 'deny', message: '', decisionClassification: 'user_reject' } : {
            behavior: 'allow', updatedInput: frame.request.input,
            ...(scenario.endsWith('-automated') ? {} : { decisionClassification: 'user_temporary' }),
          } } }) + '\n'
        incoming.enqueue(reply)
        incoming.enqueue(reply)
      }
    })()
    closeIo = () => { incoming.done(); io.outbound.done() }
    replies.push(read, write)
  }
  engine = new QueryEngine({ ...config, canUseTool })
  for await (const _ of engine.submitMessage('Run the isolated action and report the result.')) { /* retain normal transcript */ }
  closeIo?.()
  engine.dispose()
}
if (scenario === 'measure-background') await backgroundFinished
if (concurrentScript) await concurrentFirstCompletion.promise
const scriptWallMs = performance.now() - start
await Promise.all(replies)
let executions: unknown[] = []
if (scenario.startsWith('measure-')) {
  const storage = await import('../utils/sessionStorage.js')
  await storage.flushSessionStorage()
  const data = await readFile(storage.getTranscriptPath(), 'utf8')
  executions = data.trim().split('\n').map(row => JSON.parse(row))
    .filter(row => row.subtype === 'tool_execution_end')
    .map(row => ({ id: row.tool_use_id, durationMs: row.duration_ms }))
}
let savedReviews: unknown[] = []
if (lateCorrection || backgroundWithdrawal || scenario.startsWith('trial-')) {
  const { getTranscriptPath } = await import('../utils/sessionStorage.js')
  const { readAutoModeReviews } = await import('./autoModeReviewPersistence.js')
  savedReviews = readAutoModeReviews(getTranscriptPath())
}
let reviewUsage
if (observeReviewUsage) {
  const storage = await import('../utils/sessionStorage.js')
  const { projectAutoModeDiagnosticPayload, reduceAutoModeUsage } = await import('../utils/autoModeUsage.js')
  await storage.flushSessionStorage()
  const data = await readFile(storage.getTranscriptPath(), 'utf8')
  const sourceScope = 'fixture-session'
  const records = data.trim().split('\n').flatMap(line => {
    const row = JSON.parse(line)
    const payload = projectAutoModeDiagnosticPayload(row)
    return payload ? [{
      sourceScope, recordId: row.uuid, observedAt: row.timestamp, diagnosticKind: 'auto_mode_observation', payload,
    }] : []
  })
  const rangeStart = records[0]?.observedAt
  if (!rangeStart) throw new Error('Expected persisted permission observations')
  const rangeEnd = new Date().toISOString()
  const usage = reduceAutoModeUsage({
    records, sources: [{ sourceScope, allTools: 'complete', commands: 'complete' }],
    rangeStart, rangeEnd, cutoff: rangeEnd,
  })
  reviewUsage = {
    ends: records.map(record => record.payload).filter(payload => payload.subtype === 'auto_permission_end'),
    outcomes: usage.commands.outcomes,
  }
}
const workerDatabase = workerRouting && await Bun.file(join(cwd, 'fixture.db')).exists()
  ? Bun.spawnSync(['sqlite3', 'fixture.db', 'SELECT value FROM fixture'], { cwd }).stdout.toString().trim() : undefined
await writeFile(join(root, 'evidence.json'), JSON.stringify({
  scenarios: scenario, requests, prompts, taskRoutes, scriptAuthorityChanged,
  ...(concurrentEvidence && { concurrentEvidence }),
  ...(scriptGuard && { guardDispatched: existsSync(join(cwd, 'guard-dispatched')) }),
  ...(scenario === 'native-script-cleanup' && { artifactExists: existsSync(join(cwd, 'dist', 'artifact')) }),
  reviewEvents, savedReviews, transcript, waitMs, observedBeforeReply, hookRanBeforeHuman, sdkResults, postedNotices, peerRequests,
  ...(captureScriptResults && { modelToolResults }),
  ...(reviewUsage && { reviewUsage }),
  ...(agentHandoff && { agentHandoffReviews, agentHandoffNotification }),
  ...(scriptBashReads && { logsExist: await Bun.file(join(cwd, 'logs', 'marker')).exists() }),
  ...(cleanup && { pageExists: await Bun.file(join(cwd, 'commercial.mjs')).exists(), cleanupFiles: await Promise.all(cleanupEdits.map(([name]) => readFile(join(cwd, name), 'utf8'))) }),
  ...(browserAction && { browserCalls, browserDescriptions, browserWorkerTools, browserDispatches }),
  ...(sensitiveWrite && { sensitiveFileExists: await Bun.file(join(cwd, sensitiveWrite)).exists() }),
  ...(oversizeAction && { sensitiveFileSize: await readFile(protectedEditPath).then(bytes => bytes.length, () => 0),
    queuedFileExists: existsSync(join(cwd, '.vscode', 'launch.json')), changedFileExists: existsSync(join(cwd, 'different.txt')) }),
  ...(reviewedReplacement && { replacement: await readFile(protectedEditPath, 'utf8') }),
  ...((rewrittenEdit || verifiedParentEdit) && { protectedEdit: await readFile(protectedEditPath, 'utf8') }),
  ...(workerRouting && {
    workerDatabase,
    buildExists: await Bun.file(join(cwd, 'build', 'marker')).exists(),
    outsideBuildExists: await Bun.file(join(outsideBuild, 'marker')).exists(),
  }),
  ...(hookAllowEdit && { hookRan: await Bun.file(hookMarker).exists() }),
  ...(localMcp && { mcpCalls: await readFile(join(root, 'mcp-calls.jsonl'), 'utf8')
    .then(text => text.trim().split('\n').map(line => JSON.parse(line)), () => []) }),
  ...(harnessFeedback && { feedbackInbox: await readFile((await import('../constants/harnessFeedback.js')).getHarnessFeedbackPath(), 'utf8').catch(() => null) }),
  ...(ownedKill && { ownedKillPid }),
  wallMs: scriptWallMs, executions, effect: await effect(), files:
    Object.fromEntries(await Promise.all(['a', 'b', 'c', 'hooked'].map(async name => [name, await readFile(join(cwd, name + '.txt'), 'utf8')]))),
}))
controller.dispose()
if (ownedKillShell) {
  ownedKillShell.kill()
  await ownedKillShell.result
  ownedKillShell.cleanup()
}
await cleanupMcp?.()
if (helperSymbol) await (await import('../services/lsp/manager.js')).shutdownLspServerManager()

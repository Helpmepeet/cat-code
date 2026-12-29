import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SDKMessage } from '@cat-code/engine/sdk'
import type {
  DiagnosticsSnapshot,
  PermissionContextSnapshot,
  SettingsSnapshot,
  ThreadGoalSnapshot,
  WorkspaceTrustSnapshot,
} from '../../shared/protocol.js'
import type { RawMessageSessionLog } from './rawMessageLog.js'
import type { SessionMetadataView } from './messageMetadata.js'
import { SDK_MESSAGE_FIXTURE } from './sdkMessageFixtures.js'
import { MetadataInspector } from './MetadataInspector.js'
import { buildSessionInspectorState } from './sessionInspectorState.js'

const assistant: SDKMessage = {
  ...SDK_MESSAGE_FIXTURE.assistant[0]!.message,
  uuid: 'a1',
  requestId: 'req_9',
}
const result: SDKMessage = { ...SDK_MESSAGE_FIXTURE.result[0]!.message, uuid: 'r1' }

function log(messages: SDKMessage[]): RawMessageSessionLog {
  return {
    inputEnabled: true,
    messages,
    retainedBytes: 0,
    truncated: false,
    error: null,
    messageBytes: [],
  }
}

const goal: ThreadGoalSnapshot = {
  threadId: 't',
  goalId: 'goal-42',
  objective: 'Ship the inspector',
  status: 'active',
  revision: 1,
  continuationTurns: 0,
  maxContinuationTurns: 20,
  statusNote: null,
  tokensUsed: 12000,
  tokenBudget: 50000,
  timeUsedSeconds: 125,
  createdAtMs: 0,
  updatedAtMs: 1,
  summary: '',
}

const session: SessionMetadataView = {
  sessionId: 'engine-xyz',
  mode: 'normal',
  permissionMode: 'acceptEdits',
  tag: 'p4-6b',
  threadGoal: goal,
}

const noop = () => {}
const tasks = {
  items: [],
  subagents: [{
    toolUseId: 'toolu-parent',
    agentId: 'agent-7',
    agentName: 'Ritchie',
    agentType: 'verification',
    isSidechain: true as const,
    spawnedAt: Date.UTC(2026, 6, 26, 12, 4, 18),
    isBackgrounded: false,
  }],
}

test('renders the read-only drawer with the session + goal sections', () => {
  const html = renderToStaticMarkup(
    <MetadataInspector session={session} log={log([assistant, result])} onClose={noop} />,
  )
  expect(html).toContain('read-only')
  expect(html).toContain('role="dialog"')
  expect(html).toContain('aria-modal="true"')
  expect(html).toContain('tabindex="-1"')
  expect(html).toContain('engine-xyz')
  expect(html).toContain('acceptEdits')
  expect(html).toContain('>normal<')
  expect(html).not.toContain('agent')
  expect(html).toContain('#p4-6b')
  expect(html).toContain('Ship the inspector')
  expect(html).toContain('goal-42')
})

test('defaults the selected message to the last one (the result frame + its usage)', () => {
  const html = renderToStaticMarkup(
    <MetadataInspector session={session} log={log([assistant, result])} onClose={noop} />,
  )
  // Result frame is last → Usage & cost section shows its real numbers.
  expect(html).toContain('Usage &amp; cost')
  expect(html).toContain('$0.0421')
  expect(html).toContain('5321 ms')
})

test('shows the honest "Not available" deferral note, never mocked worktree/file data', () => {
  const html = renderToStaticMarkup(
    <MetadataInspector session={session} log={log([assistant])} onClose={noop} />,
  )
  expect(html).toContain('Not available')
  expect(html).toContain('left out rather than invented')
  // P4-31: the note used to claim attribution was "model and surface", while no
  // Surface row was ever rendered and no per-message surface field exists on any
  // frame. It now states that absence instead of contradicting itself.
  expect(html).toContain('No per-message account or client surface is recorded')
  expect(html).not.toContain('>Surface<')
})

test('degrades cleanly with an empty log and no session', () => {
  const html = renderToStaticMarkup(
    <MetadataInspector session={null} log={log([])} onClose={noop} />,
  )
  expect(html).toContain('No messages retained')
  expect(html).toContain('No goal on this thread.')
})

/* ------------------------------------------------------------------------- *
 * CC-19 §4 — the live session state relocated from Settings
 * ------------------------------------------------------------------------- */

const settingsSnapshot: SettingsSnapshot = {
  layers: [
    {
      source: 'userSettings',
      origin: '/home/me/.cat-code/settings.json',
      keys: ['model', 'theme'],
    },
    {
      source: 'policySettings',
      origin: '/Library/managed.json',
      keys: ['autoUpdates'],
    },
  ],
  resolved: [
    { key: 'model', source: 'userSettings', editable: true, managed: false },
    { key: 'autoUpdates', source: 'policySettings', editable: false, managed: true },
  ],
  policyOrigin: 'plist',
  editableValues: [
    { key: 'model', value: 'gpt-5.6-luna', source: 'userSettings' },
  ],
  permissionDefaultMode: { value: 'plan', source: 'userSettings' },
}

const permissionContext: PermissionContextSnapshot = {
  mode: 'acceptEdits',
  alwaysAllowRules: { userSettings: ['Bash(ls:*)'] },
  alwaysDenyRules: {},
  alwaysAskRules: {},
  ruleMetadata: [
    {
      behavior: 'allow',
      source: 'userSettings',
      rule: 'Bash(ls:*)',
      matchType: 'prefix',
    },
  ],
  managedRulesOnly: false,
  permissionClassifierEnabled: true,
  additionalWorkingDirectories: [
    { path: '/repo/docs', source: 'cliArg' },
    { path: '/scratch', source: 'session' },
  ],
  isBypassPermissionsModeAvailable: false,
}

const workspaceTrust: WorkspaceTrustSnapshot = {
  trusted: true,
  detectedRepo: 'helpmepeet/cat-code',
  trustRoot: '/repo',
}

const diagnostics: DiagnosticsSnapshot = {
  version: '9.9.9-inspector',
  mainLoopModel: 'gpt-5.6-luna',
  mainLoopModelForSession: 'gpt-5.6-luna',
  reasoningEffort: 'low',
  fastMode: false,
  sandboxEnabled: true,
  gitBranch: null,
  installationWarnings: [],
  healthWarnings: ['auto-update is disabled'],
  memoryWarnings: [],
}

const fullState = buildSessionInspectorState({
  cwd: '/repo',
  settings: settingsSnapshot,
  permissionContext,
  workspaceTrust,
  diagnostics,
  runControls: null,
})

function renderInspector(sessionState?: Parameters<typeof MetadataInspector>[0]['sessionState']) {
  return renderToStaticMarkup(
    <MetadataInspector
      session={session}
      log={log([assistant])}
      onClose={noop}
      sessionState={sessionState}
    />,
  )
}

test('an unwired drawer says so ONCE and shows no live section at all', () => {
  const html = renderInspector(undefined)
  expect(html).toContain('Live session state')
  // A directive with no reason. The copy it replaced named a module and a prop
  // and explained our own wiring gap (CLAUDE.md §7).
  expect(html).toContain('See these from the CLI')
  expect(html).not.toContain('sessionState')
  // The five live sections must not render at all — an unwired drawer that
  // printed empty Workspace/Permissions headings would read as "this session
  // has none of these".
  expect(html).not.toContain('Effective settings')
  expect(html).not.toContain('Engine diagnostics')
  expect(html).not.toContain('Trust root')
  expect(html).not.toContain('Flags')
})

test('a wired drawer with nothing read states each seam as unavailable, not the app gap', () => {
  const html = renderInspector(
    buildSessionInspectorState({
      cwd: '/repo',
      settings: null,
      permissionContext: null,
      workspaceTrust: null,
      diagnostics: null,
      runControls: null,
    }),
  )
  expect(html).not.toContain('App passes no sessionState')
  // Each names the CONDITION, never the frame that failed to arrive (§7).
  expect(html).toContain('Settings are unavailable for this session')
  expect(html).toContain('Permission mode and rules are unavailable for this session')
  expect(html).toContain('Trust state is unavailable for this session')
  expect(html).toContain('Diagnostics are unavailable for this session')
  // The cwd IS known even with every snapshot missing — it comes off the roster.
  expect(html).toContain('Working directory')
  expect(html).toContain('/repo')
})

test('workspace facts render trust, its real write root, and the detected repo', () => {
  const html = renderInspector(fullState)
  expect(html).toContain('Trust root')
  expect(html).toContain('/repo')
  expect(html).toContain('helpmepeet/cat-code')
  // The trust WORD is what the operator reads — assert the rendered state, not
  // merely that a trust row exists.
  expect(html).toContain('>trusted<')
  expect(html).not.toContain('>untrusted<')
})

test('an untrusted workspace renders as untrusted', () => {
  const html = renderInspector(
    buildSessionInspectorState({
      ...fullState,
      workspaceTrust: { ...workspaceTrust, trusted: false, detectedRepo: null },
    }),
  )
  expect(html).toContain('>untrusted<')
  // detectedRepo null is a real answer, not a blank.
  expect(html).toContain('>none<')
})

test('extra directories are counted per source and the cliArg ambiguity is stated', () => {
  const html = renderInspector(fullState)
  expect(html).toContain('Extra directories')
  // Each count names its origin in words. The engine's own source tokens
  // (`cliArg`) are code vocabulary and must never reach the drawer (§7).
  expect(html).toContain('2 · 1 from a launch flag, 1 from this session')
  expect(html).not.toContain('cliArg')
  expect(html).toContain(
    'cannot tell which of these directories are just for this session',
  )
  // The evidence for that claim is a source path with a line range, which is
  // the one thing §7 names outright. It belongs in the code comment.
  expect(html).not.toContain('permissionSetup.ts')
})

test('an unrecognized directory source is described, never printed as its token', () => {
  const html = renderInspector(
    buildSessionInspectorState({
      ...fullState,
      permissionContext: {
        ...permissionContext,
        additionalWorkingDirectories: [{ path: '/tmp/x', source: 'mcpConfig' }],
      },
    }),
  )
  expect(html).toContain('1 · 1 from another source')
  // Scoped to the counted row: the authoritative path list below it is
  // `PermissionRulesEditor`'s, which labels its own sources.
  expect(html).not.toContain('1 mcpConfig')
})

test('no cliArg directory means the ambiguity caveat is NOT printed', () => {
  const html = renderInspector(
    buildSessionInspectorState({
      ...fullState,
      permissionContext: {
        ...permissionContext,
        additionalWorkingDirectories: [{ path: '/scratch', source: 'session' }],
      },
    }),
  )
  expect(html).toContain('1 · 1 from this session')
  expect(html).not.toContain('permissionSetup.ts')
})

test('the live permission context renders read-only: mode, rules, classifier, no mode buttons', () => {
  const html = renderInspector(fullState)
  expect(html).toContain('Current permission mode: Accept edits')
  expect(html).toContain('Bash(ls:*)')
  expect(html).toContain('starts with')
  expect(html).toContain('Permission classifier: on')
  // T6b — this drawer never offers a mode control. `aria-pressed` is only ever
  // emitted by PermissionRulesEditor's mode buttons, so its absence proves
  // `showModes={false}` reached the component.
  expect(html).not.toContain('aria-pressed')
  // The durable default still shows, badged with the layer it came from.
  expect(html).toContain('Default permission mode: Plan')
})

test('effective settings list every resolved key, high-precedence layer first', () => {
  const html = renderInspector(fullState)
  // Layer summary ordered policy → user (the snapshot lists them the other way).
  expect(html.indexOf('/Library/managed.json')).toBeLessThan(
    html.indexOf('/home/me/.cat-code/settings.json'),
  )
  expect(html).toContain('2 keys')
  // Keys sorted; only the allowlisted one carries a value.
  expect(html.indexOf('autoUpdates')).toBeLessThan(html.indexOf('>model<'))
  expect(html).toContain('gpt-5.6-luna')
  expect(html).toContain('1 of 2 keys arrive here with a value')
})

test('flags and run controls are honest that no launch argv reaches the renderer', () => {
  const html = renderInspector(fullState)
  expect(html).toContain('none: no --settings file or SDK inline settings')
  expect(html).toContain('Model override')
  expect(html).toContain('not a record of how the session was launched')
  expect(html).toContain('Fast mode')
  expect(html).toContain('>off<')
})

test('an unset reasoning effort reads as the provider default, never as a value', () => {
  const html = renderInspector(
    buildSessionInspectorState({
      ...fullState,
      diagnostics: { ...diagnostics, reasoningEffort: null, mainLoopModel: null },
    }),
  )
  expect(html).toContain('provider default')
  // A missing override is "none", not a silent fallback to the resolved model.
  expect(html).toContain('>none<')
})

test('a real flag layer is reported with the keys it wins', () => {
  const html = renderInspector(
    buildSessionInspectorState({
      ...fullState,
      settings: {
        ...settingsSnapshot,
        layers: [
          ...settingsSnapshot.layers,
          {
            source: 'flagSettings',
            origin: '/tmp/flag-settings.json',
            keys: ['verbose'],
          },
        ],
        resolved: [
          ...settingsSnapshot.resolved,
          { key: 'verbose', source: 'flagSettings', editable: false, managed: false },
        ],
      },
    }),
  )
  expect(html).toContain('/tmp/flag-settings.json')
  expect(html).toContain('Keys it wins')
  expect(html).not.toContain('none: no --settings file')
})

test('engine diagnostics render the real warnings and a clean list as "no issues"', () => {
  const html = renderInspector(fullState)
  expect(html).toContain('9.9.9-inspector')
  expect(html).toContain('auto-update is disabled')
  expect(html).toContain('no issues')
  expect(html).toContain('>enabled<')
})

test('basic diagnostics render while installation checks remain unavailable', () => {
  const { installationWarnings: _installationWarnings, healthWarnings: _healthWarnings, ...facts } = diagnostics
  const html = renderInspector({
    ...fullState,
    diagnostics: { ...facts, memoryWarnings: ['fixture memory warning'] },
  })
  expect(html).toContain('>enabled<')
  expect(html).toContain('fixture memory warning')
  expect(html).toContain('Installation checks run when this chat is idle.')
  expect(html).not.toContain('no issues')
})

test('IDE / LSP status is simply absent, with no note about why', () => {
  const html = renderInspector(fullState)
  // An absent section is not a surprise worth a sentence, and the sentence that
  // was there explained our own gap rather than anything the user can act on.
  expect(html).not.toContain('language-server')
  expect(html).not.toContain('Editor and language')
})

/* ------------------------------------------------------------------------- *
 * P4-31 — drawer chrome + the subagent / compaction conditional sections
 * ------------------------------------------------------------------------- */

test('matches the prototype chrome and source-backed conditional sections', () => {
  const child: SDKMessage = {
    ...assistant,
    uuid: 'child-1',
    parent_tool_use_id: 'toolu-parent',
  }
  const compact: SDKMessage = {
    type: 'system',
    subtype: 'compact_boundary',
    uuid: 'compact-1',
    session_id: 'engine-xyz',
    models: [],
    account: {},
    compact_metadata: {
      trigger: 'auto',
      pre_tokens: 178400,
      messages_summarized: 34,
      preserved_segment: {
        head_uuid: 'u_01',
        anchor_uuid: 'u_19',
        tail_uuid: 'u_33',
      },
    },
  }

  const childHtml = renderToStaticMarkup(
    <MetadataInspector session={session} log={log([child])} tasks={tasks} onClose={noop} />,
  )
  expect(childHtml).toContain('animate-drawer-in')
  expect(childHtml).toContain('Subagent')
  expect(childHtml).toContain('Ritchie')
  expect(childHtml).toContain('verification')
  expect(childHtml).toContain('agent-7')
  expect(childHtml).toContain('yes')

  const compactHtml = renderToStaticMarkup(
    <MetadataInspector session={session} log={log([compact])} onClose={noop} />,
  )
  expect(compactHtml).toContain('Messages summarized')
  expect(compactHtml).toContain('34')
  expect(compactHtml).toContain('178k')
  expect(compactHtml).toContain('u_01')
  expect(compactHtml).toContain('u_33')
})

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

// The channel names themselves live in `app/shared/ipcChannels.ts` so preload
// and main send and listen on the same literals by construction. The pinned
// literal therefore belongs to that file; the sender signature that rides it
// stays pinned here.
function readChannelNames(): string {
  return readFileSync(new URL('../shared/ipcChannels.ts', import.meta.url), 'utf8')
}

test('browser pane controls and layout use fixed guarded channels with no renderer URL', () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const sent: unknown[] = []
  const guarded: unknown[] = []
  for (const [method, channel] of [['browserPaneCommand', 'CH_BROWSER_PANE_COMMAND'], ['reportBrowserPaneLayout', 'CH_BROWSER_PANE_LAYOUT']] as const) {
    const start = source.indexOf(`  ${method}(`)
    const end = source.indexOf('\n  },', start)
    if (start < 0 || end < 0) throw new Error(`Missing ${method} sender`)
    const sender = new Function('ipcRenderer', 'sendGuard', channel, `return ({${source.slice(start, end + 4)}}).${method}`)(
      { invoke: (_channel: string, value: unknown) => { sent.push(value) }, send: (_channel: string, value: unknown) => { sent.push(value) } },
      { assertAllowed: (value: unknown) => { guarded.push(value) } }, channel)
    const value = method === 'browserPaneCommand'
      ? { appSessionId: 's', command: 'external' }
      : { appSessionId: 's', rect: { x: 20, y: 30, width: 500, height: 400 }, overlay: false, accent: { r: 244, g: 114, b: 182 } }
    sender(value)
    expect(sent.at(-1)).toEqual(value)
    expect(guarded.at(-1)).toEqual(value)
  }
})

test('file preview preparation forwards optional navigation authority through the guarded sender', () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const start = source.indexOf('  prepareFilePreview(')
  const end = source.indexOf('\n  },', start)
  if (start < 0 || end < 0) throw new Error('Missing file preview sender')
  const guarded: unknown[] = []
  const invoked: Array<[string, unknown]> = []
  const sender = new Function('ipcRenderer', 'sendGuard', 'CH_FILE_PREVIEW_PREPARE', `return ({${source.slice(start, end + 4)}}).prepareFilePreview`)(
    { invoke: (channel: string, payload: unknown) => { invoked.push([channel, payload]) } },
    { assertAllowed: (payload: unknown) => { guarded.push(payload) } },
    'preview-prepare',
  )
  const origin = { id: 'preview', revision: 2 }
  sender('s', '/tmp/report.html')
  sender('s', '/tmp/next.html', origin)
  sender('s', '/tmp/large.log', undefined, 'end')
  expect(guarded).toEqual([
    { appSessionId: 's', path: '/tmp/report.html' },
    { appSessionId: 's', path: '/tmp/next.html', source: origin },
    { appSessionId: 's', path: '/tmp/large.log', textWindow: 'end' },
  ])
  expect(invoked).toEqual(guarded.map(payload => ['preview-prepare', payload]))
})

test('every fixed renderer-to-main sender passes through the shared IPC guard', () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const channels = readChannelNames()

  expect(channels).toContain("export const CH_RESTART = 'catcode:restart'")
  expect(source).toContain('restart(sessionId: SessionId): Promise<HostResult<void>>')
  expect(channels).toContain("export const CH_SET_MODE = 'catcode:set-mode'")
  expect(source).toContain(
    'setPermissionMode(sessionId: SessionId, mode: PermissionSetModeMode): void',
  )
  expect(channels).toContain("export const CH_APPROVE_PLAN = 'catcode:approve-plan'")
  expect(source).toContain('ipcRenderer.send(CH_APPROVE_PLAN, payload)')
  // C5 (P4-20) — AskUserQuestion answer sender rides its own fixed channel.
  expect(channels).toContain(
    "export const CH_ANSWER_QUESTIONS = 'catcode:answer-questions'",
  )
  expect(source).toContain('answerQuestions(')
  // P4-5 — account lifecycle verb sender rides its own fixed channel (HC3).
  expect(channels).toContain("export const CH_ACCOUNT_VERB = 'catcode:account-verb'")
  expect(source).toContain(
    'accountVerb(sessionId: SessionId, verb: AccountSwitchMessage): void',
  )
  expect(channels).toContain(
    "export const CH_HOST_ACCOUNT_DELETE = 'catcode:host:account-delete'",
  )
  expect(source).toContain('deleteAccount(verb: AccountDeleteMessage)')
  expect(channels).toContain(
    "export const CH_HOST_ACCOUNT_SIGN_OUT = 'catcode:host:account-sign-out'",
  )
  expect(source).toContain(
    'signOutAccount(verb: AccountLogoutMessage): Promise<AccountResultFrame>',
  )
  // P4-15 — workspace-trust accept verb sender rides its own fixed channel (HC3).
  expect(channels).toContain(
    "export const CH_WORKSPACE_TRUST_VERB = 'catcode:workspace-trust-verb'",
  )
  expect(source).toContain(
    'workspaceTrustVerb(sessionId: SessionId, verb: WorkspaceTrustMessage): void',
  )
  // P4-13 — RemoteSettings verb sender rides its own fixed channel (HC3).
  expect(channels).toContain(
    "export const CH_REMOTE_SETTINGS_VERB = 'catcode:remote-settings-verb'",
  )
  expect(source).toContain(
    'remoteSettingsVerb(sessionId: SessionId, verb: RemoteVerbMessage): void',
  )
  // P4-19 — settings write verb sender rides its own fixed channel (HC3).
  expect(channels).toContain("export const CH_SETTINGS_VERB = 'catcode:settings-verb'")
  expect(source).toContain(
    'settingsVerb(sessionId: SessionId, verb: SettingsVerbMessage): void',
  )
  // P4-24c — composer run-control verb sender rides its own fixed channel (HC3).
  expect(channels).toContain("export const CH_RUN_CONTROL_VERB = 'catcode:run-control-verb'")
  expect(source).toContain(
    'runControlVerb(sessionId: SessionId, verb: RunControlVerbMessage): void',
  )
  // P4-6b — session-action verb sender rides its own fixed channel (HC3).
  expect(channels).toContain(
    "export const CH_SESSION_ACTION_VERB = 'catcode:session-action-verb'",
  )
  expect(source).toContain(
    'sessionActionVerb(sessionId: SessionId, verb: SessionActionVerbMessage): void',
  )
  // Context-breakdown refresh sender rides its own fixed channel (HC3). Carries
  // only a requestId: the analysis reads engine-side state exclusively.
  expect(channels).toContain(
    "export const CH_CONTEXT_BREAKDOWN_VERB = 'catcode:context-breakdown-verb'",
  )
  expect(source).toContain('contextBreakdownVerb(')
  // Load-earlier read sender rides its own fixed channel (HC3). Carries only a
  // requestId: the sidecar owns which transcript is read and how much of it.
  expect(channels).toContain(
    "export const CH_HISTORY_LOAD_EARLIER = 'catcode:history-load-earlier'",
  )
  expect(source).toContain('loadEarlierHistory(')
  // P4-8b — task-control (worker Stop/kill) verb sender rides its own fixed channel (HC3).
  expect(channels).toContain("export const CH_TASK_CONTROL_VERB = 'catcode:task-control-verb'")
  expect(source).toContain(
    'taskControlVerb(sessionId: SessionId, verb: TaskControlVerbMessage): void',
  )
  // SESSIONS-UNIFICATION (2026-07-20) — open-from-history sender rides its own
  // fixed channel (HC3). The renderer carries only an engine session id.
  expect(channels).toContain(
    "export const CH_HOST_OPEN_HISTORY = 'catcode:host:open-history'",
  )
  expect(source).toContain('openHistorySession(')
  // 18 frame-plane senders (including the fixed metadata-only delivery ack; no
  // generic logging IPC) (incl. P4-5 accountVerb + P4-15 workspaceTrustVerb +
  // P4-8b taskControlVerb + P4-13 remoteSettingsVerb + P4-19
  // settingsVerb + P4-24c runControlVerb + P4-6b sessionActionVerb + C5/P4-20
  // answerQuestions + contextBreakdownVerb + D1b recallPrompts + loadEarlierHistory) + 11 payload-bearing control-plane
  // senders plus openWorkspaceFile + the DEV-only
  // debug-state sender (compiled out of the packaged preload.cjs). (pickDirectory/
  // createSession/createSessionInWorkspace/restoreSession/closeSession/listSessions/
  // previewSession/readSessionsCatalog/openHistorySession/P4-35 saveTextToFile/
  // session-independent deleteAccount).
  // subscribe / subscribeHost register a listener and send no payload, so they do
  // NOT (and must not) call the guard.
  // The appearance sender (2026-08-27). Fixed and one-way like the rest,
  // narrowed here to the three-value choice and re-validated at main, which is
  // the boundary (`app/main/appearanceChannel.test.ts`).
  expect(channels).toContain("export const CH_SET_APPEARANCE = 'catcode:set-appearance'")
  expect(source).toContain(
    "setAppearance(scheme: 'system' | 'light' | 'dark'): void",
  )
  // Glass mode is a window-only, fixed sender. It carries a boolean
  // preference and main persists it so renderer-free paint gaps retain an opaque
  // background when glass is off.
  expect(channels).toContain("export const CH_SET_GLASS_MODE = 'catcode:set-glass-mode'")
  expect(source).toContain('setGlassMode(enabled: boolean): void')
  expect(source).toContain('ipcRenderer.send(CH_EXIT_MAC_FULLSCREEN)')
  // PEER-SESSIONS §6 — the user's "don't let peers reopen this session" decision.
  // Fixed channel like the rest; it carries an existing session id and a boolean
  // and reaches no engine, and main re-validates both arguments.
  expect(channels).toContain(
    "export const CH_HOST_SET_PEER_WAKE_BLOCKED = 'catcode:host:set-peer-wake-blocked'",
  )
  expect(source).toContain('setPeerWakeBlocked(')
  expect(channels).toContain("export const CH_NOTIFICATION_VISIBILITY = 'catcode:notification-visibility'")
  expect(source).toContain('reportNotificationVisibility(value: NotificationVisibility): void')
  expect(channels).toContain("export const CH_DIAGNOSTICS_GET = 'catcode:diagnostics-get'")
  expect(source).toMatch(/sendGuard\.assertAllowed\(sessionId\)\s*return \(await ipcRenderer\.invoke\(CH_DIAGNOSTICS_GET, sessionId\)\)/)
  expect(source.match(/sendGuard\.assertAllowed/g)).toHaveLength(106)
  expect(channels).toContain("export const CH_HOST_EXTERNAL_APP_ICON = 'catcode:host:external-app-icon'")
  expect(source).toContain('ipcRenderer.invoke(CH_HOST_EXTERNAL_APP_ICON, request)')
  expect(channels).toContain("export const CH_QUESTION_VERB = 'catcode:question-verb'")
  expect(source).toContain('ipcRenderer.send(CH_QUESTION_VERB, payload)')
  // D1b — the recall sender is fixed and one-way like the rest (HC3).
  expect(channels).toContain("export const CH_PROMPT_RECALL = 'catcode:prompt-recall'")
  expect(source).toContain(
    'recallPrompts(sessionId: SessionId, verb: PromptRecallMessage): void',
  )
  expect(channels).toContain("export const CH_PROMPT_FORCE = 'catcode:prompt-force'")
  expect(source).toContain(
    'forcePrompt(sessionId: SessionId, verb: PromptForceMessage): void',
  )
  expect(channels).toContain("export const CH_DELIVERY_ACK = 'catcode:delivery-ack'")
  expect(source).toContain('deliveryAck(sessionId, sequence, deliveryAttempt, streamEpoch, traceId, stage): void')
  expect(channels).toContain("export const CH_OPEN_LOGS = 'catcode:open-logs'")
  expect(channels).toContain(
    "export const CH_REFRESH_ACCOUNTS_POOL = 'catcode:refresh-accounts-pool'",
  )
  expect(source).toContain('refreshAccountsPool(): void')
  expect(channels).toContain(
    "export const CH_REFRESH_USAGE_DASHBOARD = 'catcode:refresh-usage-dashboard'",
  )
  expect(source).toContain('refreshUsageDashboard(): void')
  expect(channels).toContain("export const CH_SAVE_DIAGNOSTICS = 'catcode:save-diagnostics'")
  expect(source).toContain("const CH_DEBUG_SHELL_STATE = 'catcode:debug:shell-state'")
  expect(source).toContain('reportDebugShellState')
  expect(source).toContain('pickDirectory(activeSessionId?: SessionId | null)')
  expect(channels).toContain(
    "export const CH_HOST_OPEN_WORKSPACE_FILE = 'catcode:host:open-workspace-file'",
  )
  expect(channels).toContain(
    "export const CH_HOST_ACCOUNT_DELETE = 'catcode:host:account-delete'",
  )
  expect(source).toContain('openWorkspaceFile(')
  expect(source).toContain('target?: OpenWorkspaceFileTarget')
})

// The two ends of every channel used to be two hand-copied lists of the same
// literals. A one-character drift in either sent a renderer verb to a channel
// nobody listened on, and nothing anywhere reported it: no error, no log, just a
// dead button. Both ends now import the one list, so that drift is a compile
// error, and this test holds the arrangement in place.
test('preload and main ride one shared channel list, not two hand-copied ones', () => {
  const channels = readChannelNames()
  const preload = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const mainEntry = readFileSync(new URL('../main/main.ts', import.meta.url), 'utf8')
  const notificationIpc = readFileSync(new URL('../main/notificationPreferenceIpc.ts', import.meta.url), 'utf8')
  const notificationVisibilityIpc = readFileSync(new URL('../main/notificationVisibility.ts', import.meta.url), 'utf8')
  const projectIpc = readFileSync(new URL('../main/projectIpc.ts', import.meta.url), 'utf8')
  const fullscreen = readFileSync(new URL('../main/macFullscreen.ts', import.meta.url), 'utf8')
  const main = mainEntry + notificationIpc + notificationVisibilityIpc + projectIpc + fullscreen
  expect(mainEntry).toContain('registerNotificationPreferenceIpc<IpcMainInvokeEvent>({')
  expect(mainEntry).toContain('registerNotificationRetryIpc<IpcMainInvokeEvent>({')
  expect(mainEntry).toContain('registerNotificationRetryBlockedIpc<IpcMainEvent>({')

  const names = [...channels.matchAll(/^export const (CH_[A-Z_0-9]+) = '/gm)].map(
    match => match[1],
  )
  expect(names.length).toBe(115)

  for (const source of [preload, main]) {
    expect(source).toContain("} from '../shared/ipcChannels.js'")
    // Nothing retypes a channel name locally. The DEV-only debug-state sender is
    // the single exception: it stays a literal inside the preload's harness
    // block so the packaged bundle carries no `catcode:debug:` string at all
    // (`preloadBundle.test.ts`), and main reads it from `debugState.ts`.
    const local = [...source.matchAll(/^const (CH_[A-Z_0-9]+) = '/gm)].map(
      match => match[1],
    )
    expect(local).toEqual([])
    for (const name of names) {
      expect(new RegExp(`\\b${name}\\b`).test(source)).toBe(true)
    }
  }
})

test('control-plane senders are fixed per-method channels (HC3), no generic invoke', () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const channels = readChannelNames()

  // Every host/control-plane method rides a fixed channel constant.
  expect(channels).toContain("export const CH_HOST_CREATE = 'catcode:host:create'")
  expect(channels).toContain("export const CH_HOST_MOVE_SESSION = 'catcode:host:move-session'")
  expect(channels).toContain(
    "export const CH_HOST_CREATE_IN_WORKSPACE = 'catcode:host:create-in-workspace'",
  )
  expect(channels).toContain("export const CH_HOST_LIST_BRANCHES = 'catcode:host:list-branches'")
  expect(channels).toContain("export const CH_HOST_SWITCH_BRANCH = 'catcode:host:switch-branch'")
  expect(channels).toContain("export const CH_HOST_RESTORE = 'catcode:host:restore'")
  expect(channels).toContain("export const CH_HOST_CLOSE = 'catcode:host:close'")
  expect(channels).toContain(
    "export const CH_HOST_SET_PEER_WAKE_BLOCKED = 'catcode:host:set-peer-wake-blocked'",
  )
  expect(channels).toContain("export const CH_HOST_LIST = 'catcode:host:list'")
  expect(channels).toContain("export const CH_HOST_PICK_DIR = 'catcode:host:pick-directory'")
  expect(channels).toContain(
    "export const CH_HOST_PICK_ATTACHMENT_FILE = 'catcode:host:pick-attachment-file'",
  )
  expect(channels).toContain("export const CH_HOST_PREVIEW = 'catcode:host:preview'")
  // P4-35 — the file sink rides its own fixed channel (HC3). The renderer carries
  // text plus a name suggestion; main owns the destination (HC1).
  expect(channels).toContain("export const CH_HOST_SAVE_TEXT = 'catcode:host:save-text'")
  expect(channels).toContain(
    "export const CH_HOST_OPEN_WORKSPACE_FILE = 'catcode:host:open-workspace-file'",
  )
  // F2 — read-only cold-launch sessions-catalog baseline rides its own fixed channel.
  expect(channels).toContain(
    "export const CH_HOST_SESSIONS_CATALOG = 'catcode:host:sessions-catalog'",
  )
  expect(channels).toContain(
    "export const CH_HOST_OPEN_HISTORY = 'catcode:host:open-history'",
  )
  expect(channels).toContain(
    "export const CH_HOST_PROJECT_ROUTES = 'catcode:host:project-routes'",
  )
  expect(channels).toContain(
    "export const CH_HOST_RESOLVE_PROJECT_ROUTE = 'catcode:host:resolve-project-route'",
  )
  expect(channels).toContain("export const CH_HOST_EVENT = 'catcode:host:event'")

  // Comments are stripped once, up front, and every scan below reads the result.
  // One comment in preload.ts QUOTES `ipcRenderer.invoke(` as prose, and the
  // default-deny checks at the end of this test name the patterns they forbid;
  // only real code counts for either.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')

  // Every invoke targets one of those FIXED constants — never a renderer-supplied
  // channel name. Extract the first argument of each ipcRenderer.invoke(...) and
  // assert it is a known CH_HOST_* constant (HC3: no renderer-controlled channel).
  //
  // Find the call sites INDEPENDENTLY of the channel regex first, and require
  // every site to be one the extractor could read. A scrape can only reject what
  // it can read, and an unreadable call does not raise the pinned count either,
  // so without this cross-check a sender whose channel argument sat on the next
  // line, or behind a helper call or a cast, was BOTH invisible to the allowlist
  // and free at 16: a silent pass. An unreadable site now fails here, quoted by
  // its own source text, instead of vanishing from the scan.
  const invokeSites = [...code.matchAll(/\.invoke\s*\(/g)]
  const readableInvokes = [
    ...code.matchAll(/ipcRenderer\.invoke\s*\(\s*(\w+)\s*[,)]/g),
  ]
  const readableSites = new Set(
    readableInvokes.map(match => (match.index ?? -1) + 'ipcRenderer'.length),
  )
  const unreadableInvokes = invokeSites
    .filter(site => !readableSites.has(site.index ?? -1))
    .map(site => {
      const at = site.index ?? 0
      return code.slice(Math.max(0, at - 24), at + 48).trim()
    })
  expect(unreadableInvokes).toEqual([])
  const invokeChannels = readableInvokes.map(m => m[1])
  expect(invokeChannels.length).toBe(72)
  const allowed = new Set([
    'CH_DIAGNOSTICS_GET',
    'CH_BROWSER_PANE_SNAPSHOT',
    'CH_BROWSER_PANE_COMMAND',
    'CH_OPEN_EXTERNAL_URL',
    'CH_LOCALHOST_PREVIEW_CAPTURE',
    'CH_LOCALHOST_PREVIEW_PREPARE',
    'CH_LOCALHOST_PREVIEW_NAVIGATE',
    'CH_PREVIEW_BLOCKED_NAVIGATION_OPEN',
    'CH_FILE_PREVIEW_PREPARE',
    'CH_FILE_PREVIEW_DOCUMENT_READ',
    'CH_FILE_PREVIEW_REFRESH',
    'CH_FILE_PREVIEW_COMMIT',
    'CH_FILE_PREVIEW_SCROLL_READ',
    'CH_FILE_PREVIEW_SCROLL_RESTORE',
    'CH_FILE_PREVIEW_APPLICATIONS',
    'CH_FILE_PREVIEW_APPLICATION_CHOOSE',
    'CH_HOST_EXTERNAL_APP_ICON',
    'CH_COMPUTER_WINDOW_CAPTURE',
    'CH_COMPUTER_CAPTURE_SETTINGS',
    'CH_PROJECTS_LIST',
    'CH_PROJECT_DRAFT_BEGIN',
    'CH_PROJECT_FOLDER_PICK',
    'CH_PROJECT_CREATE',
    'CH_PROJECT_DRAFT_CANCEL',
    'CH_PROJECT_SESSION_CREATE',
    'CH_GET_NOTIFICATION_PREFERENCES',
    'CH_SET_NOTIFICATION_PREFERENCES',
    'CH_RETRY_TURN',
    'CH_LID_READ',
    'CH_LID_COMMAND',
    'CH_SCHEDULED_TASKS_READ',
    'CH_SCHEDULED_TASK_OPTIONS_READ',
    'CH_SCHEDULED_TASKS_COMMAND',
    'CH_HOST_CREATE',
    'CH_HOST_CREATE_MANAGED',
    'CH_HOST_MOVE_SESSION',
    'CH_HOST_FOLDER_STATE',
    'CH_HOST_FOLDER_RECREATE',
    'CH_HOST_FOLDER_OPEN',
    'CH_HOST_FOLDER_COPY',
    'CH_HOST_CREATE_IN_WORKSPACE',
    'CH_HOST_LIST_BRANCHES',
    'CH_HOST_SWITCH_BRANCH',
    'CH_HOST_RESTORE',
    'CH_HOST_CLOSE',
    'CH_HOST_SET_PEER_WAKE_BLOCKED',
    'CH_HOST_LIST',
    'CH_HOST_PICK_DIR',
    'CH_HOST_PICK_SCHEDULED_TASK_DIR',
    'CH_HOST_PICK_ATTACHMENT_FILE',
    'CH_HOST_DROP_ATTACHMENT_FILE',
    'CH_HOST_PREVIEW',
    'CH_HOST_SESSIONS_CATALOG',
    'CH_HOST_OPEN_HISTORY',
    'CH_HOST_PROJECT_ROUTES',
    'CH_HOST_ROUTING_STORAGE_HEALTH',
    'CH_HOST_INSPECT_ROUTING_STORAGE',
    'CH_HOST_REVALIDATE_ROUTING_STORAGE',
    'CH_HOST_RESOLVE_PROJECT_ROUTE',
    'CH_HOST_SAVE_TEXT',
    'CH_HOST_OPEN_WORKSPACE_FILE',
    'CH_HOST_WORKSPACE_FILE_AVAILABILITY',
    'CH_HOST_WORKSPACE_FILE_AVAILABILITY_CHECK',
    'CH_HOST_ACCOUNT_DELETE',
    'CH_HOST_ACCOUNT_SIGN_OUT',
    'CH_HOST_MANAGE_ACCOUNT',
    'CH_SAVE_DIAGNOSTICS',
    'CH_RESTART',
    'CH_RECOVER_HANDOFF',
    'CH_READ_SETTINGS_INVENTORY',
    'CH_PICK_SETTINGS_PROJECT',
    'CH_WRITE_DURABLE_SETTING',
  ])
  for (const channel of invokeChannels) {
    expect(allowed.has(channel)).toBe(true)
  }
  expect(source).not.toContain('ipcRenderer.invoke(CH_DEBUG_SHELL_STATE')

  // Default-deny stays intact: no generic escape hatches. This reads the
  // comment-stripped `code` built above, so the prose that DESCRIBES the
  // forbidden pattern ("no generic send(channel, payload)") does not trip the
  // check — only real code counts.
  expect(code).not.toContain('send(channel')
  expect(code).not.toContain('invoke(channel')
  // Filesystem access stays in validated main handlers. Display methods may
  // request bounded file previews but the preload never reads files itself.
  expect(code).not.toMatch(/\b(?:readdir|readFile)(?:Sync)?\s*\(/)
  // P4-35 — and none of them touches the filesystem in the other direction
  // either. The preload runs in the renderer's process, so a write here would be
  // a renderer-reachable file write with no user dialog in front of it; the sink
  // is main's `CH_HOST_SAVE_TEXT` handler and only main's.
  expect(code).not.toContain('writeFile')
  expect(code).not.toContain("'node:fs'")
})

test('the account-pool refresh sender is fixed and carries no renderer payload', () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const start = source.indexOf('refreshAccountsPool(): void {')
  const end = source.indexOf('\n  },', start)
  if (start < 0 || end <= start) {
    throw new Error('preload.ts no longer exposes refreshAccountsPool')
  }
  const sender = source.slice(start, end)

  expect(sender).toContain('sendGuard.assertAllowed({ refreshAccountsPool: true })')
  expect(sender).toContain('ipcRenderer.send(CH_REFRESH_ACCOUNTS_POOL)')
  expect(sender).not.toContain('payload')
  expect(sender).not.toContain('ipcRenderer.invoke')
})

test('the usage refresh sender is fixed and carries no renderer payload', () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const start = source.indexOf('refreshUsageDashboard(): void {')
  const end = source.indexOf('\n  },', start)
  if (start < 0 || end <= start) {
    throw new Error('preload.ts no longer exposes refreshUsageDashboard')
  }
  const sender = source.slice(start, end)

  expect(sender).toContain('sendGuard.assertAllowed({ refreshUsageDashboard: true })')
  expect(sender).toContain('ipcRenderer.send(CH_REFRESH_USAGE_DASHBOARD)')
  expect(sender).not.toContain('payload')
  expect(sender).not.toContain('ipcRenderer.invoke')
})

test('account deletion terminates in a one-shot worker, not a session forward', () => {
  const source = readFileSync(new URL('../main/main.ts', import.meta.url), 'utf8')
  const invalidation = readFileSync(
    new URL('../main/accountInvalidation.ts', import.meta.url),
    'utf8',
  )
  const start = source.indexOf('ipcMain.handle(\n    CH_HOST_ACCOUNT_DELETE')
  const end = source.indexOf(
    'ipcMain.handle(CH_HOST_OPEN_WORKSPACE_FILE',
    start,
  )
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  const handler = source.slice(start, end)

  expect(handler).toContain('parseAccountDeleteMessage(input)')
  expect(handler).toContain("'--account-delete'")
  expect(handler).toContain('runAccountsPoolWorker({')
  expect(handler).toContain('signal: abort.signal')
  expect(handler).toContain('forceKillOnAbort: true')
  expect(handler).toContain('accountsPoolPublicationGate.invalidate()')
  expect(handler).toContain('notifySidecarsOfAccountDeletion(')
  expect(handler).not.toContain('activeSessionId')
  expect(handler).not.toContain('forward(')
  expect(source).toContain('accountProfileMutationAbort?.abort()')
  expect(source).toContain('accountsPoolPublicationGate.canPublish(generation)')
  expect(invalidation).toContain("type: 'account.profileDeleted'")
})

test('the session account relay accepts only account switching', () => {
  const preload = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const main = readFileSync(new URL('../main/main.ts', import.meta.url), 'utf8')
  const protocol = readFileSync(new URL('../shared/protocol.ts', import.meta.url), 'utf8')
  expect(preload).toContain(
    "if (verb.type !== 'account.switch') return",
  )
  expect(preload).not.toContain("'account.profileSignedOut'")
  const relayStart = main.indexOf('const RELAYED_VERB_CHANNELS')
  const relayEnd = main.indexOf(
    '\n\n/**\n * Register the renderer→supervisor IPC handlers',
    relayStart,
  )
  expect(relayStart).toBeGreaterThan(-1)
  expect(relayEnd).toBeGreaterThan(relayStart)
  const relay = main.slice(relayStart, relayEnd)
  expect(relay).not.toContain("'account.delete'")
  expect(relay).not.toContain("'account.logout'")
  expect(relay).not.toContain("'account.profileSignedOut'")
  expect(relay).toContain('SESSION_ACCOUNT_VERB_TYPES')
  expect(protocol).toContain("'account.switch'")
  expect(protocol).toContain("'account.rename'")
  expect(protocol).toContain("'account.touchAll'")
})

test('targeted sign-out uses a sender-checked one-shot worker with one recovery', () => {
  const source = readFileSync(new URL('../main/main.ts', import.meta.url), 'utf8')
  const start = source.indexOf('ipcMain.handle(\n    CH_HOST_ACCOUNT_SIGN_OUT')
  const end = source.indexOf(
    'ipcMain.handle(CH_HOST_OPEN_WORKSPACE_FILE',
    start,
  )
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  const handler = source.slice(start, end)

  expect(handler).toContain('isMainWindowSender(event)')
  expect(handler).toContain('parseAccountLogoutMessage(input)')
  expect(handler).toContain("'--account-sign-out'")
  expect(handler).toContain("'--account-sign-out-recovery'")
  expect(handler).toContain('accountProfileMutationInFlight')
  expect(handler).toContain('accountsPoolPublicationGate.invalidate()')
  expect(handler).toContain('forceKillOnAbort: true')
  expect(handler).toContain('queueMicrotask(refreshAccountsPoolNow)')
  expect(handler).toContain("outcome: 'retryable_unknown'")
  expect(handler).not.toContain('forward(')
  expect(handler).toContain('firstWorkerAborted')
})

test('P4-35: the file sink carries no destination the renderer could author (HC1)', () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const start = source.indexOf('saveTextToFile(input: SaveTextInput)')
  if (start < 0) throw new Error('preload.ts no longer exposes saveTextToFile')
  const end = source.indexOf('subscribeHost(', start)
  if (end <= start) throw new Error('preload.ts save-text region no longer ends at subscribeHost')
  // Comments stripped first, for the same reason the default-deny check above
  // strips them: the prose DESCRIBING the absent field is not the field.
  const save = source.slice(start, end).replace(/\/\/.*$/gm, '')

  // The renderer supplies text + a name SUGGESTION. Any of these words appearing
  // here would mean a destination became expressible on this channel.
  expect(save).not.toContain('filePath')
  expect(save).not.toContain('directory')
  expect(save).not.toContain('defaultPath')
  expect(save).not.toMatch(/\bpath\b/)
  // The guard still runs (rate cap, T7), and the body carries its own bound
  // rather than silently riding the inbound frame cap.
  expect(save).toContain('sendGuard.assertAllowed')
  expect(save).toContain('MAX_SAVE_TEXT_BYTES')
})

test('failure-path senders keep the rate guard but never let its rejection escape', () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const queueSource = readFileSync(new URL('./deliveryAckQueue.ts', import.meta.url), 'utf8')

  // 2026-08-09 black window: all of these run when something has ALREADY gone
  // wrong — the ack flush on a React effect stack, the fault reporter from
  // `componentDidCatch` — and a throw from either unmounted the renderer. The
  // guard must still run, so an over-budget payload is DROPPED rather than sent
  // and T7's cap is unchanged; only the exception is contained.
  // All THREE telemetry senders, including the health probe: the commit that
  // wrapped it claimed parity with the other two, and only a pin makes that true.
  for (const [open, close] of [
    ['reportRendererFault(kind, message): void {', '\n  },'],
    ['ipcRenderer.on(CH_DELIVERY_HEALTH_PROBE, () => {', '\n})'],
  ] as const) {
    const start = source.indexOf(open)
    expect(start).toBeGreaterThan(-1)
    const body = source.slice(start, source.indexOf(close, start))
    expect(body).toContain('sendGuard.assertAllowed')
    expect(body.indexOf('try {')).toBeGreaterThan(-1)
    expect(body.indexOf('try {')).toBeLessThan(body.indexOf('sendGuard.assertAllowed'))
    expect(body).toContain('} catch')
    expect(body.indexOf('ipcRenderer.send')).toBeGreaterThan(body.indexOf('sendGuard.assertAllowed'))
    expect(body.indexOf('ipcRenderer.send')).toBeLessThan(body.indexOf('} catch'))
  }

  // The extracted delivery ack queue flush method keeps the guard inside try/catch
  const flushStart = queueSource.indexOf('private flush(): void {')
  expect(flushStart).toBeGreaterThan(-1)
  const flushBody = queueSource.slice(flushStart, queueSource.indexOf('\n  }', flushStart))
  expect(flushBody).toContain('this.deps.assertAllowed')
  expect(flushBody.indexOf('try {')).toBeGreaterThan(-1)
  expect(flushBody.indexOf('try {')).toBeLessThan(flushBody.indexOf('this.deps.assertAllowed'))
  expect(flushBody).toContain('} catch')
  expect(flushBody.indexOf('this.deps.send')).toBeGreaterThan(flushBody.indexOf('this.deps.assertAllowed'))
  expect(flushBody.indexOf('this.deps.send')).toBeLessThan(flushBody.indexOf('} catch'))
})

test('only the acknowledgement flush is diagnostics class', () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const queueSource = readFileSync(new URL('./deliveryAckQueue.ts', import.meta.url), 'utf8')

  // The entire rate-budget reservation (IPC-RATE-BUDGET §4) is this one
  // argument in the acknowledgement queue.
  const flushStart = queueSource.indexOf('private flush(): void {')
  expect(flushStart).toBeGreaterThan(-1)
  const flush = queueSource.slice(flushStart)
  expect(flush).toContain("this.deps.assertAllowed(payload, 'diagnostics')")

  const queueDiagnosticsCallSites = [...queueSource.matchAll(/assertAllowed\([^)]*'diagnostics'/g)]
  expect(queueDiagnosticsCallSites.length).toBe(1)

  // The fault reporter and the health probe are telemetry too, but stay CONTROL
  // class deliberately: the reporter matters most exactly when the window is
  // saturating, and a starved health response manufactures a fake outage.
  for (const open of [
    'reportRendererFault(kind, message): void {',
    'ipcRenderer.on(CH_DELIVERY_HEALTH_PROBE, () => {',
  ]) {
    const start = source.indexOf(open)
    const body = source.slice(start, source.indexOf('\n}', start))
    expect(body).not.toContain("'diagnostics'")
  }
})

test('acknowledgement flushing batches across tasks rather than per delivered frame', () => {
  const queueSource = readFileSync(new URL('./deliveryAckQueue.ts', import.meta.url), 'utf8')

  // A microtask drains at the end of the current task and each frame arrives in
  // its own task, so `queueMicrotask` coalesced nothing in steady state: one
  // frame cost one guarded send against the budget real user actions draw on.
  expect(queueSource).not.toContain('queueMicrotask')
  expect(queueSource).toContain('this.deps.setTimeout')
})

// The hardening smoke asserts the exposed bridge equals a hand-kept allowlist,
// but it runs INSIDE Electron, so the environments most likely to add a bridge
// method cannot run it. That gap let `openWorkspaceFile` sit unlisted from
// 2026-08-13 through seven app/ commits, and `recordRenderCommit` repeat it the
// same day. This compares the two lists as SOURCE TEXT so the drift is caught by
// plain `bun test app/`, wherever it runs.
test('dropped file bridge derives paths in preload and sends nothing for synthetic files', async () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const start = source.indexOf('  dropAttachmentFile(')
  const end = source.indexOf('  getWorkspaceFileAvailability(', start)
  const method = source.slice(start, end)
    .replace('appSessionId: SessionId, file: File', 'appSessionId, file')
    .replace(/ as Promise<import\([^\n]+/, '')
  const calls: unknown[][] = []
  const file = {}
  let nativePath = ''
  const bridge = new Function('webUtils', 'sendGuard', 'ipcRenderer', 'CH_HOST_DROP_ATTACHMENT_FILE', `return {${method}}`)(
    { getPathForFile: (value: unknown) => { expect(value).toBe(file); return nativePath } },
    { assertAllowed: (value: unknown) => calls.push(['guard', value]) },
    { invoke: (...args: unknown[]) => { calls.push(args); return Promise.resolve(null) } },
    'drop-channel',
  )
  await bridge.dropAttachmentFile('session', file)
  expect(calls).toEqual([])
  nativePath = '/native/file.txt'
  await bridge.dropAttachmentFile('session', file)
  expect(calls).toEqual([
    ['guard', { appSessionId: 'session', path: nativePath }],
    ['drop-channel', 'session', nativePath],
  ])
  const main = readFileSync(new URL('../main/main.ts', import.meta.url), 'utf8')
  const handler = main.slice(main.indexOf('ipcMain.handle(CH_HOST_DROP_ATTACHMENT_FILE,'))
  expect(handler.slice(0, handler.indexOf('\n  })'))).toContain('if (!isMainWindowSender(event)) return null')
})

test('the hardening allowlist matches the bridge preload actually exposes', () => {
  const source = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8')
  const start = source.indexOf('const bridge: CatCodeBridge & NotificationVisibilityBridge = {')
  const end = source.indexOf("contextBridge.exposeInMainWorld('catcode', bridge)")
  if (start < 0 || end < 0) {
    throw new Error('preload.ts no longer declares the bridge the way this test locates it')
  }
  const exposed = [
    ...source.slice(start, end).matchAll(/^ {2}([A-Za-z][A-Za-z0-9]*)(?:\(|: \{)/gm),
  ]
    .map(match => match[1])
    .sort()

  const smoke = readFileSync(
    new URL('../scripts/hardening-smoke.ts', import.meta.url),
    'utf8',
  )
  const listStart = smoke.indexOf('const expectedBridgeKeys = [')
  if (listStart < 0) {
    throw new Error('hardening-smoke.ts no longer declares expectedBridgeKeys')
  }
  const listEnd = smoke.indexOf('].sort()', listStart)
  const allowlisted = [
    ...smoke.slice(listStart, listEnd).matchAll(/'([A-Za-z][A-Za-z0-9]*)'/g),
  ]
    .map(match => match[1])
    .sort()

  // Report both directions: an unlisted method is a widened surface, and a
  // listed-but-absent one means the allowlist is describing a bridge that is
  // gone. Either way the security gate is no longer checking what it claims to.
  expect(exposed.filter(name => !allowlisted.includes(name))).toEqual([])
  expect(allowlisted.filter(name => !exposed.includes(name))).toEqual([])
})

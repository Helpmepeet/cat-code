/**
 * The fixed internal Electron IPC channel names, declared once for both ends.
 *
 * These are the whole renderer-to-main vocabulary (SECURITY-MINIMUM HC3). Every
 * name is a compile-time literal the renderer can neither see nor supply: the
 * preload exposes fixed per-method senders over them, and main listens on the
 * same names. That correspondence is the reason this file exists — the two
 * lists were previously hand-copied, so a one-character drift in either file
 * sent a renderer verb to a channel nobody listened on, with no error anywhere.
 * Importing the same identifier at both ends makes that a compile error.
 *
 * Adding a name here exposes nothing on its own: the preload's bridge is a
 * closed allowlist of methods, and main only handles a channel it registers.
 *
 * The dev-only debug-state channel is deliberately NOT here. It lives in
 * `debugState.ts` for main and as a literal inside the preload's
 * `__CATCODE_DEV_HARNESS__` block, so the packaged preload bundle carries no
 * `catcode:debug:` string at all (`preloadBundle.test.ts`).
 */

// --- Frame plane: renderer intents relayed to the session's sidecar, plus the
// window-local telemetry and appearance senders that terminate in main. ---
export const CH_SUBMIT = 'catcode:submit'
export const CH_ABORT = 'catcode:abort'
export const CH_PERMISSION = 'catcode:permission'
export const CH_APPROVE_PLAN = 'catcode:approve-plan'
export const CH_ANSWER_QUESTIONS = 'catcode:answer-questions'
export const CH_QUESTION_VERB = 'catcode:question-verb'
export const CH_SET_MODE = 'catcode:set-mode'
export const CH_ACCOUNT_VERB = 'catcode:account-verb'
export const CH_HOST_MANAGE_ACCOUNT = 'catcode:host:manage-account'
export const CH_WORKSPACE_TRUST_VERB = 'catcode:workspace-trust-verb'
export const CH_TASK_CONTROL_VERB = 'catcode:task-control-verb'
export const CH_RUN_CONTROL_VERB = 'catcode:run-control-verb'
export const CH_PROMPT_FORCE = 'catcode:prompt-force'
export const CH_PROMPT_RECALL = 'catcode:prompt-recall'
export const CH_CONTEXT_BREAKDOWN_VERB = 'catcode:context-breakdown-verb'
export const CH_HISTORY_LOAD_EARLIER = 'catcode:history-load-earlier'
export const CH_SESSION_ACTION_VERB = 'catcode:session-action-verb'
export const CH_REMOTE_SETTINGS_VERB = 'catcode:remote-settings-verb'
export const CH_SETTINGS_VERB = 'catcode:settings-verb'
export const CH_PING = 'catcode:ping'
export const CH_RESTART = 'catcode:restart'
export const CH_RECOVER_HANDOFF = 'catcode:recover-handoff'
export const CH_SERVER_FRAME = 'catcode:server-frame'
export const CH_RENDERER_READY = 'catcode:renderer-ready'
export const CH_DELIVERY_ACK = 'catcode:delivery-ack'
export const CH_RENDERER_FAULT = 'catcode:renderer-fault'
export const CH_SET_APPEARANCE = 'catcode:set-appearance'
export const CH_SET_GLASS_MODE = 'catcode:set-glass-mode'
export const CH_MAC_FULLSCREEN_LAYOUT = 'catcode:mac-fullscreen-layout'
export const CH_EXIT_MAC_FULLSCREEN = 'catcode:exit-mac-fullscreen'
export const CH_GET_NOTIFICATION_PREFERENCES = 'catcode:get-notification-preferences'
export const CH_SET_NOTIFICATION_PREFERENCES = 'catcode:set-notification-preferences'
export const CH_RETRY_TURN = 'catcode:retry-turn'
export const CH_NOTIFICATION_RETRY_BLOCKED = 'catcode:notification-retry-blocked'
export const CH_NOTIFICATION_VISIBILITY = 'catcode:notification-visibility'
export const CH_BROWSER_PANE_SNAPSHOT = 'catcode:browser-pane:snapshot'
export const CH_BROWSER_PANE_COMMAND = 'catcode:browser-pane:command'
export const CH_BROWSER_PANE_LAYOUT = 'catcode:browser-pane:layout'
export const CH_BROWSER_PANE_EVENT = 'catcode:browser-pane:event'
export const CH_OPEN_LOGS = 'catcode:open-logs'
export const CH_SAVE_DIAGNOSTICS = 'catcode:save-diagnostics'
export const CH_DELIVERY_HEALTH_PROBE = 'catcode:delivery-health-probe'
export const CH_DELIVERY_HEALTH_RESPONSE = 'catcode:delivery-health-response'
export const CH_REFRESH_ACCOUNTS_POOL = 'catcode:refresh-accounts-pool'
export const CH_REFRESH_USAGE_DASHBOARD = 'catcode:refresh-usage-dashboard'
export const CH_READ_SETTINGS_INVENTORY = 'catcode:read-settings-inventory'
export const CH_WRITE_DURABLE_SETTING = 'catcode:write-durable-setting'
export const CH_PICK_SETTINGS_PROJECT = 'catcode:pick-settings-project'

// --- Control plane (HC3 — fixed, per-method structured senders). `invoke`
// channels return a typed HostResult; `pick-directory` returns a one-time
// cwdToken or null (the native picker, HC1); the host-event channel is a
// one-way stream. ---
export const CH_HOST_CREATE = 'catcode:host:create'
export const CH_HOST_CREATE_MANAGED = 'catcode:host:create-managed'
export const CH_HOST_MOVE_SESSION = 'catcode:host:move-session'
export const CH_HOST_PROJECT_ROUTES = 'catcode:host:project-routes'
export const CH_HOST_ROUTING_STORAGE_HEALTH = 'catcode:host:routing-storage-health'
export const CH_HOST_INSPECT_ROUTING_STORAGE = 'catcode:host:inspect-routing-storage'
export const CH_HOST_REVALIDATE_ROUTING_STORAGE = 'catcode:host:revalidate-routing-storage'
export const CH_HOST_RESOLVE_PROJECT_ROUTE = 'catcode:host:resolve-project-route'
export const CH_HOST_FOLDER_STATE = 'catcode:host:folder-state'
export const CH_HOST_FOLDER_RECREATE = 'catcode:host:folder-recreate'
export const CH_HOST_FOLDER_OPEN = 'catcode:host:folder-open'
export const CH_HOST_FOLDER_COPY = 'catcode:host:folder-copy'
export const CH_HOST_CREATE_IN_WORKSPACE = 'catcode:host:create-in-workspace'
export const CH_HOST_LIST_BRANCHES = 'catcode:host:list-branches'
export const CH_HOST_SWITCH_BRANCH = 'catcode:host:switch-branch'
export const CH_HOST_RESTORE = 'catcode:host:restore'
export const CH_HOST_CLOSE = 'catcode:host:close'
// PEER-SESSIONS §6 — the user's "don't let peers reopen this session" decision.
// Renderer-facing only: no frame carries it and no peer can clear it.
export const CH_HOST_SET_PEER_WAKE_BLOCKED = 'catcode:host:set-peer-wake-blocked'
export const CH_HOST_LIST = 'catcode:host:list'
export const CH_HOST_PICK_DIR = 'catcode:host:pick-directory'
export const CH_HOST_PICK_SCHEDULED_TASK_DIR = 'catcode:host:pick-scheduled-task-directory'
export const CH_PROJECTS_LIST = 'catcode:projects:list'
export const CH_PROJECT_DRAFT_BEGIN = 'catcode:projects:draft-begin'
export const CH_PROJECT_FOLDER_PICK = 'catcode:projects:folder-pick'
export const CH_PROJECT_CREATE = 'catcode:projects:create'
export const CH_PROJECT_DRAFT_CANCEL = 'catcode:projects:draft-cancel'
export const CH_PROJECT_SESSION_CREATE = 'catcode:projects:session-create'
export const CH_HOST_PICK_ATTACHMENT_FILE = 'catcode:host:pick-attachment-file'
export const CH_HOST_DROP_ATTACHMENT_FILE = 'catcode:host:drop-attachment-file'
export const CH_HOST_PREVIEW = 'catcode:host:preview'
export const CH_HOST_SESSIONS_CATALOG = 'catcode:host:sessions-catalog'
export const CH_HOST_OPEN_HISTORY = 'catcode:host:open-history'
// P4-35 — the file sink. Mirrors `pick-directory`: the renderer REQUESTS a
// native dialog it cannot answer, and main owns the destination (HC1).
export const CH_HOST_SAVE_TEXT = 'catcode:host:save-text'
export const CH_HOST_OPEN_WORKSPACE_FILE = 'catcode:host:open-workspace-file'
export const CH_HOST_WORKSPACE_FILE_AVAILABILITY = 'catcode:host:workspace-file-availability'
export const CH_HOST_WORKSPACE_FILE_AVAILABILITY_CHECK = 'catcode:host:workspace-file-availability-check'
export const CH_HOST_EXTERNAL_APP_ICON = 'catcode:host:external-app-icon'
export const CH_COMPUTER_WINDOW_CAPTURE = 'catcode:computer:window-capture'
export const CH_COMPUTER_CAPTURE_SETTINGS = 'catcode:computer:capture-settings'
export const CH_HOST_ACCOUNT_DELETE = 'catcode:host:account-delete'
export const CH_HOST_ACCOUNT_SIGN_OUT = 'catcode:host:account-sign-out'
export const CH_HOST_EVENT = 'catcode:host:event'

export const CH_SCHEDULED_TASKS_READ = 'catcode:scheduled-tasks:read'
export const CH_SCHEDULED_TASK_OPTIONS_READ = 'catcode:scheduled-tasks:options'
export const CH_SCHEDULED_TASKS_COMMAND = 'catcode:scheduled-tasks:command'

// Closed app-wide power control; never forwards an engine command.
export const CH_LID_READ = 'catcode:lid:read'
export const CH_LID_COMMAND = 'catcode:lid:command'
export const CH_LID_CHANGED = 'catcode:lid:changed'

export const CH_INLINE_COMMAND_START = 'catcode:inline-command-start'
export const CH_INLINE_COMMAND_STOP = 'catcode:inline-command-stop'
export const CH_INLINE_COMMAND_GET = 'catcode:inline-command-get'
export const CH_DIAGNOSTICS_GET = 'catcode:diagnostics-get'

// Display-only file preview. Fixed operations never enter the engine socket.
export const CH_FILE_PREVIEW_PREPARE = 'catcode:file-preview:prepare'
export const CH_FILE_PREVIEW_DOCUMENT_READ = 'catcode:file-preview:document-read'
export const CH_FILE_PREVIEW_REFRESH = 'catcode:file-preview:refresh'
export const CH_FILE_PREVIEW_COMMIT = 'catcode:file-preview:commit'
export const CH_FILE_PREVIEW_RELEASE = 'catcode:file-preview:release'
export const CH_FILE_PREVIEW_EVENT = 'catcode:file-preview:event'
export const CH_FILE_PREVIEW_SCROLL_READ = 'catcode:file-preview:scroll-read'
export const CH_FILE_PREVIEW_SCROLL_RESTORE = 'catcode:file-preview:scroll-restore'
export const CH_FILE_PREVIEW_APPLICATIONS = 'catcode:file-preview:applications'
export const CH_FILE_PREVIEW_APPLICATION_CHOOSE = 'catcode:file-preview:application-choose'
export const CH_LOCALHOST_PREVIEW_PREPARE = 'catcode:localhost-preview:prepare'
export const CH_LOCALHOST_PREVIEW_NAVIGATE = 'catcode:localhost-preview:navigate'
export const CH_PREVIEW_BLOCKED_NAVIGATION_OPEN = 'catcode:preview:blocked-navigation-open'
export const CH_LOCALHOST_PREVIEW_CAPTURE = 'catcode:localhost-preview:capture'
export const CH_OPEN_EXTERNAL_URL = 'catcode:open-external-url'

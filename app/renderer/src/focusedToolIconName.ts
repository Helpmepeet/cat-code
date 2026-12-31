import { getEmailToolIdentity } from './emailToolPresentation.js'

export type FocusedToolIconName = 'web' | 'webPage' | 'peers' | 'peerRead' | 'peerStart' | 'notice' | 'mail' | 'calendar' | 'skill' | 'tools' | 'question' | 'todo' | 'image' | 'computer' | 'wait' | 'stop' | 'goal' | 'project' | 'report' | 'notebook' | 'symbols' | 'plan' | 'browser'

const BY_NAME: Readonly<Record<string, FocusedToolIconName>> = {
  WebSearch: 'web', web_search: 'web', WebFetch: 'webPage',
  ListPeers: 'peers', ReadPeer: 'peerRead', CreatePeer: 'peerStart', Announce: 'notice', SendToPeer: 'peerRead',
  Skill: 'skill', ToolSearch: 'tools', AskUserQuestion: 'question', TodoWrite: 'todo', GenerateImage: 'image',
  TaskOutput: 'wait', TaskStop: 'stop', KillShell: 'stop', CreateGoal: 'goal', UpdateGoal: 'goal', GetGoal: 'goal',
  JumpToProject: 'project', ListProjects: 'project', ReportHarnessFeedback: 'report', NotebookEdit: 'notebook', LSP: 'symbols',
  EnterPlanMode: 'plan', ExitPlanMode: 'plan',
}

/** The step icon for a tool outside the seven command kinds, or null for one without its own. */
export function focusedToolIconName(toolName: string, toolFamily: string): FocusedToolIconName | null {
  if (Object.hasOwn(BY_NAME, toolName)) return BY_NAME[toolName]!
  if (getEmailToolIdentity(toolName)) return 'mail'
  if (/^mcp__calendar__/.test(toolName)) return 'calendar'
  return toolFamily === 'computer' ? 'computer' : toolFamily === 'web' ? 'web' : null
}

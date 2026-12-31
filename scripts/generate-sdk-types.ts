import { readFileSync, writeFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const schemasPath = join(repoRoot, 'src/entrypoints/sdk/coreSchemas.ts')
const generatedPath = join(repoRoot, 'src/entrypoints/sdk/coreTypes.generated.ts')
const effortSnapshotPaths = [
  generatedPath,
  join(repoRoot, 'app/shared/sdk-types.snapshot.d.ts'),
]

const schemas = readFileSync(schemasPath, 'utf-8')
const controlSchemas = readFileSync(join(repoRoot, 'src/entrypoints/sdk/controlSchemas.ts'), 'utf-8')

// The repository's SDK generator preserves the historical hand-maintained
// declarations. Synchronize this additive result from its owning schema.
if (!/export const SDKResultHandoffSchema/.test(schemas)) throw new Error('Missing handoff result schema')
const handoffType = `export type SDKResultHandoff = SDKBaseMessage & {
  type: 'result'
  subtype: 'handoff'
  operation_id: string
  transcript_boundary: { tip_uuid: string; tool_use_id: string }
  duration_ms: number
  duration_api_ms: number
  is_error: false
  num_turns: number
  stop_reason: string | null
  total_cost_usd: number
  usage: unknown
  modelUsage: Record<string, ModelUsage>
  permission_denials: Array<{ tool_name: string; tool_use_id: string; tool_input: Record<string, unknown> }>
  fast_mode_state?: unknown
  uuid: string
  session_id: string
}

`
for (const path of effortSnapshotPaths) {
  let contents = readFileSync(path, 'utf-8')
  if (!contents.includes("subtype: 'question_reply'")) {
    contents = contents.replace('export type SDKControlRequestInner =',
      "export type SDKControlRequestInner =\n  | { subtype: 'question_reply'; replies: { toolUseId: string; questionIndex: number; answer: { optionIndices: number[]; other?: string; notes?: { optionIndex: number; text: string }[] }; images?: { type: 'image'; source: { type: 'base64'; media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'; data: string } }[] }[] }\n  | { subtype: 'question_dismiss'; toolUseId: string; questionIndex: number }")
  }
  if (!contents.includes("kind: 'question-reply'")) {
    if (!schemas.includes("kind: z.literal('question-reply')")) throw new Error('Missing question reply origin source')
    contents = contents.replace("export type SDKMessageOrigin =\n  | { kind: 'human' }",
      "export type SDKMessageOrigin =\n  | { kind: 'human' }\n  | { kind: 'question-reply'; batchId: string; questions: { toolUseId: string; questionIndex: number }[] }")
  }
  if (!schemas.includes('displayQuestions:')) throw new Error('Missing question reply display provenance')
  contents = contents.replace(/^  \| \{ kind: 'question-reply';[^\n]*\}/m,
    "  | { kind: 'question-reply'; batchId: string; questions: { toolUseId: string; questionIndex: number }[]; displayQuestions?: { toolUseId: string; questionIndex: number }[] }")
  if (!contents.includes("subtype?: 'success' | 'interrupted' | 'handoff'")) {
    contents = contents.replace("subtype?: 'success' | 'interrupted'", "subtype?: 'success' | 'interrupted' | 'handoff'")
  }
  if (contents.includes('export type SDKResultHandoff =')) {
    contents = contents.replace(/export type SDKResultHandoff =[\s\S]*?\n\n(?=export type SDKStatusMessage =)/, handoffType)
  } else {
    contents = contents.replace('export type SDKStatusMessage =', `${handoffType}export type SDKStatusMessage =`)
    contents = contents.replace('  | SDKResultSuccess\n', '  | SDKResultSuccess\n  | SDKResultHandoff\n')
  }
  writeFileSync(path, contents, 'utf-8')
}

const generated = readFileSync(generatedPath, 'utf-8')
const diagnosticSchemaMatch = schemas.match(
  /export const SDKAccountDiagnosticCodeSchema = lazySchema\(\(\) =>\s+z\.enum\(\[([\s\S]*?)\]\),\s*\)/,
)
if (!diagnosticSchemaMatch?.[1]) {
  throw new Error('Could not find SDKAccountDiagnosticCodeSchema enum values')
}

const diagnosticCodes = Array.from(
  diagnosticSchemaMatch[1].matchAll(/'([^']+)'/g),
  match => match[1],
)
if (diagnosticCodes.length === 0) {
  throw new Error('SDKAccountDiagnosticCodeSchema did not contain any values')
}

const diagnosticUnion = [
  'export type SDKAccountDiagnosticCode =',
  ...diagnosticCodes.map(code => `  | '${code}'`),
  '',
].join('\n')

const assistantErrorCodeSchemaMatch = schemas.match(
  /export const SDKAssistantErrorCodeSchema = lazySchema\(\(\) =>\s+z\.enum\(\[([\s\S]*?)\]\),\s*\)/,
)
if (!assistantErrorCodeSchemaMatch?.[1]) {
  throw new Error('Could not find SDKAssistantErrorCodeSchema enum values')
}

const assistantErrorCodes = Array.from(
  assistantErrorCodeSchemaMatch[1].matchAll(/'([^']+)'/g),
  match => match[1],
)
if (assistantErrorCodes.length === 0) {
  throw new Error('SDKAssistantErrorCodeSchema did not contain any values')
}

const assistantErrorCodeUnion = [
  'export type SDKAssistantErrorCode =',
  ...assistantErrorCodes.map(code => `  | '${code}'`),
  '',
  '',
].join('\n')

const effortLevelsMatch = schemas.match(
  /supportedEffortLevels:\s*z\s*\.array\(z\.enum\(\[([^\]]+)\]\)\)/,
)
if (!effortLevelsMatch?.[1]) {
  throw new Error('Could not find ModelInfoSchema supportedEffortLevels enum values')
}
const effortLevels = Array.from(
  effortLevelsMatch[1].matchAll(/'([^']+)'/g),
  match => match[1],
)

const nextGenerated = generated
  .replace(
    /export type SDKAccountDiagnosticCode =\n(?:  \| '[^']+'\n)+/,
    diagnosticUnion,
  )

if (nextGenerated === generated) {
  console.log('SDK types already up to date.')
} else {
  writeFileSync(generatedPath, nextGenerated, 'utf-8')
  console.log('Updated src/entrypoints/sdk/coreTypes.generated.ts.')
}

const supportedEffortLevels =
  `supportedEffortLevels?: Array<${effortLevels.map(level => `'${level}'`).join(' | ')}>`
for (const path of effortSnapshotPaths) {
  const contents = readFileSync(path, 'utf-8')
  const nextContents = contents.replace(
    /supportedEffortLevels\?: Array<[^>]+>/,
    supportedEffortLevels,
  )
  if (nextContents !== contents) {
    writeFileSync(path, nextContents, 'utf-8')
    console.log(`Updated ${path.slice(repoRoot.length + 1)}.`)
  }
}

/**
 * `agent_name` is schema-owned transcript identity on nested subagent frames.
 * Keep the generated public type and the desktop snapshot in lock
 * step with the schema source, just as supportedEffortLevels above does.
 */
const hasAgentNameSchema = /agent_name:\s*z\.string\(\)\.optional\(\)/.test(schemas)
const agentNameTypes = [
  'SDKAssistantMessage',
  'SDKUserMessage',
]

function syncAgentNameField(contents: string): string {
  const field = '  agent_name?: string\n'
  // Remove the field from every declaration it has ever targeted before adding
  // the current schema-backed set. This keeps a removed wire field from
  // lingering in generated artifacts.
  const withoutStaleFields = [
    'SDKPartialAssistantMessage',
    'SDKAssistantMessage',
    'SDKToolProgressMessage',
    'SDKUserMessage',
  ].reduce(
    (next, typeName) =>
      replaceTypeDeclaration(next, typeName, declaration => declaration.replace(field, '')),
    contents,
  )
  if (!hasAgentNameSchema) return withoutStaleFields
  return agentNameTypes.reduce(
    (next, typeName) =>
      replaceTypeDeclaration(next, typeName, declaration => {
        if (declaration.includes(field)) return declaration
        return declaration.replace(
          '  parent_tool_use_id?: string | null\n',
          `  parent_tool_use_id?: string | null\n${field}`,
        )
      }),
    withoutStaleFields,
  )
}

function syncAgentCwdField(contents: string): string {
  const field = '  agent_cwd?: string\n'
  const enabled = /agent_cwd:\s*z\.string\(\)\.max\(4096\)/.test(schemas)
  return agentNameTypes.reduce((next, typeName) =>
    replaceTypeDeclaration(next, typeName, declaration => {
      const clean = declaration.replace(field, '')
      return enabled
        ? clean.replace('  agent_name?: string\n', `  agent_name?: string\n${field}`)
        : clean
    }), contents)
}

function syncCodeModeFields(contents: string): string {
  const enabled = schemas.includes('code_mode: SDKCodeModeMetadataSchema().optional()')
  const virtualEnabled = /isVirtual:\s*z\.literal\(true\)\.optional\(\)/.test(schemas)
  const codeModeField = '  code_mode?: { cellId: string; generation: string; line?: number }\n'
  const virtualField = '  isVirtual?: true\n'
  return agentNameTypes.reduce((next, typeName) =>
    replaceTypeDeclaration(next, typeName, declaration => {
      const clean = declaration.replace(codeModeField, '').replace(virtualField, '')
      return clean.replace('  parent_tool_use_id?: string | null\n',
        `  parent_tool_use_id?: string | null\n${enabled ? codeModeField : ''}${virtualEnabled ? virtualField : ''}`)
    }), contents)
}

function syncPermissionApprovalFields(contents: string): string {
  const scope = controlSchemas.match(/approval_scope:\s*z\.enum\(\[([^\]]+)\]\)\.optional\(\)/)?.[1]
  const presentation = controlSchemas.match(/approval_presentation:\s*z\.literal\(([^)]+)\)\.optional\(\)/)?.[1]
  const source = controlSchemas.includes('script_source: SDKCodeModeMetadataSchema().optional()')
  return replaceTypeDeclaration(contents, 'SDKControlPermissionRequest', declaration => {
    const clean = declaration.replace(/^  (approval_scope|approval_presentation|script_source)\?:.*\n/gm, '')
    const fields = [
      scope && `  approval_scope?: ${scope.split(', ').join(' | ')}\n`,
      presentation && `  approval_presentation?: ${presentation}\n`,
      source && '  script_source?: { cellId: string; generation: string; line?: number }\n',
    ].filter(Boolean).join('')
    return clean.replace('  human_only?: true\n', `  human_only?: true\n${fields}`)
  })
}

function replaceTypeDeclaration(
  contents: string,
  typeName: string,
  update: (declaration: string) => string,
): string {
  const start = contents.indexOf(`export type ${typeName} =`)
  if (start < 0) return contents
  const end = contents.indexOf('\n}\n\n', start)
  if (end < 0) return contents
  const declarationEnd = end + 3
  const declaration = contents.slice(start, declarationEnd)
  return `${contents.slice(0, start)}${update(declaration)}${contents.slice(declarationEnd)}`
}

function syncAssistantErrorCode(contents: string): string {
  const withoutStaleDeclaration = contents.replace(
    /export type SDKAssistantErrorCode =\n(?:  \| '[^']+'\n)+(?:\n)?/g,
    '',
  )
  const assistantMessageStart = withoutStaleDeclaration.indexOf(
    'export type SDKAssistantMessage =',
  )
  if (assistantMessageStart < 0) return withoutStaleDeclaration

  const withCodeDeclaration = `${withoutStaleDeclaration.slice(0, assistantMessageStart)}${assistantErrorCodeUnion}${withoutStaleDeclaration.slice(assistantMessageStart)}`
  const withAssistantFrameCode = replaceTypeDeclaration(
    withCodeDeclaration,
    'SDKAssistantMessage',
    declaration =>
      declaration.replace(
        '  error?: SDKAssistantMessageError\n',
        '  error?: SDKAssistantErrorCode\n',
      ),
  )
  return replaceTypeDeclaration(
    withAssistantFrameCode,
    'SDKSystemMessage',
    declaration =>
      declaration.replace(
        '  error?: SDKAssistantMessageError\n',
        '  error?: SDKAssistantErrorCode | SDKAssistantMessageError\n',
      ),
  )
}

function syncInterruptionOrigin(contents: string): string {
  const field = "  | { kind: 'interruption' }\n"
  const hasInterruptionSchema =
    /z\.object\(\{ kind: z\.literal\('interruption'\) \}\)/.test(schemas)
  const start = contents.indexOf('export type SDKMessageOrigin =')
  if (start < 0) return contents
  const end = contents.indexOf('\n\nexport type SDKUserMessage =', start)
  if (end < 0) return contents
  const declaration = contents.slice(start, end)
  const withoutField = declaration.replace(field, '')
  const nextDeclaration = hasInterruptionSchema
    ? withoutField.replace("  | { kind: 'human' }\n", `  | { kind: 'human' }\n${field}`)
    : withoutField
  return `${contents.slice(0, start)}${nextDeclaration}${contents.slice(end)}`
}

function syncPeerOrigin(contents: string): string {
  const member = "\n  | { kind: 'peer'; name: string }"
  const hasPeerSchema =
    /z\.object\(\{ kind: z\.literal\('peer'\), name: z\.string\(\) \}\)/.test(schemas)
  const start = contents.indexOf('export type SDKMessageOrigin =')
  if (start < 0) return contents
  const end = contents.indexOf('\n\nexport type SDKUserMessage =', start)
  if (end < 0) return contents
  const declaration = contents.slice(start, end)
  const withoutMember = declaration.replace(member, '')
  const nextDeclaration = hasPeerSchema
    ? `${withoutMember}${member}`
    : withoutMember
  return `${contents.slice(0, start)}${nextDeclaration}${contents.slice(end)}`
}

function syncToolResultStatus(contents: string): string {
  const field = "  tool_result_status?: 'cancelled'\n"
  const hasStatusSchema =
    /tool_result_status:\s*z\.literal\('cancelled'\)\.optional\(\)/.test(schemas)
  return replaceTypeDeclaration(contents, 'SDKUserMessage', declaration => {
    const withoutField = declaration.replace(field, '')
    if (!hasStatusSchema) return withoutField
    return withoutField.replace(
      '  tool_use_result?: unknown\n',
      `  tool_use_result?: unknown\n${field}`,
    )
  })
}

function syncToolDuration(contents: string): string {
  const field = '  tool_duration_ms?: number\n'
  const hasDurationSchema =
    /tool_duration_ms:\s*z\.number\(\)\.int\(\)\.nonnegative\(\)\.optional\(\)/.test(schemas)
  return replaceTypeDeclaration(contents, 'SDKUserMessage', declaration => {
    const withoutField = declaration.replace(field, '')
    if (!hasDurationSchema) return withoutField
    return withoutField.replace(
      "  tool_result_status?: 'cancelled'\n",
      `  tool_result_status?: 'cancelled'\n${field}`,
    )
  })
}

function syncTaskNotificationOutputTokens(contents: string): string {
  const field = '; outputTokens?: number'
  const hasOutputTokens = /totalTokens: z\.number\(\),\s*outputTokens: z\.number\(\)\.int\(\)\.nonnegative\(\)\.optional\(\)/.test(schemas)
  return replaceTypeDeclaration(contents, 'SDKMessageOrigin', declaration =>
    declaration.replace(
      /(usage\?: \{ totalTokens: number)(?:; outputTokens\?: number)?(?=; toolUses: number; durationMs: number \})/,
      '$1' + (hasOutputTokens ? field : ''),
    ),
  )
}

function syncDiscardedStreamId(contents: string): string {
  const field = '  discarded_stream_message_id?: string\n'
  const fieldSchema = /discarded_stream_message_id:\s*z\.string\(\)\.min\(1\)\.optional\(\)/
  const assistantSchema = schemas.match(/export const SDKAssistantMessageSchema =[\s\S]*?\nexport const/)?.[0] ?? ''
  const retrySchema = schemas.match(/export const SDKAPIRetryMessageSchema =[\s\S]*?\nexport const/)?.[0] ?? ''
  const withRetryField = replaceTypeDeclaration(contents, 'SDKSystemMessage', declaration => {
    const withoutField = declaration.replace(field, '')
    if (!fieldSchema.test(retrySchema)) return withoutField
    return withoutField.replace(
      '  retry_delay_ms?: number\n',
      `  retry_delay_ms?: number\n${field}`,
    )
  })
  return replaceTypeDeclaration(withRetryField, 'SDKAssistantMessage', declaration => {
    const withoutField = declaration.replace(field, '')
    if (!fieldSchema.test(assistantSchema)) return withoutField
    return withoutField.replace('  error?: SDKAssistantErrorCode\n', `  error?: SDKAssistantErrorCode\n${field}`)
  })
}

for (const path of effortSnapshotPaths) {
  const contents = readFileSync(path, 'utf-8')
  const nextContents = syncPermissionApprovalFields(syncCodeModeFields(syncAgentCwdField(syncAgentNameField(contents))))
  if (nextContents !== contents) {
    writeFileSync(path, nextContents, 'utf-8')
    console.log(`Synced frame identity and approval metadata in ${path.slice(repoRoot.length + 1)}.`)
  }
}

for (const path of effortSnapshotPaths) {
  const contents = readFileSync(path, 'utf-8')
  const nextContents = syncAssistantErrorCode(contents)
  if (nextContents !== contents) {
    writeFileSync(path, nextContents, 'utf-8')
    console.log(`Synced assistant error codes in ${path.slice(repoRoot.length + 1)}.`)
  }
}

for (const path of effortSnapshotPaths) {
  const contents = readFileSync(path, 'utf-8')
  const nextContents = syncDiscardedStreamId(
    syncTaskNotificationOutputTokens(syncToolDuration(syncToolResultStatus(syncPeerOrigin(syncInterruptionOrigin(contents))))),
  )
  if (nextContents !== contents) {
    writeFileSync(path, nextContents, 'utf-8')
    console.log(`Synced transcript message fields in ${path.slice(repoRoot.length + 1)}.`)
  }
}

const controls = readFileSync(join(repoRoot, 'src/entrypoints/sdk/controlSchemas.ts'), 'utf-8')
for (const path of effortSnapshotPaths) {
  const contents = readFileSync(path, 'utf-8')
  let nextContents = contents
  for (const [type, anchor, field, present] of [
    ['SDKControlInitializeRequest', "  subtype: 'initialize'\n", '  humanOnlyPermissionPrompts?: boolean\n',
      controls.includes('humanOnlyPermissionPrompts: z.boolean().optional()')],
    ['SDKControlPermissionRequest', "  subtype: 'can_use_tool'\n", '  human_only?: true\n',
      controls.includes('human_only: z.literal(true).optional()')],
  ] as const) {
    nextContents = replaceTypeDeclaration(nextContents, type, declaration => {
      const withoutField = declaration.replace(field, '')
      return present ? withoutField.replace(anchor, anchor + field) : withoutField
    })
  }
  if (nextContents !== contents) writeFileSync(path, nextContents, 'utf-8')
}

import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk'
import { randomUUID } from 'crypto'
import { assertSessionAccountRouteAvailable, getSessionAccountRouteBlock, SessionAccountRouteUnavailableError } from './sessionAccountRouting.js'
import { readClaudeAccountAuthority } from './claudeAccountAuthority.js'
import { createClaudeCredentialFetch } from './claudeCredentialUse.js'
import {
  getActiveAccount,
  getPoolStatus,
  isCodexAccountSwitchable,
  loadConfigAccount,
  poolManagesCredentials,
  type PoolAccount,
} from './codexAccountPool.js'
import {
  captureClaudeCredentialGeneration,
  getActiveClaudeAccount,
  getClaudePoolStatus,
  getSelectedClaudeAccountIdentity,
  isClaudePoolActive,
} from './claudeAccountPool.js'
import {
  getCodexLeaseForOwner,
  repairCodexLeaseIfNonSelectable,
} from './codexAccountLeaseManager.js'
import {
  computeCch,
  hasCchPlaceholder,
  replaceCchPlaceholder,
} from 'src/utils/cch.js'
import type { GoogleAuth } from 'google-auth-library'
import {
  prepareClaudeOAuthRequest,
  getAnthropicApiKey,
  getApiKeyFromApiKeyHelper,
  getClaudeAIOAuthTokens,
  isClaudeAISubscriber,
  refreshAndGetAwsCredentials,
  refreshGcpCredentialsIfNeeded,
} from 'src/utils/auth.js'
import { getUserAgent } from 'src/utils/http.js'
import { getSmallFastModel } from 'src/utils/model/model.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
  resolveRequestProvider,
  type APIProvider,
} from 'src/utils/model/providers.js'
import { getProxyFetchOptions } from 'src/utils/proxy.js'
import {
  getAPISessionId,
  getIsNonInteractiveSession,
  getSessionId,
} from '../../bootstrap/state.js'
import { getOauthConfig } from '../../constants/oauth.js'
import { isDebugToStdErr, logForDebugging } from '../../utils/debug.js'
import {
  getAWSRegion,
  getVertexRegionForModel,
  isEnvTruthy,
} from '../../utils/envUtils.js'
import { createCodexFetch } from './codex-fetch-adapter.js'
import {
  createCodexCredentialHandle,
  type CodexCredentialHandle,
  type CodexCredentialUseOptions,
} from './codexCredentialUse.js'
import { CodexAccountUnavailableError, recordClaudeOAuthClientCredential } from './withRetry.js'
import { emitAccountDiagnostic } from './accountDiagnostics.js'
import { maybeRefreshAccount, type CodexCoreAccount } from '../../codex-core/accounts.js'
import type { ClaudeOAuthPreparationResult } from './claudeTokenRefresh.js'
import { hasSelectedStoredClaudeOAuthRoute } from './claudeStoredOAuthRoute.js'

/**
 * Environment variables for different client types:
 *
 * Direct API:
 * - ANTHROPIC_API_KEY: Required for direct API access
 *
 * AWS Bedrock:
 * - AWS credentials configured via aws-sdk defaults
 * - AWS_REGION or AWS_DEFAULT_REGION: Sets the AWS region for all models (default: us-east-1)
 * - ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: Optional. Override AWS region specifically for the small fast model (Haiku)
 *
 * Foundry (Azure):
 * - ANTHROPIC_FOUNDRY_RESOURCE: Your Azure resource name (e.g., 'my-resource')
 *   For the full endpoint: https://{resource}.services.ai.azure.com/anthropic/v1/messages
 * - ANTHROPIC_FOUNDRY_BASE_URL: Optional. Alternative to resource - provide full base URL directly
 *   (e.g., 'https://my-resource.services.ai.azure.com')
 *
 * Authentication (one of the following):
 * - ANTHROPIC_FOUNDRY_API_KEY: Your Microsoft Foundry API key (if using API key auth)
 * - Azure AD authentication: If no API key is provided, uses DefaultAzureCredential
 *   which supports multiple auth methods (environment variables, managed identity,
 *   Azure CLI, etc.). See: https://docs.microsoft.com/en-us/javascript/api/@azure/identity
 *
 * Vertex AI:
 * - Model-specific region variables (highest priority):
 *   - VERTEX_REGION_CLAUDE_3_5_HAIKU: Region for Claude 3.5 Haiku model
 *   - VERTEX_REGION_CLAUDE_HAIKU_4_5: Region for Claude Haiku 4.5 model
 *   - VERTEX_REGION_CLAUDE_3_5_SONNET: Region for Claude 3.5 Sonnet model
 *   - VERTEX_REGION_CLAUDE_3_7_SONNET: Region for Claude 3.7 Sonnet model
 * - CLOUD_ML_REGION: Optional. The default GCP region to use for all models
 *   If specific model region not specified above
 * - ANTHROPIC_VERTEX_PROJECT_ID: Required. Your GCP project ID
 * - Standard GCP credentials configured via google-auth-library
 *
 * Priority for determining region:
 * 1. Hardcoded model-specific environment variables
 * 2. Global CLOUD_ML_REGION variable
 * 3. Default region from config
 * 4. Fallback region (us-east5)
 */

function createStderrLogger(): ClientOptions['logger'] {
  return {
    error: (msg, ...args) =>
      // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
      console.error('[Anthropic SDK ERROR]', msg, ...args),
    // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
    warn: (msg, ...args) => console.error('[Anthropic SDK WARN]', msg, ...args),
    // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
    info: (msg, ...args) => console.error('[Anthropic SDK INFO]', msg, ...args),
    debug: (msg, ...args) =>
      // biome-ignore lint/suspicious/noConsole:: intentional console output -- SDK logger must use console
      console.error('[Anthropic SDK DEBUG]', msg, ...args),
  }
}

type CodexLeaseOwnerOptions = {
  codexLeaseOwnerId?: string
  codexLeaseOwnerType?: 'main' | 'subagent'
  pinnedCodexAccount?: CompactAccount
}

export type CompactAccount = { accountId: string; generation: number }

// Observation must not repair an unavailable lease or change the selection.
function currentCompactCodexAccount(): PoolAccount | undefined {
  if (getSessionAccountRouteBlock('openai')) return
  if (!poolManagesCredentials()) return loadConfigAccount() ?? undefined
  const { accounts, activeIndex } = getPoolStatus()
  const lease = getCodexLeaseForOwner('main-thread')
  const account = lease
    ? accounts.find(candidate => candidate.accountId === lease.accountId)
    : accounts[activeIndex]
  return account && isCodexAccountSwitchable(account) ? account : undefined
}

export function getCompactAccount(provider: APIProvider): CompactAccount | undefined {
  if (provider === 'firstParty') {
    // A stored login can coexist with an explicit token, key helper or
    // custom endpoint. Preparation must follow the active foreground route.
    if (getSessionAccountRouteBlock('anthropic') || !isFirstPartyAnthropicBaseUrl() ||
        Object.keys(getCustomHeaders()).some(name => ['authorization', 'x-api-key'].includes(name.toLowerCase())) ||
        !hasSelectedStoredClaudeOAuthRoute()) return
    return getSelectedClaudeAccountIdentity() ?? undefined
  }
  if (provider !== 'openai') return
  const account = currentCompactCodexAccount()
  if (account && account.credentialGeneration != null && account.expiresAt > Date.now() + 60_000) {
    return { accountId: account.accountId, generation: account.credentialGeneration }
  }
}

export type ResolvedCodexOAuthTokens = CodexCredentialHandle & {
  source: 'pool' | 'config'
}

type AccountStatusCounts = Record<string, number>

function toDiagnosticProvider(provider: APIProvider | 'anthropic' | 'openai' | 'unknown'):
  | 'openai'
  | 'anthropic'
  | 'unknown' {
  if (provider === 'openai') return 'openai'
  if (provider === 'firstParty' || provider === 'bedrock' || provider === 'vertex' || provider === 'foundry' || provider === 'anthropic') {
    return 'anthropic'
  }
  return 'unknown'
}

function countStatuses(
  accounts: readonly { status: string }[],
): AccountStatusCounts | undefined {
  if (accounts.length === 0) {
    return undefined
  }

  const counts: AccountStatusCounts = { total: accounts.length }
  for (const account of accounts) {
    counts[account.status] = (counts[account.status] ?? 0) + 1
  }
  return counts
}

function emitProviderMismatchDiagnostic(
  requestedProvider: APIProvider | undefined,
  resolvedProvider: APIProvider,
  model: string | undefined,
): void {
  if (!requestedProvider || requestedProvider === resolvedProvider) {
    return
  }

  emitAccountDiagnostic({
    code: 'model.provider_mismatch',
    severity: 'warning',
    provider: toDiagnosticProvider(resolvedProvider),
    recoverable: true,
    requested_model: model,
    resolved_provider: toDiagnosticProvider(resolvedProvider),
    resolved_model: model,
    reason: `request provider resolved to ${resolvedProvider}` ,
  })
}

function emitRouteSelectedDiagnostic(options: {
  provider: 'openai' | 'anthropic'
  pool?: string
  model?: string
  accountRef?: string
  counts?: AccountStatusCounts
}): void {
  emitAccountDiagnostic({
    code: 'account.route.selected',
    severity: 'info',
    provider: options.provider,
    recoverable: true,
    pool: options.pool,
    requested_model: options.model,
    resolved_provider: options.provider,
    resolved_model: options.model,
    account_ref: options.accountRef,
    counts: options.counts,
  })
}

function emitCodexUnavailableDiagnostic(
  model: string | undefined,
): 'auth.missing' | 'quota.exhausted' | 'account.pool.unavailable' {
  const poolStatus = getPoolStatus()
  const counts = countStatuses(poolStatus.accounts)
  const capped = counts?.capped ?? 0
  const code = !counts
    ? 'auth.missing'
    : capped === counts.total
      ? 'quota.exhausted'
      : 'account.pool.unavailable'

  emitAccountDiagnostic({
    code,
    severity: 'error',
    provider: 'openai',
    recoverable: false,
    pool: 'codex',
    requested_model: model,
    resolved_provider: 'openai',
    resolved_model: model,
    counts,
    reason: 'no healthy Codex account is available for this request',
  })
  return code
}

function throwNoHealthyCodexAccount(model: string | undefined): never {
  // The thrown error carries the same verdict the diagnostic just reported, so
  // the durable terminal classification cannot drift from it: only a fully
  // capped pool means wait-for-reset; a dead or unconfigured pool needs repair.
  const code = emitCodexUnavailableDiagnostic(model)
  throw new CodexAccountUnavailableError(
    'No healthy Codex account is available for this request.',
    code === 'quota.exhausted' ? 'quota_exhausted' : 'account_recovery',
  )
}

function toCoreAccount(
  account: PoolAccount,
  profile = account.alias ?? account.accountId,
): CodexCoreAccount {
  return {
    accountId: account.accountId,
    accessToken: account.accessToken,
    refreshToken: account.refreshToken,
    expiresAt: account.expiresAt,
    credentialGeneration: account.credentialGeneration,
    profile,
    source: account.source,
    alias: account.alias,
    vaultFilePath: account.vaultFilePath,
  }
}

/**
 * Eager refresh-on-use is an optimization, not a gate. `maybeRefreshAccount`
 * throws on any refresh failure — a revoked/rotated-away token
 * (`CodexCoreError` auth) or a transient network error (`CodexCoreError`
 * backend). If that throw escapes the resolver it aborts `getAnthropicClient`
 * (and the per-request adapter callback) with an error `withRetry` cannot
 * classify, bypassing the post-401 refresh/dead-mark/failover path entirely —
 * so a single bad token dead-ends every request even when a healthy account
 * exists. Instead, fall back to the account's current token: a genuinely dead
 * token then surfaces as a 401 the retry layer classifies and fails over, and a
 * transient blip on a still-valid near-expiry token simply proceeds. This keeps
 * expiry refresh a complement to, not a replacement for, forced post-401
 * refresh.
 */
async function refreshCoreAccountBestEffort(
  account: CodexCoreAccount,
): Promise<CodexCoreAccount> {
  try {
    return await maybeRefreshAccount(account)
  } catch (error) {
    logForDebugging(
      `[codex-profile] resolver-refresh-fallback account=${account.accountId} source=${account.source} reason=${error instanceof Error ? error.message : String(error)}`,
      { level: 'warn' },
    )
    return account
  }
}

async function resolvePoolManagedAccount(
  account: PoolAccount,
): Promise<ResolvedCodexOAuthTokens> {
  const refreshed = await refreshCoreAccountBestEffort(toCoreAccount(account))
  const credential = createCodexCredentialHandle({
    accountId: refreshed.accountId,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    expiresAt: refreshed.expiresAt,
    credentialGeneration: refreshed.credentialGeneration,
    credentialSource: account.source,
    credentialPath:
      refreshed.vaultFilePath ??
      account.vaultFilePath,
  })
  return {
    ...credential,
    source: 'pool',
  }
}

async function resolveConfigAccount(
  account: PoolAccount,
): Promise<ResolvedCodexOAuthTokens> {
  const refreshed = await refreshCoreAccountBestEffort(toCoreAccount(account))
  return {
    ...createCodexCredentialHandle({
      accountId: refreshed.accountId,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      expiresAt: refreshed.expiresAt,
      credentialGeneration: refreshed.credentialGeneration,
      credentialSource: 'config',
    }),
    source: 'config',
  }
}

export async function resolveCodexOAuthTokensForLeaseOwner({
  codexLeaseOwnerId,
  codexLeaseOwnerType,
  pinnedCodexAccount,
}: CodexLeaseOwnerOptions): Promise<ResolvedCodexOAuthTokens | null> {
  assertSessionAccountRouteAvailable('openai')
  if (pinnedCodexAccount) {
    const account = currentCompactCodexAccount()
    if (!account || account.accountId !== pinnedCodexAccount.accountId ||
        account.credentialGeneration !== pinnedCodexAccount.generation ||
        account.expiresAt <= Date.now() + 60_000) return null
    return {
      ...createCodexCredentialHandle({ ...account, credentialSource: account.source, credentialPath: account.vaultFilePath }),
      source: poolManagesCredentials() ? 'pool' : 'config',
    }
  }
  if (!poolManagesCredentials()) {
    const configAccount = loadConfigAccount()
    return configAccount ? resolveConfigAccount(configAccount) : null
  }

  const poolStatus = getPoolStatus()
  const poolAccountById = new Map(
    poolStatus.accounts.map(account => [account.accountId, account] as const),
  )

  const leaseOwnerId =
    codexLeaseOwnerType === 'subagent' && codexLeaseOwnerId
      ? codexLeaseOwnerId
      : codexLeaseOwnerType === 'main'
        ? 'main-thread'
        : undefined
  const lease = leaseOwnerId ? getCodexLeaseForOwner(leaseOwnerId) : undefined
  const leasedAccountId =
    lease?.accountId ??
    (codexLeaseOwnerType === 'main' && poolStatus.activeIndex >= 0
      ? poolStatus.accounts[poolStatus.activeIndex]?.accountId
      : undefined)

  const leasedAccount = leasedAccountId
    ? poolAccountById.get(leasedAccountId)
    : null
  const repairedLease =
    leaseOwnerId && lease && (!leasedAccount || !isCodexAccountSwitchable(leasedAccount))
      ? repairCodexLeaseIfNonSelectable(leaseOwnerId)
      : undefined
  const repairedAccount = repairedLease
    ? poolAccountById.get(repairedLease.accountId)
    : null
  const poolAccount =
    repairedAccount && isCodexAccountSwitchable(repairedAccount)
      ? repairedAccount
      : leasedAccount && isCodexAccountSwitchable(leasedAccount)
      ? leasedAccount
      : lease
        ? null
        : getActiveAccount() ?? poolStatus.accounts.find((account) => isCodexAccountSwitchable(account)) ?? null

  if (poolAccount) {
    return resolvePoolManagedAccount(poolAccount)
  }

  // Pool inventory exists, so the pool is the credential authority. Do not fall
  // through to raw config tokens that may belong to a stale or blocked account.
  return null
}

export async function getAnthropicClient({
  apiKey,
  maxRetries,
  model,
  provider,
  fetchOverride,
  source,
  codexLeaseOwnerId,
  codexLeaseOwnerType,
  codexConversationIdOverride,
  codexCredentialUse,
  pinnedClaudeAccountId,
  pinnedCompactAccount,
  singleAttempt,
  compactRetryTransport,
  compactFromMain,
}: {
  apiKey?: string
  maxRetries: number
  model?: string
  provider?: APIProvider
  fetchOverride?: ClientOptions['fetch']
  source?: string
  codexLeaseOwnerId?: string
  codexLeaseOwnerType?: 'main' | 'subagent'
  codexConversationIdOverride?: string
  codexCredentialUse?: CodexCredentialUseOptions
  /** Require this existing OAuth account without refreshing or falling back. */
  pinnedClaudeAccountId?: string
  pinnedCompactAccount?: CompactAccount
  singleAttempt?: boolean
  compactRetryTransport?: 'http' | 'websocket'
  compactFromMain?: boolean
}): Promise<Anthropic> {
  const resolvedProvider = resolveRequestProvider(model, provider)
  if (pinnedCompactAccount) {
    const selected = getCompactAccount(resolvedProvider)
    if (selected?.accountId !== pinnedCompactAccount.accountId ||
        selected.generation !== pinnedCompactAccount.generation) {
      throw new Error('Compaction account changed')
    }
    if (resolvedProvider === 'firstParty') pinnedClaudeAccountId = selected.accountId
  }
  if (resolvedProvider === 'openai' || resolvedProvider === 'firstParty') {
    assertSessionAccountRouteAvailable(resolvedProvider === 'openai' ? 'openai' : 'anthropic')
  }
  const containerId = process.env.CLAUDE_CODE_CONTAINER_ID
  const remoteSessionId = process.env.CLAUDE_CODE_REMOTE_SESSION_ID
  const clientApp = process.env.CLAUDE_AGENT_SDK_CLIENT_APP
  const customHeaders = getCustomHeaders()
  const defaultHeaders: { [key: string]: string } = {
    'x-app': 'cli',
    'User-Agent': getUserAgent(),
    'X-Claude-Code-Session-Id': getAPISessionId(),
    ...customHeaders,
    ...(containerId ? { 'x-claude-remote-container-id': containerId } : {}),
    ...(remoteSessionId
      ? { 'x-claude-remote-session-id': remoteSessionId }
      : {}),
    // SDK consumers can identify their app/library for backend analytics
    ...(clientApp ? { 'x-client-app': clientApp } : {}),
  }

  // Log API client configuration for HFI debugging
  logForDebugging(
    `[API:request] Creating client, ANTHROPIC_CUSTOM_HEADERS present: ${!!process.env.ANTHROPIC_CUSTOM_HEADERS}, has Authorization header: ${!!customHeaders['Authorization']}`,
  )

  // Add additional protection header if enabled via env var
  const additionalProtectionEnabled = isEnvTruthy(
    process.env.CLAUDE_CODE_ADDITIONAL_PROTECTION,
  )
  if (additionalProtectionEnabled) {
    defaultHeaders['x-anthropic-additional-protection'] = 'true'
  }

  // Resolve the request's auth route before touching Claude credentials.
  // Auxiliary GPT requests can run inside a Claude session (and vice versa).
  const hasAuthorizationHeader = Object.keys(defaultHeaders).some(
    name => name.toLowerCase() === 'authorization',
  )
  const canUseClaudeOAuth =
    resolvedProvider === 'firstParty' &&
    isFirstPartyAnthropicBaseUrl() &&
    !apiKey &&
    !hasAuthorizationHeader
  const usesStoredClaudeOAuth = canUseClaudeOAuth && hasSelectedStoredClaudeOAuthRoute()
  const usesClaudeOAuth = canUseClaudeOAuth && (usesStoredClaudeOAuth || isClaudeAISubscriber())
  let preparedOAuth: Extract<ClaudeOAuthPreparationResult, { status: 'ready' }> | undefined
  if (pinnedClaudeAccountId) {
    if (!canUseClaudeOAuth || maxRetries !== 0 || (pinnedCompactAccount && !usesStoredClaudeOAuth)) {
      throw new Error('Pinned Claude OAuth route unavailable')
    }
    const authority = readClaudeAccountAuthority(pinnedClaudeAccountId)
    if (authority.status !== 'ready' || !authority.record.credentials ||
        (pinnedCompactAccount && authority.handle.generation !== pinnedCompactAccount.generation) ||
        authority.record.credentials.expiresAt <= Date.now() + 300_000) {
      throw new Error('Pinned Claude credentials unavailable without refresh')
    }
    preparedOAuth = { status: 'ready', handle: authority.handle, credentials: authority.record.credentials }
  } else if (usesStoredClaudeOAuth) {
    logForDebugging('[API:auth] OAuth token check starting')
    const preparation = await prepareClaudeOAuthRequest()
    if (preparation.status !== 'ready') {
      throw new SessionAccountRouteUnavailableError(
        preparation.status === 'sign_in_required' || preparation.status === 'older_login'
          ? 'Sign in to your Claude account again before continuing.'
          : preparation.status === 'persistence_pending'
            ? 'Claude credentials could not be saved. Restore storage access and try again.'
            : preparation.status === 'refresh_uncertain'
              ? 'Claude sign-in could not be confirmed. Open Accounts before trying again.'
              : 'Claude credentials are not ready. Wait a moment and try again.',
      )
    }
    preparedOAuth = preparation
    logForDebugging('[API:auth] OAuth token check complete')
  } else if (!usesClaudeOAuth && resolvedProvider === 'firstParty' && !apiKey && !hasAuthorizationHeader) {
    await configureApiKeyHeaders(defaultHeaders, getIsNonInteractiveSession())
  }

  emitProviderMismatchDiagnostic(provider, resolvedProvider, model)
  const resolvedFetch = buildFetch(fetchOverride, source, resolvedProvider)

  const ARGS = {
    defaultHeaders,
    maxRetries,
    timeout: parseInt(process.env.API_TIMEOUT_MS || String(600 * 1000), 10),
    dangerouslyAllowBrowser: true,
    fetchOptions: getProxyFetchOptions({
      forAnthropicAPI: true,
    }) as ClientOptions['fetchOptions'],
    ...(resolvedFetch && {
      fetch: resolvedFetch,
    }),
  }
  // Request-aware provider routing with lease-aware Codex credential lookup.
  if (resolvedProvider === 'openai') {
    const codexTokenOptions = {
      codexLeaseOwnerId,
      codexLeaseOwnerType,
      pinnedCodexAccount: pinnedCompactAccount,
    }
    const codexTokens = await resolveCodexOAuthTokensForLeaseOwner(codexTokenOptions)
    if (codexTokens?.accessToken) {
      emitRouteSelectedDiagnostic({
        provider: 'openai',
        pool: 'codex',
        model,
        accountRef: codexTokens.accountId,
        counts: countStatuses(getPoolStatus().accounts),
      })
      const codexFetch = createCodexFetch(
        codexTokens,
        codexConversationIdOverride,
        {
          resolveTokensForRequest: () =>
            resolveCodexOAuthTokensForLeaseOwner(codexTokenOptions),
          credentialUse: codexCredentialUse,
          singleAttempt,
          compactRetryTransport,
          compactOutputRecovery: source === 'compact',
          backgroundPreparation: !!pinnedCompactAccount,
          compactFromMain,
        },
      )
      const clientConfig: ConstructorParameters<typeof Anthropic>[0] = {
        apiKey: 'codex-placeholder', // SDK requires a key but the fetch adapter handles auth
        ...ARGS,
        fetch: codexFetch as unknown as typeof globalThis.fetch,
        ...(isDebugToStdErr() && { logger: createStderrLogger() }),
      }
      return new Anthropic(clientConfig)
    }
    // No valid Codex token found — all accounts may be exhausted or the account
    // was not configured. Throw a clear error rather than falling through to the
    // Anthropic auth path, which would produce a misleading "Unable to connect
    // to API. Check your internet connection" message.
    if (pinnedCompactAccount) throw new Error('Compaction account unavailable')
    throwNoHealthyCodexAccount(model)
  }

  if (resolvedProvider === 'bedrock') {
    const { AnthropicBedrock } = await import('@anthropic-ai/bedrock-sdk')
    // Use region override for small fast model if specified
    const awsRegion =
      model === getSmallFastModel() &&
      process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
        ? process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
        : getAWSRegion()

    const bedrockArgs: ConstructorParameters<typeof AnthropicBedrock>[0] = {
      ...ARGS,
      awsRegion,
      ...(isEnvTruthy(process.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH) && {
        skipAuth: true,
      }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }

    // Add API key authentication if available
    if (process.env.AWS_BEARER_TOKEN_BEDROCK) {
      bedrockArgs.skipAuth = true
      // Add the Bearer token for Bedrock API key authentication
      bedrockArgs.defaultHeaders = {
        ...bedrockArgs.defaultHeaders,
        Authorization: `Bearer ${process.env.AWS_BEARER_TOKEN_BEDROCK}`,
      }
    } else if (!isEnvTruthy(process.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH)) {
      // Refresh auth and get credentials with cache clearing
      const cachedCredentials = await refreshAndGetAwsCredentials()
      if (cachedCredentials) {
        bedrockArgs.awsAccessKey = cachedCredentials.accessKeyId
        bedrockArgs.awsSecretKey = cachedCredentials.secretAccessKey
        bedrockArgs.awsSessionToken = cachedCredentials.sessionToken
      }
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return new AnthropicBedrock(bedrockArgs) as unknown as Anthropic
  }
  if (resolvedProvider === 'foundry') {
    const { AnthropicFoundry } = await import('@anthropic-ai/foundry-sdk')
    // Determine Azure AD token provider based on configuration
    // SDK reads ANTHROPIC_FOUNDRY_API_KEY by default
    let azureADTokenProvider: (() => Promise<string>) | undefined
    if (!process.env.ANTHROPIC_FOUNDRY_API_KEY) {
      if (isEnvTruthy(process.env.CLAUDE_CODE_SKIP_FOUNDRY_AUTH)) {
        // Mock token provider for testing/proxy scenarios (similar to Vertex mock GoogleAuth)
        azureADTokenProvider = () => Promise.resolve('')
      } else {
        // Use real Azure AD authentication with DefaultAzureCredential
        const {
          DefaultAzureCredential: AzureCredential,
          getBearerTokenProvider,
        } = await import('@azure/identity')
        azureADTokenProvider = getBearerTokenProvider(
          new AzureCredential(),
          'https://cognitiveservices.azure.com/.default',
        )
      }
    }

    const foundryArgs: ConstructorParameters<typeof AnthropicFoundry>[0] = {
      ...ARGS,
      ...(azureADTokenProvider && { azureADTokenProvider }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return new AnthropicFoundry(foundryArgs) as unknown as Anthropic
  }
  if (resolvedProvider === 'vertex') {
    // Refresh GCP credentials if gcpAuthRefresh is configured and credentials are expired
    // This is similar to how we handle AWS credential refresh for Bedrock
    if (!isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH)) {
      await refreshGcpCredentialsIfNeeded()
    }

    const [{ AnthropicVertex }, { GoogleAuth }] = await Promise.all([
      import('@anthropic-ai/vertex-sdk'),
      import('google-auth-library'),
    ])
    // TODO: Cache either GoogleAuth instance or AuthClient to improve performance
    // Currently we create a new GoogleAuth instance for every getAnthropicClient() call
    // This could cause repeated authentication flows and metadata server checks
    // However, caching needs careful handling of:
    // - Credential refresh/expiration
    // - Environment variable changes (GOOGLE_APPLICATION_CREDENTIALS, project vars)
    // - Cross-request auth state management
    // See: https://github.com/googleapis/google-auth-library-nodejs/issues/390 for caching challenges

    // Prevent metadata server timeout by providing projectId as fallback
    // google-auth-library checks project ID in this order:
    // 1. Environment variables (GCLOUD_PROJECT, GOOGLE_CLOUD_PROJECT, etc.)
    // 2. Credential files (service account JSON, ADC file)
    // 3. gcloud config
    // 4. GCE metadata server (causes 12s timeout outside GCP)
    //
    // We only set projectId if user hasn't configured other discovery methods
    // to avoid interfering with their existing auth setup

    // Check project environment variables in same order as google-auth-library
    // See: https://github.com/googleapis/google-auth-library-nodejs/blob/main/src/auth/googleauth.ts
    const hasProjectEnvVar =
      process.env['GCLOUD_PROJECT'] ||
      process.env['GOOGLE_CLOUD_PROJECT'] ||
      process.env['gcloud_project'] ||
      process.env['google_cloud_project']

    // Check for credential file paths (service account or ADC)
    // Note: We're checking both standard and lowercase variants to be safe,
    // though we should verify what google-auth-library actually checks
    const hasKeyFile =
      process.env['GOOGLE_APPLICATION_CREDENTIALS'] ||
      process.env['google_application_credentials']

    const googleAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH)
      ? ({
          // Mock GoogleAuth for testing/proxy scenarios
          getClient: () => ({
            getRequestHeaders: () => ({}),
          }),
        } as unknown as GoogleAuth)
      : new GoogleAuth({
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
          // Only use ANTHROPIC_VERTEX_PROJECT_ID as last resort fallback
          // This prevents the 12-second metadata server timeout when:
          // - No project env vars are set AND
          // - No credential keyfile is specified AND
          // - ADC file exists but lacks project_id field
          //
          // Risk: If auth project != API target project, this could cause billing/audit issues
          // Mitigation: Users can set GOOGLE_CLOUD_PROJECT to override
          ...(hasProjectEnvVar || hasKeyFile
            ? {}
            : {
                projectId: process.env.ANTHROPIC_VERTEX_PROJECT_ID,
              }),
        })

    const vertexArgs: ConstructorParameters<typeof AnthropicVertex>[0] = {
      ...ARGS,
      region: getVertexRegionForModel(model),
      googleAuth,
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return new AnthropicVertex(vertexArgs) as unknown as Anthropic
  }

  // Determine authentication method based on available tokens
  if (!pinnedCompactAccount && usesClaudeOAuth && isClaudePoolActive()) {
    const activeClaudeAccount = getActiveClaudeAccount()
    if (activeClaudeAccount) {
      emitRouteSelectedDiagnostic({
        provider: 'anthropic',
        pool: 'claude',
        model,
        accountRef: activeClaudeAccount.accountUuid,
        counts: countStatuses(getClaudePoolStatus().accounts),
      })
    }
  }

  const oauthTokens = preparedOAuth
    ? { ...preparedOAuth.credentials, accountUuid: preparedOAuth.handle.accountId }
    : usesClaudeOAuth ? getClaudeAIOAuthTokens() : null
  const clientConfig: ConstructorParameters<typeof Anthropic>[0] = {
    apiKey: oauthTokens ? null : apiKey || getAnthropicApiKey(),
    authToken: oauthTokens?.accessToken,
    // Set baseURL from OAuth config when using staging OAuth
    ...(process.env.USER_TYPE === 'ant' &&
    isEnvTruthy(process.env.USE_STAGING_OAUTH)
      ? { baseURL: getOauthConfig().BASE_API_URL }
      : {}),
    ...ARGS,
    ...(isDebugToStdErr() && { logger: createStderrLogger() }),
  }

  let credentialGeneration: number | undefined
  if (oauthTokens?.accountUuid &&
      !Object.keys(defaultHeaders).some(name => name.toLowerCase() === 'authorization')) {
    const captured = preparedOAuth?.handle.generation ??
      captureClaudeCredentialGeneration(oauthTokens.accountUuid, oauthTokens.accessToken)
    if (captured === null) {
      throw new SessionAccountRouteUnavailableError(
        "This chat's Claude account changed while preparing the request. Select an account and try again.",
      )
    }
    credentialGeneration = captured
    clientConfig.fetch = buildFetch(
      createClaudeCredentialFetch(fetchOverride ?? globalThis.fetch, oauthTokens.accountUuid, captured, preparedOAuth?.handle.revision),
      source,
      resolvedProvider,
    )
  }
  const client = new Anthropic(clientConfig)
  if (oauthTokens?.accessToken &&
      !Object.keys(defaultHeaders).some(name => name.toLowerCase() === 'authorization')) {
    recordClaudeOAuthClientCredential(client, {
      accessToken: oauthTokens.accessToken,
      accountUuid: oauthTokens.accountUuid,
      credentialGeneration,
      credentialRevision: preparedOAuth?.handle.revision,
    })
  }
  return client
}

async function configureApiKeyHeaders(
  headers: Record<string, string>,
  isNonInteractiveSession: boolean,
): Promise<void> {
  const token =
    process.env.ANTHROPIC_AUTH_TOKEN ||
    (await getApiKeyFromApiKeyHelper(isNonInteractiveSession))
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
}

function getCustomHeaders(): Record<string, string> {
  const customHeaders: Record<string, string> = {}
  const customHeadersEnv = process.env.ANTHROPIC_CUSTOM_HEADERS

  if (!customHeadersEnv) return customHeaders

  // Split by newlines to support multiple headers
  const headerStrings = customHeadersEnv.split(/\n|\r\n/)

  for (const headerString of headerStrings) {
    if (!headerString.trim()) continue

    // Parse header in format "Name: Value" (curl style). Split on first `:`
    // then trim — avoids regex backtracking on malformed long header lines.
    const colonIdx = headerString.indexOf(':')
    if (colonIdx === -1) continue
    const name = headerString.slice(0, colonIdx).trim()
    const value = headerString.slice(colonIdx + 1).trim()
    if (name) {
      customHeaders[name] = value
    }
  }

  return customHeaders
}

export const CLIENT_REQUEST_ID_HEADER = 'x-client-request-id'

function buildFetch(
  fetchOverride: ClientOptions['fetch'],
  source: string | undefined,
  provider: APIProvider,
): ClientOptions['fetch'] {
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  const inner = fetchOverride ?? globalThis.fetch
  // Only send to the first-party API — Bedrock/Vertex/Foundry don't log it
  // and unknown headers risk rejection by strict proxies (inc-4029 class).
  const injectClientRequestId =
    provider === 'firstParty' && isFirstPartyAnthropicBaseUrl()
  return async (input, init) => {
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const headers = new Headers(init?.headers)
    if (injectClientRequestId && !headers.has(CLIENT_REQUEST_ID_HEADER)) {
      headers.set(CLIENT_REQUEST_ID_HEADER, randomUUID())
    }

    let body = init?.body
    try {
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const url = input instanceof Request ? input.url : String(input)
      const id = headers.get(CLIENT_REQUEST_ID_HEADER)
      logForDebugging(
        `[API REQUEST] ${new URL(url).pathname}${id ? ` ${CLIENT_REQUEST_ID_HEADER}=${id}` : ''} source=${source ?? 'unknown'}`,
      )

      if (
        url.includes('/v1/messages') &&
        headers.has('anthropic-version') &&
        typeof body === 'string' &&
        hasCchPlaceholder(body)
      ) {
        const cch = await computeCch(body)
        body = replaceCchPlaceholder(body, cch)
        logForDebugging(`[CCH] signed request cch=${cch}`)
      }
    } catch {
      // never let logging crash the fetch
    }
    return inner(input, { ...init, headers, body })
  }
}

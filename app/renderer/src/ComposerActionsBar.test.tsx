import { expect, test } from 'bun:test'
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  AccountSwitcherPanel,
  ComposerActionsBar,
  ContextUsagePanel,
} from './ComposerActionsBar.js'
import {
  canSwitchAnthropicAccount,
  listComposerAnthropicAccounts,
  toggleAccountChip,
} from './composerAccountChip.js'
import { handleMenuRovingKeyDown } from './composerPopover.js'
import { toneClasses } from './tone.js'
import type { ContextUsage } from './contextUsage.js'
import type {
  AccountStatus,
  AnthropicAccountStatus,
  PermissionContextSnapshot,
  RunControlsSnapshot,
} from '../../shared/protocol.js'

function runControls(
  over: {
    cacheExpired?: boolean | null
    model?: Partial<RunControlsSnapshot['model']>
    effort?: Partial<RunControlsSnapshot['effort']>
    fast?: Partial<RunControlsSnapshot['fast']>
    autoCompact?: Partial<RunControlsSnapshot['autoCompact']>
  } = {},
): RunControlsSnapshot {
  return {
    cacheExpired: over.cacheExpired ?? null,
    model: {
      current: 'gpt-5.6-terra',
      currentLabel: 'GPT-5.6 Terra',
      contextWindow: 372_000,
      selected: 'gpt-5.6-terra',
      provider: 'openai',
      providerSwitchLocked: false,
      options: [
        {
          value: 'gpt-5.6-terra',
          label: 'GPT-5.6 Terra',
          provider: 'openai',
          effortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        },
        {
          value: 'opus',
          label: 'Opus',
          provider: 'anthropic',
          effortOptions: ['low', 'medium', 'high', 'max'],
        },
      ],
      ...over.model,
    },
    effort: {
      current: 'high',
      selected: 'high',
      supported: true,
      options: ['low', 'medium', 'high'],
      ...over.effort,
    },
    fast: {
      active: false,
      supportedByModel: true,
      available: true,
      unavailableReason: null,
      ...over.fast,
    },
    autoCompact: {
      enabled: true,
      threshold: null,
      warningThreshold: null,
      ...over.autoCompact,
    },
  }
}

const countOccurrences = (haystack: string, needle: string): number =>
  haystack.split(needle).length - 1

function account(overrides: Partial<AccountStatus> = {}): AccountStatus {
  return {
    id: 'acct-1',
    credentialGeneration: 0,
    alias: 'hiby',
    status: 'healthy',
    statusReason: null,
    availability: 'available',
    availabilityLabel: 'Available',
    isDefault: true,
    hasVaultProfile: true,
    source: 'vault',
    usagePrimary: 10,
    usageWeekly: 20,
    usagePrimaryWindowSeconds: 18_000,
    usageSecondaryWindowSeconds: 604_800,
    usageLimitReached: false,
    usageResetAt: null,
    lastRefreshIso: null,
    lastError: null,
    planType: null,
    switchable: false,
    ...overrides,
  }
}

function anthropicAccount(
  overrides: Partial<AnthropicAccountStatus> = {},
): AnthropicAccountStatus {
  return {
    id: 'anthropic-1',
    alias: 'claude-main',
    email: 'user@example.com',
    status: 'healthy',
    isDefault: true,
    hasVaultProfile: true,
    subscriptionType: 'max',
    ...overrides,
  }
}

function permissionContext(
  overrides: Partial<PermissionContextSnapshot> = {},
): PermissionContextSnapshot {
  return {
    mode: 'default',
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    ruleMetadata: [],
    managedRulesOnly: false,
    permissionClassifierEnabled: false,
    additionalWorkingDirectories: [],
    isBypassPermissionsModeAvailable: false,
    ...overrides,
  }
}

const USAGE: ContextUsage = {
  usedTokens: 42_000,
  contextWindow: 200_000,
  percentUsed: 21,
}

function render(props: Partial<Parameters<typeof ComposerActionsBar>[0]> = {}) {
  return renderToStaticMarkup(
    <ComposerActionsBar
      attachDisabled={false}
      onAttach={() => {}}
      model={null}
      reasoningEffort={null}
      fastMode={false}
      permissionContext={permissionContext()}
      onSetMode={() => {}}
      account={null}
      contextUsage={null}
      {...props}
    />,
  )
}

test('New chat shows live 5-hour and weekly windows, green availability and no empty context gauge', () => {
  const personal = account({
    alias: 'Personal', usagePrimary: 58, usageWeekly: 34,
    usagePrimaryWindowSeconds: 604_800, usageSecondaryWindowSeconds: 18_000,
  })
  const emptyContext = { ...USAGE, usedTokens: 0, percentUsed: 0 }
  const html = render({ newChat: true, account: personal, contextUsage: emptyContext, onSwitchAccount() {} })
  expect(html).toContain('new-chat-tools')
  expect(html).toContain('5-hour usage: 34%')
  expect(html).toContain('Weekly usage: 58%')
  expect(html).toContain('bg-tone-good')
  expect(html).not.toContain('data-composer-face="context"')
  const ordinary = render({ account: personal, contextUsage: emptyContext, onSwitchAccount() {} })
  expect(ordinary).toContain('data-composer-face="context"')
  expect(ordinary).not.toContain('new-chat-quota')
  expect(render({ newChat: true, contextUsage: USAGE })).toContain('data-composer-face="context"')
  expect(render({ newChat: true, account: { ...personal, availability: 'blocked' } })).toContain('bg-tone-danger')
})

test('New chat matches Claude quota to the active account and ignores expired usage', () => {
  const claude = anthropicAccount()
  const html = render({ newChat: true, anthropicAccount: claude, anthropicAccounts: [
    anthropicAccount({ id: 'different', usageFiveHour: 90 }),
    { ...claude, usageFiveHour: 20, usageWeekly: 80, usageWeeklyResetAt: Math.floor(Date.now() / 1000) - 1 },
  ] })
  expect(html).toContain('5-hour usage: 20%')
  expect(html).not.toContain('5-hour usage: 90%')
  expect(html).not.toContain('Weekly usage: 80%')
})

test('renders the REAL active-account alias from the snapshot fixture', () => {
  const html = render({ account: account({ alias: 'hiby' }) })
  expect(html).toContain('hiby')
  // Borderless face (the prototype's ColumnChipFace) — the real status rides the
  // title; healthy shows the quiet grey tone, not a dot.
  expect(html).toContain('Active account: hiby · Available')
})

test('the account tooltip reads the pool label, never the raw status word', () => {
  // The tooltip used to append `account.status`, so a user hovering a limited
  // account read the word "capped" — an internal enum, not the pool's own
  // sentence about it (the same label the switcher rows already show).
  const capped = render({
    account: account({
      status: 'capped',
      availabilityLabel: 'Limit reached (resets in 2h)',
    }),
  })
  expect(capped).toContain('Active account: hiby · Limit reached (resets in 2h)')
  expect(capped).not.toContain('· capped')
  expect(capped).not.toContain('text-tone-warn')
  const dead = render({
    account: account({ status: 'dead', availabilityLabel: 'Needs re-login' }),
  })
  expect(dead).toContain('Active account: hiby · Needs re-login')
  expect(dead).not.toContain('· dead')
  expect(dead).not.toContain('text-tone-danger')
})

test('no account chip when there is no active account (cold start, never a stub)', () => {
  const html = render({ account: null })
  expect(html).not.toContain('Active account:')
})

test('an account with a null alias renders no alias chip (honest omission)', () => {
  const html = render({ account: account({ alias: null }) })
  expect(html).not.toContain('Active account:')
})

test('an Anthropic-routed session renders its Claude account instead of a Codex account', () => {
  const html = render({
    account: null,
    anthropicAccount: anthropicAccount(),
  })
  expect(html).toContain('claude-main')
  // A named state, not the raw `healthy`/`dead` enum the wire carries.
  expect(html).toContain('Active account: claude-main · Ready')
  expect(html).not.toContain('· healthy')
  expect(html).not.toContain('Active account: hiby')

  const dead = render({
    account: null,
    anthropicAccount: anthropicAccount({ status: 'dead' }),
  })
  expect(dead).toContain('Active account: claude-main · Needs re-login')
  expect(dead).not.toContain('· dead')
})

test('the permission MODE chip is always present (shows the real mode label)', () => {
  // The engine `default` mode is shown as "Ask" (the prototype label), not "Default".
  const html = render({ permissionContext: permissionContext({ mode: 'default' }) })
  expect(html).toContain('Ask')
  expect(html).not.toContain('Default')
  const plan = render({ permissionContext: permissionContext({ mode: 'plan' }) })
  expect(plan).toContain('Plan')
})

test('the context donut appears only when a real ContextUsage is present', () => {
  const withUsage = render({ contextUsage: USAGE })
  expect(withUsage).toContain('Context 21% used')
  const withoutUsage = render({ contextUsage: null })
  expect(withoutUsage).not.toContain('Context 21% used')
  expect(withoutUsage).not.toContain('% used')
})

test('the MODEL chip shows the resolved session model, never a fabricated label', () => {
  const withModel = render({ model: 'gpt-5.6-terra' })
  expect(withModel).toContain('gpt-5.6-terra')
  expect(withModel).toContain('Model: gpt-5.6-terra')

  // Absent before the snapshot arrives (null); never the prototype's mock literal.
  const cold = render({ model: null })
  expect(cold).not.toContain('Model:')
  expect(cold).not.toContain('GPT-5.4')
})

test('the REASONING chip shows the real effort tier, Title-cased, only when set', () => {
  const withEffort = render({ reasoningEffort: 'high' })
  expect(withEffort).toContain('High')
  expect(withEffort).toContain('Reasoning effort: High')

  // null = running at the provider default → no chip, not a fabricated "High".
  const noEffort = render({ reasoningEffort: null })
  expect(noEffort).not.toContain('Reasoning effort:')
})

test('effort labels match cat-code — xhigh renders "Extra high", not "Xhigh"', () => {
  const html = render({ reasoningEffort: 'xhigh' })
  expect(html).toContain('Extra high')
  expect(html).not.toContain('Xhigh')
})

test('P4-24c — with runControls + handlers, the MODEL face becomes an interactive picker', () => {
  const html = render({
    model: 'gpt-5.6-terra',
    // Only the model face is interactive here (effort unsupported, fast off/unsupported),
    // so exactly TWO menu triggers render: the permission-mode chip + the model chip.
    runControls: runControls({
      effort: { supported: false, current: null, selected: null },
      fast: { supportedByModel: false },
    }),
    onSetModel: () => {},
  })
  expect(html).toContain('GPT-5.6 Terra')
  expect(html).toContain('Model: GPT-5.6 Terra')
  expect(countOccurrences(html, 'aria-haspopup="menu"')).toBe(1)
})

/**
 * The bug: picking "Haiku 4.5" left the face reading `claude-haiku-4-5-20251001`.
 * `model.current` is what the engine RESOLVES the selection to, and the picker
 * offers Haiku under the family alias `haiku`, so neither the raw current nor a
 * row lookup by `selected` would print the name the user just clicked. The face
 * reads the engine's own display name for the resolved model instead.
 */
test('the MODEL face shows the engine display name, never the resolved model id', () => {
  const html = render({
    runControls: runControls({
      model: {
        current: 'claude-haiku-4-5-20251001',
        currentLabel: 'Haiku 4.5',
        contextWindow: 200_000,
        selected: 'haiku',
        provider: 'anthropic',
        options: [
          {
            value: 'haiku',
            label: 'Haiku 4.5',
            provider: 'anthropic',
            effortOptions: [],
          },
        ],
      },
    }),
    onSetModel: () => {},
  })
  expect(html).toContain('Haiku 4.5')
  expect(html).toContain('Model: Haiku 4.5')
  expect(html).not.toContain('claude-haiku-4-5-20251001')
})

/**
 * A model the engine has no marketing name for (a custom model, a Foundry
 * deployment id) still has to say WHAT is running, so the id is the fallback.
 * Blanking the face would be a worse answer than the id the operator objected to.
 */
test('a model with no engine display name falls back to its id, not to nothing', () => {
  const html = render({
    runControls: runControls({
      model: {
        current: 'my-foundry-deployment',
        currentLabel: null,
        contextWindow: null,
        selected: 'my-foundry-deployment',
        options: [
          {
            value: 'my-foundry-deployment',
            label: 'Custom',
            provider: 'foundry',
            effortOptions: [],
          },
        ],
      },
    }),
    onSetModel: () => {},
  })
  expect(html).toContain('Model: my-foundry-deployment')
})

test('P4-24c — the REASONING picker offers Auto even when no explicit tier is set', () => {
  const html = render({
    reasoningEffort: null,
    runControls: runControls({
      effort: { supported: true, current: null, selected: null },
    }),
    onSetEffort: () => {},
  })
  // Static path would omit the reasoning face when the tier is null; the interactive
  // picker shows the "Auto" face so the user can still pick a tier.
  expect(html).toContain('Auto')
  expect(html).toContain('Reasoning effort: Auto')
})

test('P4-24c — reasoning shows the effective tier while preserving Auto selection', () => {
  const html = render({
    reasoningEffort: null,
    runControls: runControls({
      effort: { supported: true, current: 'medium', selected: null },
    }),
    onSetEffort: () => {},
  })
  expect(html).toContain('Medium (Auto)')
  expect(html).toContain('Reasoning effort: Medium (Auto)')
})

test('the merged closed control conveys fast off without a separate toolbar face', () => {
  const html = render({
    runControls: runControls({ fast: { active: false, supportedByModel: true, available: true } }),
    onSetFast: () => {},
  })
  expect(html).toContain('Fast mode off')
  expect(html).toContain('data-composer-face="run-controls"')
  expect(html).not.toContain('data-composer-face="fast"')
  expect(html).not.toContain('text-tone-warn')
})

test('the merged closed control shows the fast glyph only when supported and on', () => {
  const on = render({
    runControls: runControls({ fast: { active: true, supportedByModel: true, available: true } }),
    onSetFast: () => {},
  })
  expect(on).toContain('Fast mode on')
  expect(on).toContain('text-tone-warn')
  expect(on).toContain('<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"')
  const unsupported = render({
    runControls: runControls({ fast: { active: false, supportedByModel: false } }),
    onSetFast: () => {},
  })
  expect(unsupported).not.toContain('text-tone-warn')
})

test('closed run composition omits visible Auto mode, separators, and unsupported stale effort', () => {
  const html = render({
    permissionContext: permissionContext({ mode: 'auto' }),
    reasoningEffort: 'high',
    runControls: runControls({ effort: { supported: false, options: [] } }),
    onSetModel: () => {},
  })
  const face = html.match(/<button[^>]*data-composer-face="run-controls"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
  expect(face).toContain('Permission mode: Auto')
  expect(face).not.toContain('Reasoning effort:')
  expect(face.replace(/<[^>]*>/g, '')).not.toContain('Auto')
  expect(face).not.toContain('border-l')
  expect(face).not.toContain('role="separator"')
  expect(face).toContain('composer-provider-logo composer-provider-openai')
  expect(face).toContain('text-[12.5px]')
  expect(face).toContain('font-medium')
})

test('a detached retained snapshot preserves effective Auto effort and provider without a trigger', () => {
  const html = render({
    permissionContext: null,
    runControls: null,
    readOnlyRunControls: runControls({
      model: { provider: 'anthropic', current: 'opus', currentLabel: 'Opus', selected: 'opus' },
      effort: { current: 'medium', selected: null },
    }),
  })
  expect(html).toContain('Model: Opus, Reasoning effort: Medium (Auto)')
  expect(html).toContain('composer-provider-logo composer-provider-anthropic')
  expect(html).not.toContain('data-composer-face="run-controls"')
  expect(html).not.toContain('aria-haspopup="menu"')
})

test('P4-24c — without runControls, the faces stay the P4-24 read-only static faces', () => {
  const html = render({ model: 'gpt-5.6-terra', reasoningEffort: 'high', fastMode: true })
  // The read-only fast face title (static), not the interactive toggle title.
  expect(html).toContain('Fast mode on')
  expect(html).not.toContain('Enable fast mode')
  // A permission context without live run controls cannot arm the composition.
  expect(countOccurrences(html, 'aria-haspopup="menu"')).toBe(0)
  expect(html).not.toContain('data-composer-face="run-controls"')
  expect(countOccurrences(html, 'composer-run-face')).toBe(1)
})

// ── Profile account-switcher popover (the prototype's `AccountChip`) ──────────

test('with a switch handler, the account face becomes an interactive menu trigger', () => {
  // Read-only (no handler) → a <span> face, no menu trigger (existing tests). WITH
  // onSwitchAccount → the face is a <button aria-haspopup="menu"> that opens the
  // switcher. Without live run controls it is the only menu trigger.
  const readOnly = render({ account: account({ alias: 'hiby' }) })
  expect(countOccurrences(readOnly, 'aria-haspopup="menu"')).toBe(0)

  const interactive = render({
    account: account({ alias: 'hiby' }),
    onSwitchAccount: () => {},
  })
  expect(countOccurrences(interactive, 'aria-haspopup="menu"')).toBe(1)
  // Same alias + title contract as the read-only face (real status on the title).
  expect(interactive).toContain('hiby')
  expect(interactive).toContain('Active account: hiby · Available')
})

test('opening the account chip requests one global pool refresh, not closing it', () => {
  let refreshes = 0
  const requestRefresh = () => {
    refreshes++
  }

  expect(toggleAccountChip(false, requestRefresh)).toBe(true)
  expect(refreshes).toBe(1)
  expect(toggleAccountChip(true, requestRefresh)).toBe(false)
  expect(refreshes).toBe(1)
})

function pool(): AccountStatus[] {
  return [
    account({ id: 'a-hiby', alias: 'hiby', isDefault: true, switchable: false, usagePrimary: 10, usageWeekly: 20 }),
    account({ id: 'a-yox', alias: 'yoxrent', isDefault: false, switchable: true, usagePrimary: 55, usageWeekly: 40 }),
    account({
      id: 'a-cap',
      alias: 'oldcap',
      status: 'capped',
      availabilityLabel: 'Limit reached (resets in 2h)',
      isDefault: false,
      switchable: false,
      usageResetAt: null,
    }),
  ]
}

test('both account pools show usage, with cross-provider switching locked by default', () => {
  const rows = pool()
  const claude = [
    anthropicAccount({ usageFiveHour: 35, usageWeekly: 18 }),
    anthropicAccount({ id: 'claude-alt', alias: null, email: 'alt@example.com', isDefault: false, usageFiveHour: 4, usageWeekly: 9 }),
    anthropicAccount({ id: 'claude-stale', alias: 'stale', isDefault: false, loginStale: true }),
    anthropicAccount({ id: 'claude-dead', alias: 'dead', isDefault: false, status: 'dead' }),
    anthropicAccount({ id: 'claude-capped', alias: 'capped', isDefault: false, usageFiveHour: 100, usageFiveHourResetAt: 1 }),
  ]
  const codexHtml = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} anthropicPool={claude} onSwitch={() => {}} />,
  )
  expect(codexHtml.indexOf('Codex<')).toBeLessThan(codexHtml.indexOf('Anthropic<'))
  expect(codexHtml).toContain('35%')
  expect(codexHtml).toContain('18%')
  expect(codexHtml).toContain('4%')
  expect(codexHtml).not.toContain('>stale<')
  expect(codexHtml).toContain('Sign-in is no longer valid. Sign in again.')
  expect(codexHtml).not.toContain('subscription expired')
  expect(codexHtml).toContain('Capped')
  expect(codexHtml).toContain('· ↺ now')
  expect(codexHtml).toContain('border-l-text-faint')
  expect(countOccurrences(codexHtml, 'rounded-full bg-accent')).toBe(1)
  expect(countOccurrences(codexHtml, 'aria-current="true"')).toBe(1)
  expect(codexHtml).not.toContain('Switch to alt@example.com')

  const claudeHtml = renderToStaticMarkup(
    <AccountSwitcherPanel provider="anthropic" active={claude[0]!} pool={rows} anthropicPool={claude} onSwitch={() => {}} />,
  )
  expect(claudeHtml.indexOf('Anthropic<')).toBeLessThan(claudeHtml.indexOf('Codex<'))
  expect(claudeHtml).toContain('Switch to alt@example.com')
  expect(claudeHtml).not.toContain('Switch to yoxrent')
  expect(claudeHtml).not.toContain('Switch to capped')
  expect(claudeHtml).not.toContain('Switch to dead')
})

test('an unlocked account picker permits healthy destinations in either provider', () => {
  const rows = pool()
  const claude = anthropicAccount({ usageFiveHour: 35, usageWeekly: 18 })
  const codexHtml = renderToStaticMarkup(
    <AccountSwitcherPanel
      active={rows[0]!} pool={rows} anthropicPool={[claude]}
      allowProviderSwitch onSwitch={() => {}}
    />,
  )
  expect(codexHtml).toContain('Switch to claude-main')
  const claudeHtml = renderToStaticMarkup(
    <AccountSwitcherPanel
      provider="anthropic" active={claude} pool={rows} anthropicPool={[claude]}
      allowProviderSwitch onSwitch={() => {}}
    />,
  )
  expect(claudeHtml).toContain('Switch to hiby')
  expect(claudeHtml).toContain('Switch to yoxrent')
  expect(claudeHtml).not.toContain('Switch to oldcap')
})

test('Claude faces share the account trigger and retain a health dot when read-only', () => {
  const claude = anthropicAccount({ alias: null, usageWeekly: 100 })
  const detached = render({ anthropicAccount: claude })
  expect(detached).toContain('Active account: user@example.com · Capped')
  expect(detached).toContain('bg-tone-warn')
  expect(detached).not.toContain('data-composer-face="account"')
  const interactive = render({ anthropicAccount: claude, onSwitchAccount: () => {} })
  expect(interactive).toContain('data-composer-face="account"')
  expect(interactive).toContain('aria-haspopup="menu"')
})

test('Claude row switching and stale filtering preserve only usable switch targets', () => {
  const alternate = anthropicAccount({ id: 'alt', isDefault: false })
  expect(canSwitchAnthropicAccount(alternate, 'main')).toBe(true)
  for (const row of [
    { ...alternate, status: 'dead' as const },
    { ...alternate, loginStale: true },
    { ...alternate, usageFiveHour: 100 },
    { ...alternate, usageWeekly: 100 },
  ]) {
    expect(canSwitchAnthropicAccount(row, 'main')).toBe(false)
  }
  expect(canSwitchAnthropicAccount(alternate, 'alt')).toBe(false)
  const stale = { ...alternate, loginStale: true }
  expect(listComposerAnthropicAccounts([stale])).toEqual([])
  expect(listComposerAnthropicAccounts([stale], 'alt')).toEqual([stale])
  expect(listComposerAnthropicAccounts([{ ...stale, isDefault: true }])).toHaveLength(1)
})

test('AccountSwitcherPanel lists the real pool under the column headers, with no title row', () => {
  const rows = pool()
  const html = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} />,
  )
  expect(html).toContain('hiby')
  expect(html).toContain('yoxrent')
  expect(html).toContain('oldcap')
  // The panel opens straight on the column headers; the old title row (an
  // "Accounts" label plus an "N/M healthy" tally) is gone.
  expect(html).not.toContain('healthy')
  expect(html).toContain('Codex<')
  expect(html).toContain('5h<')
  expect(html).toContain('Weekly<')
})

test('AccountSwitcherPanel: a free account shows its plan and long limit instead of a blank row', () => {
  const [row] = pool()
  const free = { ...row!, planType: 'free', usagePrimary: 1, usageWeekly: 0, usageResetAt: 4_000_000_000,
    usagePrimaryWindowSeconds: 2_592_000, usageSecondaryWindowSeconds: null }
  const html = renderToStaticMarkup(<AccountSwitcherPanel active={free} pool={[free]} onSwitch={() => {}} />)
  expect(html).toContain('Free plan')
  expect(html).toContain('1%')
})

test('AccountSwitcherPanel: only a switchable non-active row is an enabled switch target', () => {
  const rows = pool()
  const html = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} />,
  )
  // The one switchable non-active row carries the switch affordance...
  expect(html).toContain('Switch to yoxrent')
  // ...and the active row + the capped row are BOTH unavailable as a switch
  // target (ACCT-6: aria-disabled, not native `disabled` — they stay in the
  // tab order so a keyboard user can still perceive their state).
  expect(countOccurrences(html, 'aria-disabled="true"')).toBe(2)
  expect(countOccurrences(html, 'aria-disabled="false"')).toBe(1)
  expect(html).not.toContain('disabled=""')
  expect(html).not.toContain('Switch to hiby')
  expect(html).not.toContain('Switch to oldcap')
})

test('AccountSwitcherPanel: a capped account shows its real availability label, not a hardcoded "Capped" (ACCT-1)', () => {
  const rows = pool()
  const html = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} />,
  )
  expect(html).toContain('Limit reached (resets in 2h)')
  expect(html).not.toContain('>Capped<')
  // Only the capped row implies reset timing (the "· ↺" suffix).
  expect(html).toContain('· ↺ soon')
  // Healthy rows show real used-percent (10% / 20% for the active account).
  expect(html).toContain('10%')
  expect(html).toContain('20%')
})

test('AccountSwitcherPanel: weekly-only account (like main) expands the weekly bar across the full slot', () => {
  const rows = [
    account({
      id: 'a-main',
      alias: 'main',
      isDefault: true,
      switchable: false,
      usagePrimary: 73,
      usagePrimaryWindowSeconds: 604_800,
      usageWeekly: null,
      usageSecondaryWindowSeconds: null,
    }),
  ]
  const html = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} />,
  )
  expect(html).toContain('73%')
  expect(html).not.toContain('0%')
  // Expanded weekly bar spans full slot width (156px) in the button row
  expect(html).toContain('class="flex items-center gap-1.5 w-[156px]"')
})

test('AccountSwitcherPanel: five-hour-only account expands across the full slot', () => {
  const rows = [
    account({
      id: 'a-five',
      alias: 'five-only',
      isDefault: true,
      switchable: false,
      usagePrimary: 45,
      usagePrimaryWindowSeconds: 18_000,
      usageWeekly: null,
      usageSecondaryWindowSeconds: null,
    }),
  ]
  const html = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} />,
  )
  expect(html).toContain('45%')
  expect(html).toContain('class="flex items-center gap-1.5 w-[156px]"')
})

test('AccountSwitcherPanel: dual-window account renders both 72px bars', () => {
  const rows = [
    account({
      id: 'a-dual',
      alias: 'bluesky',
      isDefault: false,
      switchable: true,
      usagePrimary: 100,
      usagePrimaryWindowSeconds: 18_000,
      usageWeekly: 55,
      usageSecondaryWindowSeconds: 604_800,
    }),
  ]
  const html = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} />,
  )
  expect(html).toContain('100%')
  expect(html).toContain('55%')
  expect(html).toContain('w-[72px]')
})

test('AccountSwitcherPanel: genuine 0% usage renders as 0%', () => {
  const rows = [
    account({
      id: 'a-zero',
      alias: 'fresh',
      isDefault: true,
      switchable: false,
      usagePrimary: 0,
      usagePrimaryWindowSeconds: 18_000,
      usageWeekly: null,
      usageSecondaryWindowSeconds: null,
    }),
  ]
  const html = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} />,
  )
  expect(html).toContain('0%')
})

test('AccountSwitcherPanel: dead and quarantined rows show their real label, never "Capped" (ACCT-1)', () => {
  const rows = [
    account({
      id: 'a-dead',
      alias: 'deadacct',
      status: 'dead',
      availabilityLabel: 'Needs re-login',
      switchable: false,
      usageResetAt: null,
    }),
    account({
      id: 'a-quarantined',
      alias: 'quaracct',
      status: 'quarantined',
      availabilityLabel: 'Connection issue (retrying)',
      switchable: false,
      usageResetAt: null,
    }),
  ]
  const html = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} />,
  )
  expect(html).toContain('Needs re-login')
  expect(html).toContain('Connection issue (retrying)')
  expect(html).not.toContain('>Capped<')
  // Neither dead nor quarantined implies a reset timer.
  expect(html).not.toContain('↺')
})

test('AccountSwitcherPanel: clicking a switchable row invokes onSwitch with its real id (ACCT-9)', () => {
  // Exercise the real handlers through the sectioned element tree.
  type ButtonEl = ReactElement<{ onClick?: () => void; children?: ReactNode }>
  type DivEl = ReactElement<{ className?: string; children?: ReactNode }>

  const rows = pool()
  const switched: string[] = []
  const element = AccountSwitcherPanel({
    active: rows[0]!,
    pool: rows,
    onSwitch: id => switched.push(id),
  })
  // Locate the rows container by its own marker className rather than a fixed
  // positional index, so inserting/reordering a sibling element in the panel's
  // JSX can't silently make this grab the wrong node.
  const rowsContainer = (element.props.children as DivEl[]).find(child =>
    child?.props?.className?.includes('max-h-[300px]'),
  )!
  const buttons: ButtonEl[] = []
  function collectButtons(children: ReactNode): void {
    Children.forEach(children, child => {
      if (!isValidElement<{ children?: ReactNode }>(child)) return
      if (child.type === 'button') buttons.push(child as ButtonEl)
      else collectButtons(child.props.children)
    })
  }
  collectButtons(rowsContainer.props.children)

  const yoxRow = buttons.find(b => b.key === 'a-yox')!
  expect(typeof yoxRow.props.onClick).toBe('function')
  yoxRow.props.onClick?.()
  expect(switched).toEqual(['a-yox'])

  // The active row and the unavailable (capped) row are not switch targets —
  // no click handler is attached at all, so a click can never fire onSwitch.
  const activeRow = buttons.find(b => b.key === 'a-hiby')!
  expect(activeRow.props.onClick).toBeUndefined()
  const cappedRow = buttons.find(b => b.key === 'a-cap')!
  expect(cappedRow.props.onClick).toBeUndefined()
})

test('AccountSwitcherPanel: the Manage footer appears only when a handler is wired', () => {
  const rows = pool()
  const withManage = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} onManage={() => {}} />,
  )
  expect(withManage).toContain('Manage accounts →')
  const without = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} />,
  )
  expect(without).not.toContain('Manage accounts →')
})

// ── Context donut usage popover (the prototype's `ContextChip`) ───────────────

test('the context donut is an interactive dialog trigger when usage is present (ACCT-3: informational, not a menu)', () => {
  // Read-only run composition does not become a menu alongside context.
  const html = render({ contextUsage: USAGE })
  expect(countOccurrences(html, 'aria-haspopup="menu"')).toBe(0)
  expect(countOccurrences(html, 'aria-haspopup="dialog"')).toBe(1)
  // The donut visual + its readout survive (real percent, never fabricated).
  expect(html).toContain('Context 21% used')
})

// Plan usage (5h/weekly quota) was dropped from this popover entirely
// (operator call, 2026-08-05): it is about the context WINDOW, not the
// account's rate limits, and the quota is visible elsewhere.
test('ContextUsagePanel never shows Plan usage, only the real Context total', () => {
  const html = renderToStaticMarkup(<ContextUsagePanel usage={USAGE} />)
  expect(html).not.toContain('Plan usage')
  expect(html).not.toContain('5-hour limit')
  expect(html).not.toContain('Weekly · all models')
  expect(html).toContain('Context')
  expect(html).toContain('42k / 200k')
})

test('ContextUsagePanel draws aggregate ring, estimated breakdown and capacity rows', () => {
  const html = renderToStaticMarkup(
    <ContextUsagePanel
      usage={USAGE}
      breakdown={{
        categories: [
          {
            label: 'System prompt',
            tokens: 4_200,
            colorKey: 'promptBorder',
            deferred: false,
          },
          { label: 'Messages', tokens: 21_000, colorKey: 'claude', deferred: false },
          {
            label: 'MCP tools (deferred)',
            tokens: 9_000,
            colorKey: 'inactive',
            deferred: true,
          },
        ],
        usedTokens: 25_200,
        freeTokens: 174_800,
        contextWindow: 200_000,
        model: 'gpt-5.6-luna',
      }}
    />,
  )
  // Headline and ring agree on live usage (42k / 200k = 21%), not the breakdown sum (13%)
  expect(html).toContain('Context')
  expect(html).toContain('42k / 200k')
  expect(countOccurrences(html, '21%')).toBeGreaterThanOrEqual(2)
  expect(html).not.toContain('13%')

  // Aggregate ring (76px circle with stroke-width 6 and neutral background track)
  expect(html).toContain('stroke-width="6"')
  expect(html).toContain('viewBox="0 0 76 76"')

  // Estimated breakdown heading and category items
  expect(html).toContain('Estimated breakdown')
  expect(html).toContain('System prompt')
  expect(html).toContain('Messages')
  expect(html).toContain('4.2k')
  expect(html).toContain('21k')
  expect(html).toContain('bg-[light-dark(#52525b,#a1a1aa)]')
  expect(html).toContain('hover:bg-white/5')

  // Deferred category is omitted
  expect(html).not.toContain('MCP tools (deferred)')

  // Remaining capacity row
  expect(html).toContain('Remaining capacity')
  expect(html).toContain('158k')
})

test('ContextUsagePanel without a breakdown keeps aggregate ring and capacity without categories', () => {
  const html = renderToStaticMarkup(
    <ContextUsagePanel usage={USAGE} breakdown={null} />,
  )
  expect(html).toContain('42k / 200k')
  expect(html).toContain('21%')
  expect(html).toContain('<svg')
  expect(html).toContain('Remaining capacity')
  expect(html).toContain('158k')
  expect(html).not.toContain('Estimated breakdown')
  expect(html).not.toContain('System prompt')
})

/**
 * The Compact row. `onCompact` is absent whenever no engine can take the submit
 * (preview pane, spawning, dead, or a session whose composer gate is not
 * sendable), and the row is then not drawn at all — a permanently dead button on
 * a popover with no room to explain itself is worse than no button.
 */
test('ContextUsagePanel draws the Compact row only when a submit can land', () => {
  const withAction = renderToStaticMarkup(
    <ContextUsagePanel usage={USAGE} onCompact={() => {}} />,
  )
  expect(withAction).toContain('Compact')
  // Accent-tinted and inset in its own footer well, so the panel's one action
  // reads as a button rather than as another row of the readout.
  expect(withAction).toContain('bg-accent/[0.12]')
  expect(withAction).toContain('text-accent')

  const without = renderToStaticMarkup(<ContextUsagePanel usage={USAGE} />)
  expect(without).not.toContain('Compact')
})

/**
 * The action escalates past the pressure threshold, and the two forms are
 * mutually exclusive: an accent button offering the action, or a strip in the
 * pressure tone telling the operator to take it. Two footers at once would give
 * the panel two competing actions.
 */
test('past the pressure threshold the accent button becomes a warning strip', () => {
  const calm = renderToStaticMarkup(
    <ContextUsagePanel usage={USAGE} onCompact={() => {}} />,
  )
  expect(calm).toContain('bg-accent/[0.12]')
  expect(calm).not.toContain('Running low')

  const pressed = renderToStaticMarkup(
    <ContextUsagePanel
      usage={{ usedTokens: 172_000, contextWindow: 200_000, percentUsed: 86 }}
      onCompact={() => {}}
    />,
  )
  expect(pressed).toContain('Running low, compact now')
  expect(pressed).toContain('bg-tone-warn/10')
  expect(pressed).not.toContain('bg-accent/[0.12]')

  // The ladder is `pressureTone`'s, so the strip follows the percent above it all
  // the way to danger rather than stopping at the warn band.
  const critical = renderToStaticMarkup(
    <ContextUsagePanel
      usage={{ usedTokens: 190_000, contextWindow: 200_000, percentUsed: 95 }}
      onCompact={() => {}}
    />,
  )
  expect(critical).toContain('bg-tone-danger/10')
})

// Every user-visible string on this panel, checked against the operator's
// no-em-dash rule for on-screen text (CLAUDE.md §7).
test('the escalated strip states the ask without an em dash', () => {
  const html = renderToStaticMarkup(
    <ContextUsagePanel
      usage={{ usedTokens: 172_000, contextWindow: 200_000, percentUsed: 86 }}
      onCompact={() => {}}
    />,
  )
  expect(html).not.toContain('—')
})

test('a conflicting breakdown snapshot cannot change the headline, ring, or tone', () => {
  // Usage: 518,782 / 980,000 = 53%
  const usage: ContextUsage = {
    usedTokens: 518_782,
    contextWindow: 980_000,
    percentUsed: 53,
  }
  // Breakdown accounts for ~317k tokens (32% of 980k)
  const conflictingBreakdown = {
    categories: [
      { label: 'System prompt', tokens: 17_000, colorKey: 'promptBorder', deferred: false },
      { label: 'Messages', tokens: 300_000, colorKey: 'claude', deferred: false },
    ],
    usedTokens: 317_000,
    freeTokens: 663_000,
    contextWindow: 980_000,
    model: 'gpt-5.6-luna',
  }
  const html = renderToStaticMarkup(
    <ContextUsagePanel usage={usage} breakdown={conflictingBreakdown} />,
  )

  // Headline and donut center both show 53% (never 32%)
  expect(html).toContain('519k / 980k')
  expect(countOccurrences(html, '53%')).toBeGreaterThanOrEqual(2)
  expect(html).not.toContain('32%')
  expect(html).not.toContain('317k')

  // Categories are rendered under Estimated breakdown
  expect(html).toContain('Estimated breakdown')
  expect(html).toContain('300k')
  expect(html).toContain('17k')

  // Remaining capacity row reflects reported window - reported usage (980k - 519k = 461k)
  expect(html).toContain('Remaining capacity')
  expect(html).toContain('461k')
})

test('ContextUsagePanel displays auto-compact capacity rows when autoCompact is configured', () => {
  const usage: ContextUsage = {
    usedTokens: 100_000,
    contextWindow: 200_000,
    percentUsed: 50,
  }
  const autoCompact = {
    enabled: true,
    threshold: 160_000,
    warningThreshold: 140_000,
  }
  const html = renderToStaticMarkup(
    <ContextUsagePanel
      usage={usage}
      autoCompact={autoCompact}
      liveContextWindow={200_000}
    />,
  )
  expect(html).toContain('Free before auto-compact')
  expect(html).toContain('60k')
  expect(html).toContain('Reserved remaining')
  expect(html).toContain('40k')
})

// The footer well already pads the panel's bottom edge; a body padding underneath
// the last row would stack with it and float `Free` clear of the seam.
test('the breakdown sits directly on the footer seam, with no padding between', () => {
  const withFooter = renderToStaticMarkup(
    <ContextUsagePanel usage={USAGE} onCompact={() => {}} />,
  )
  expect(withFooter).not.toContain('pb-3.5')

  // With no footer there is no well to borrow padding from, so the body keeps its own.
  const alone = renderToStaticMarkup(<ContextUsagePanel usage={USAGE} />)
  expect(alone).toContain('pb-3.5')
})

// The breakdown is a separate seam that may never arrive; the aggregate percent
// alone is already reason enough to compact, so the row must not ride on it.
test('the Compact row survives a session with no breakdown snapshot yet', () => {
  const html = renderToStaticMarkup(
    <ContextUsagePanel usage={USAGE} breakdown={null} onCompact={() => {}} />,
  )
  expect(html).toContain('Compact')
  expect(html).not.toContain('System prompt')
})

/**
 * The Context readout's formatter deviates from the prototype's k-only `fmt`
 * (Surfaces.jsx:475), which renders a 1M window as "1000k". Claude 5 sessions
 * carry a 1M window, so they hit that on sight. The sub-million rows here are the
 * prototype's original behavior and must stay byte-for-byte: this table exists so a
 * later edit cannot regress them while adjusting the millions tier.
 *
 * `fmtTokens` is module-private, so drive it through the rendered panel — both
 * halves of `{used} / {window}` go through it, so one row exercises both call sites.
 */
test('the Context readout compacts millions ("1M") without changing sub-million formatting', () => {
  const rows: [number, string][] = [
    [1_000_000, '1M'],
    [1_500_000, '1.5M'],
    [2_000_000, '2M'],
    [999_999, '1000k'],
    [372_000, '372k'],
    [42_000, '42k'],
    [1_500, '1.5k'],
    [999, '999'],
  ]
  for (const [tokens, expected] of rows) {
    const html = renderToStaticMarkup(
      <ContextUsagePanel
        usage={{ usedTokens: tokens, contextWindow: tokens, percentUsed: 100 }}
      />,
    )
    expect(html).toContain(`${expected} / ${expected}`)
  }
})

test('the attach button reflects the image-picker disabled gate', () => {
  const enabled = render({ attachDisabled: false })
  expect(enabled).toContain('aria-label="Add attachment"')
  expect(enabled).not.toContain('disabled=""')
  const disabled = render({ attachDisabled: true })
  expect(disabled).toContain('disabled=""')
})

// ── Feature #4: keyboard entry + roving faces ─────────────────────────────────
// Static-markup only (this package has no keydown-simulation harness): assert the
// faces are focusable with correct roles + roving tabindex. Live keyboard behavior
// (arrow roving, ArrowDown-to-open, Escape-to-composer, the App.tsx entry points)
// is operator-GUI verified — SSR cannot fire a keydown.

test('the action bar is an ARIA toolbar (keyboard-navigable face group)', () => {
  const html = render()
  expect(html).toContain('role="toolbar"')
  expect(html).toContain('aria-label="Composer actions"')
  expect(html).toContain('aria-orientation="horizontal"')
})

test('roving tabindex: the first face (attach) is the single tab stop; others are -1', () => {
  // A live snapshot arms the run controls beside attach.
  const html = render({ runControls: runControls() })
  // The attach glyph is always first and rests as the toolbar's single tab stop.
  expect(html).toContain('data-composer-face="attach" tabindex="0"')
  // Every other face is out of the tab order (-1); reached with the arrow keys.
  expect(html).toContain('data-composer-face="run-controls" tabindex="-1"')
  // Exactly one tab stop across the whole bar (the roving invariant).
  expect(countOccurrences(html, 'tabindex="0"')).toBe(1)
})

test('every interactive face carries a data-composer-face marker for roving + entry', () => {
  // Run settings share a single face, independent of account and context.
  const html = render({
    model: 'gpt-5.6-terra',
    runControls: runControls(),
    onSetModel: () => {},
    onSetEffort: () => {},
    onSetFast: () => {},
    account: account({ alias: 'hiby' }),
    onSwitchAccount: () => {},
    contextUsage: USAGE,
  })
  for (const id of [
    'attach',
    'run-controls',
    'account',
    'context',
  ]) {
    expect(html).toContain(`data-composer-face="${id}"`)
  }
  // Still exactly one tab stop (attach); the other three faces are all -1.
  expect(html).toContain('data-composer-face="attach" tabindex="0"')
  expect(countOccurrences(html, 'tabindex="0"')).toBe(1)
  expect(countOccurrences(html, 'tabindex="-1"')).toBe(3)
})

test('read-only faces (no handlers) are not roving triggers', () => {
  // Without an engine snapshot or live permission context only attach roves.
  const html = render({ model: 'gpt-5.6-terra', reasoningEffort: 'high', permissionContext: null })
  expect(countOccurrences(html, 'data-composer-face')).toBe(1)
  expect(html).toContain('data-composer-face="attach"')
  expect(html).not.toContain('data-composer-face="run-controls"')
  expect(html).not.toContain('data-composer-face="model"')
  expect(html).not.toContain('data-composer-face="effort"')
})

// ── Feature #13: in-panel arrow roving inside the popovers ────────────────────
// The pure roving math (wrap-around, Home/End, non-roving-key fall-through) is
// unit-tested in composerPopover.test.ts. Here we prove the shared handler is
// actually WIRED onto a real menu panel — the account switcher is the one open
// panel reachable without a DOM (AccountSwitcherPanel is exported + pure). The
// Model / Reasoning / Permission-mode panels only mount on client open-state, so
// their identical `onKeyDown={handleMenuRovingKeyDown}` wiring + the live key
// behaviour of ALL four are operator-GUI owed (SSR cannot fire a keydown).

test('AccountSwitcherPanel wires the shared in-panel roving handler onto its menu (Feature #13)', () => {
  const rows = pool()
  const element = AccountSwitcherPanel({ active: rows[0]!, pool: rows, onSwitch: () => {} })
  expect(element.props.role).toBe('menu')
  expect(element.props.onKeyDown).toBe(handleMenuRovingKeyDown)
})

test('AccountSwitcherPanel rows carry no native `disabled`, so roving includes the aria-disabled active/capped rows (ACCT-6)', () => {
  // The roving selector excludes only natively `disabled` items; aria-disabled
  // rows stay focusable landing spots. Proven here by the absence of any native
  // `disabled=""` on the account rows (they are aria-disabled instead).
  const rows = pool()
  const html = renderToStaticMarkup(
    <AccountSwitcherPanel active={rows[0]!} pool={rows} onSwitch={() => {}} />,
  )
  expect(html).not.toContain('disabled=""')
  expect(countOccurrences(html, 'aria-disabled="true"')).toBe(2)
})

test('context pressure restores the threshold warning with auto-compact-specific guidance', () => {
  const usage = { usedTokens: 175_000, contextWindow: 200_000, percentUsed: 88 }
  const autoCompact = { threshold: 187_000, warningThreshold: 167_000 }
  const enabled = render({
    contextUsage: usage,
    runControls: runControls({ autoCompact: { ...autoCompact, enabled: true } }),
  })
  expect(enabled).toContain('Context 88% used')
  expect(enabled).toContain('data-composer-face="token-warning"')
  expect(enabled).toContain('aria-label="6% until auto-compact"')

  const disabled = render({
    contextUsage: usage,
    runControls: runControls({ autoCompact: { ...autoCompact, enabled: false } }),
  })
  expect(disabled).toContain('aria-label="Context low, 6% remaining"')

  const belowThreshold = render({
    contextUsage: { ...usage, usedTokens: 166_999 },
    runControls: runControls({ autoCompact: { ...autoCompact, enabled: false } }),
  })
  expect(belowThreshold).not.toContain('data-composer-face="token-warning"')
})

test('cache state never adds an expiry warning to the composer', () => {
  const now = Date.now()
  for (const cacheExpired of [true, false, null, undefined]) {
    for (const cacheExpiresAt of [now - 1, now + 60_000, undefined]) {
      const html = render({
        account: account(),
        runControls: { ...runControls(), cacheExpired, cacheExpiresAt },
        contextUsage: USAGE,
      })
      expect(html).not.toContain('Estimated cache expiry passed')
      expect(html).not.toContain('composer-cache')
      expect(html).toContain('Active account:')
      expect(html).toContain('Context 21% used')
    }
  }
  expect(render({ runControls: null })).not.toContain('Estimated cache expiry passed')
})

/* --------------------------------------------------------------------- *
 * a session whose engine went away (disconnect / park / crash)
 * --------------------------------------------------------------------- *
 *
 * The bug this pins: the rail read ONE seam for both "what is this session" and
 * "may I change it", so losing the process blanked the model, effort, fast,
 * account and mode faces at once. The pane now passes the last-known values as
 * the read-only props while `runControls`/`permissionContext` stay null, and
 * these assert what that actually renders.
 */

function renderDetached(props: Partial<Parameters<typeof ComposerActionsBar>[0]> = {}) {
  return render({
    // No engine: neither seam that arms a control is present.
    runControls: null,
    permissionContext: null,
    onSwitchAccount: undefined,
    // What the session last reported, which none of the above changes.
    model: 'gpt-5.6-sol',
    reasoningEffort: 'high',
    fastMode: true,
    permissionModeReadOnly: 'auto',
    account: account({ alias: 'hiby' }),
    contextUsage: { usedTokens: 143_841, contextWindow: 372_000, percentUsed: 39 },
    ...props,
  })
}

test('a detached session still names its model, effort, mode, fast and account', () => {
  const html = renderDetached()
  expect(html).toContain('gpt-5.6-sol')
  expect(html).toContain('Model: gpt-5.6-sol')
  expect(html).toContain('Reasoning effort: High')
  expect(html).toContain('Permission mode: Auto')
  expect(html).toContain('Active account: hiby · Available')
  // The context donut keeps the session's EXACT window, not the 200k default.
  expect(html).toContain('Context 39% used')
})

test('none of those faces is a control while there is no engine to take the verb', () => {
  const html = renderDetached()
  // A picker announces itself with aria-haspopup; the read-only faces are spans.
  expect(html).not.toContain('aria-label="Model"')
  expect(html).not.toContain('aria-label="Reasoning effort"')
  expect(html).not.toContain('data-composer-face="run-controls"')
  expect(countOccurrences(html, 'aria-haspopup="menu"')).toBe(0)
  // The donut is the one face that stays clickable without an engine: it opens a
  // read-only popover, and its recompute is gated by the pane, not by this bar.
  expect(html).toContain('aria-haspopup="dialog"')
})

test('a face whose value was never reported still renders nothing', () => {
  // Retaining the last snapshot must not become "invent a value": a session that
  // never reported an effort (an Anthropic run) shows no effort face at all.
  const html = renderDetached({ reasoningEffort: null, fastMode: null })
  expect(html).not.toContain('Reasoning effort')
  expect(html).toContain('gpt-5.6-sol')
})

test('the fast face survives a park with fast mode OFF, and says so', () => {
  // A known off value remains accessible without drawing an off-state glyph.
  const off = renderDetached({ fastMode: false })
  expect(off).toContain('Fast mode off')
  const on = renderDetached({ fastMode: true })
  expect(on).toContain('Fast mode on')
  const unknown = renderDetached({ fastMode: null })
  expect(unknown).not.toContain('Fast mode')
})

test('the detached account face keeps its status dot', () => {
  // Operator report (2026-08-09): the dot disappeared on park. The alias text is
  // deliberately never health-tinted, so the dot is the only thing carrying the
  // account's identity-and-health — and a detached pane cannot open the
  // switcher to go looking for it.
  const active = renderDetached({ account: account({ alias: 'hiby', isDefault: true }) })
  // `accent` is the active account's tone (`statusDotTone`), the pink dot the
  // interactive chip shows in the same position.
  expect(active).toContain(toneClasses('accent').dot)
  // A REACHABLE unhealthy state. Production selects the active account only by
  // `isDefault` (`selectActiveAccount`), and `statusDotTone` checks
  // usage-limited BEFORE `isDefault`, so this is the shape a detached pane can
  // actually show. An `isDefault:false` account was the wrong fixture: it can
  // never be the active one, so the assertion proved nothing about production.
  const limited = renderDetached({
    account: account({ alias: 'hiby', isDefault: true, usageLimitReached: true }),
  })
  expect(limited).toContain(toneClasses('warn').dot)
})

/**
 * Finding 8 (2026-08-19 transcript message-visibility review). With no window
 * reported, the donut face withholds its percentage; the popover it opens must
 * not then assert the same percentage two pixels away. Its header falls back to
 * the one number that IS real, the token total.
 */
test('the usage popover withholds the percentage on a fallback window', () => {
  const html = renderToStaticMarkup(
    <ContextUsagePanel usage={{ ...USAGE, windowIsFallback: true }} />,
  )
  expect(html).toContain('Context')
  expect(html).toContain('42k used')
  expect(html).not.toContain('21%')
  expect(html).not.toContain('200k')
})

test('the donut trigger drops the percentage from its label on a fallback window', () => {
  const html = render({ contextUsage: { ...USAGE, windowIsFallback: true } })
  // The donut still renders and still opens the popover.
  expect(countOccurrences(html, 'aria-haspopup="dialog"')).toBe(1)
  expect(html).toContain('aria-label="Open context usage"')
  expect(html).not.toContain('Context 21% used')
})

import { expect, test } from 'bun:test';
import { MAX_USAGE_LABEL_BYTES, MAX_USAGE_RECORD_BYTES, USAGE_PRICING_VERSION } from './usageDashboard.js';
import { parseUsageCollectionLine, parseUsageCollectionResult } from './usageStatsWorker.js';
import { collectRetainedUsage } from '../../src/utils/statsUsage.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const tokens = { fresh: 4, read: 2, write: 1, output: 3 };
const tokenCost = { usd: 0.00006, pricedTokens: 10 };
const timing = { models: { state: 'unavailable', logicalCalls: 0, retriedCalls: 0, streamingAttempts: 0, outcomes: { started: 0, succeeded: 0, failed: 0, cancelled: 0, incomplete: 0 }, responseDuration: { samples: 0, p50Ms: null, p95Ms: null }, firstText: { samples: 0, p50Ms: null, p95Ms: null } }, tools: { state: 'unavailable', outcomes: { started: 0, succeeded: 0, failed: 0, cancelled: 0, incomplete: 0 }, duration: { samples: 0, p50Ms: null, p95Ms: null } } };
const emptyParallel = () => ({ state: 'unavailable', minutes: [0, 0, 0], peak: 0 });
const emptyEffort = () => ({ state: 'unavailable', requests: { low: 0, medium: 0, high: 0, xhigh: 0, max: 0, ultra: 0 }, tokens: { low: 0, medium: 0, high: 0, xhigh: 0, max: 0, ultra: 0 }, unattributedRequests: 0 });
const autoMode = { allTools: { outcomes: { allowed: 0, policy_blocked: 0, review_required: 0, operational_error: 0, cancelled: 0, unknown_outcome: 0, incomplete: 0 }, coverage: { state: 'unavailable', invalidRecords: 0, orphanRecords: 0 } }, commands: { outcomes: { allowed: 0, policy_blocked: 0, review_required: 0, operational_error: 0, cancelled: 0, unknown_outcome: 0, incomplete: 0 }, coverage: { state: 'unavailable', invalidRecords: 0, orphanRecords: 0 } }, buckets: [], routes: [], categories: [] };
function snapshot(label = 'Model'): Record<string, unknown> {
    const usageTokens = { ...tokens };
    const days = Array.from({ length: 30 }, (_, i) => {
        const d = new Date('2026-08-15T00:00:00.000Z');
        d.setUTCDate(d.getUTCDate() + i);
        return { skills: [], integrations: [], tokenSources: { chat: i === 29 ? { ...usageTokens } : { fresh: 0, read: 0, write: 0, output: 0 }, subagents: { fresh: 0, read: 0, write: 0, output: 0 }, compaction: { fresh: 0, read: 0, write: 0, output: 0 } }, date: d.toISOString().slice(0, 10), results: i === 29 ? 2 : 0, errors: i === 29 ? 1 : 0, tools: i === 29 ? [{ id: 'tool-a', requests: 3, results: 2, errors: 1 }] : [], tokens: i === 29 ? { ...usageTokens } : { fresh: 0, read: 0, write: 0, output: 0 }, cacheWriteReporting: i === 29 ? 'reported' : 'unavailable', models: i === 29 ? [{ id: 'model-a', total: 10 }] : [], sessions: i === 29 ? 1 : 0, records: i === 29 ? 1 : 0, requests: i === 29 ? 3 : 0, parallel: emptyParallel(), effort: emptyEffort(), contributors: { state: 'full', omitted: 0, items: i === 29 ? [{ id: 'session-a', engineSessionId: null, project: null, tokens: { ...usageTokens }, requests: 3, results: 2, errors: 1, rank: { tokens: 1, requests: 1, errors: 1 }, tokenCost: { ...tokenCost }, models: [{ id: 'model-a', kind: 'named', label, tokens: { ...usageTokens }, tokenCost: { ...tokenCost } }], modelDetail: { state: 'full', omitted: 0 }, timeline: { state: 'unavailable', omitted: 0, items: [] } }] : [] } };
    });
    const makeRange = (range: '7d' | '30d' | 'all', start: string, ds: unknown[]) => ({ rankedSessions: { state: "truncated", omitted: 1, medianTokens: 10, top10Tokens: 10, items: [] }, skills: [], integrations: [], range, startDate: start, endDateExclusive: '2026-09-14', startInclusive: `${start}T00:00:00.000Z`, endExclusive: '2026-09-14T00:00:00.000Z', tokens: { ...usageTokens }, sessions: 1, records: 1, requests: 3, identifiedRequests: 2, fallbackRequests: 1, activeDays: 1, cachedInputShare: 2 / 7 * 100, cacheWriteReporting: 'reported', days: ds, models: [{ id: 'model-a', kind: 'named', label, tokens: { ...usageTokens }, tokenCost: { ...tokenCost } }], tools: [{ id: 'tool-a', kind: 'named', label: 'Tool', requests: 3, results: 2, errors: 1 }], timing: structuredClone(timing), autoMode: structuredClone(autoMode), parallel: emptyParallel(), effort: emptyEffort(), detail: { state: 'full', omittedModels: 0, omittedTools: 0 } });
    return { version: 2, metricVersion: 1, countingVersion: 23, pricingVersion: USAGE_PRICING_VERSION, snapshotId: 'a'.repeat(64), scope: 'retained-transcripts', timezone: 'UTC', asOf: '2026-09-13T12:00:00.000Z', computedAt: '2026-09-13T12:00:01.000Z', coverage: { state: 'complete', sourcesDiscovered: 1, sourcesRead: 1, parseErrors: 0, oversizedRecords: 0, oversizedToolResults: 0, pendingTailBytes: 0, shortReads: 0, changedSources: 0, readErrors: 0, invalidTimestamps: 0, invalidUsage: 0, invalidTimings: 0, identityConflicts: 0 }, ranges: { '7d': makeRange('7d', '2026-09-07', days.slice(23).map((day, index) => ({ ...day, hours: Array.from({ length: 24 }, (_, hour) => ({ hour, offsetMinutes: 0, startAt: `${day.date}T${String(hour).padStart(2, '0')}:00:00.000Z`, requests: index === 6 && hour === 12 ? 3 : 0, tokens: index === 6 && hour === 12 ? 10 : 0 })) }))), '30d': makeRange('30d', '2026-08-15', days), all: makeRange('all', '2026-09-13', [{ ...days.at(-1), contributors: { state: 'unavailable', omitted: 0, items: [] } }]) } };
}
function usage(over: Record<string, unknown> = {}) { return { type: 'usage', version: 1, snapshot: { ...snapshot(), ...over } }; }
test('period build overview is closed, bounded, dated and reconciled independently of daily build detail', () => {
    const value = usage() as any;
    const range = value.snapshot.ranges['7d'];
    const build = { sha: 'abcdef0', dirty: false, requests: 3, results: 2, errors: 1, firstObservedAt: '2026-09-13T12:00:00.000Z' };
    range.builds = { items: [build] };
    expect(parseUsageCollectionResult(value)).not.toBeNull();
    for (const change of [
        (b: any) => b.source = 'private',
        (b: any) => b.items[0].sha = 'not-a-build',
        (b: any) => b.items[0].dirty = 'yes',
        (b: any) => b.items[0].command = 'private',
        (b: any) => b.items[0].results = 1,
        (b: any) => b.items[0].errors = 3,
        (b: any) => b.items[0].requests = 4,
        (b: any) => b.items[0].firstObservedAt = '2026-09-06T12:00:00.000Z',
        (b: any) => b.items[0].firstObservedAt = '2026-09-13T12:00:01.000Z',
        (b: any) => b.items.push({ ...b.items[0] }),
        (b: any) => b.items = Array.from({ length: 31 }, (_, i) => ({ ...build, sha: i.toString(16).padStart(7, '0') })),
        (b: any) => b.omitted = { count: 1, requests: 1, results: 1, errors: 0 },
        (b: any) => b.omitted = { count: 0, requests: 0, results: 0, errors: 0 },
    ]) {
        const bad = structuredClone(value);
        change(bad.snapshot.ranges['7d'].builds);
        expect(parseUsageCollectionResult(bad)).toBeNull();
    }
    range.builds = { items: [], omitted: { count: 1, requests: 3, results: 2, errors: 1 } };
    expect(parseUsageCollectionResult(value)).not.toBeNull();
    range.builds = { items: [] };
    expect(parseUsageCollectionResult(value)).not.toBeNull();
});
test('tool error categories are optional, closed, bounded and sum to failed calls', () => {
    const value = usage() as any;
    const tool = value.snapshot.ranges['7d'].tools[0];
    expect(parseUsageCollectionResult(value)).not.toBeNull();
    tool.errorCategories = { ambiguity: 1 };
    expect(parseUsageCollectionResult(value)).not.toBeNull();
    tool.patchMechanisms = { 'forward-match': 1, 'hunk-reorder': 1, 'indentation-adjustment': 1 };
    expect(parseUsageCollectionResult(value)).not.toBeNull();
    for (const mechanisms of [{ rawPrefix: 1 }, { 'hunk-reorder': 2 }, { 'hunk-reorder': -1 }, { 'hunk-reorder': 0.5 }, { 'forward-match': 'private' }]) {
        tool.patchMechanisms = mechanisms;
        expect(parseUsageCollectionResult(value)).toBeNull();
    }
    delete tool.patchMechanisms;
    for (const categories of [{ rawError: 1 }, { ambiguity: -1 }, { ambiguity: 0.5 }, { ambiguity: 2 }, {}, { ambiguity: Number.MAX_SAFE_INTEGER, other: 1 }, 'private text']) {
        tool.errorCategories = categories;
        expect(parseUsageCollectionResult(value)).toBeNull();
    }
    value.snapshot.countingVersion = 22;
    delete tool.errorCategories;
    expect(parseUsageCollectionResult(value)).toBeNull();
});
test('patch model dimensions and follow-up states are closed and reconcile counted calls', () => {
    const value = usage() as any;
    const tool = value.snapshot.ranges['7d'].tools[0];
    const model = { id: 'request-model', kind: 'named', label: 'Request model', requests: 3, results: 2, errors: 1 };
    tool.patchModels = [model];
    tool.patchFollowups = { episodes: 1, retryCalls: 1, repeatErrors: 0, states: { 'retry-result-success': 1 } };
    expect(parseUsageCollectionResult(value)).not.toBeNull();
    for (const change of [
        (t: any) => t.patchFollowups.states.rawCommand = 1,
        (t: any) => t.patchFollowups.states = { unresolved: 0 },
        (t: any) => t.patchFollowups.episodes = 2,
        (t: any) => t.patchFollowups.repeatErrors = 2,
        (t: any) => t.patchFollowups.retryCalls = -1,
        (t: any) => t.patchFollowups.source = 'private',
        (t: any) => t.patchModels[0].requests = 2,
        (t: any) => t.patchModels[0].patchModels = [],
        (t: any) => t.patchModels.push({ ...model }),
        (t: any) => t.patchModels = Array.from({ length: 9 }, (_, i) => ({ ...model, id: `model-${i}` })),
    ]) {
        const changed = structuredClone(value);
        change(changed.snapshot.ranges['7d'].tools[0]);
        expect(parseUsageCollectionResult(changed)).toBeNull();
    }
});
test('accepts analytics fields and rejects invalid source, comparison, ranking, skill and integration contracts', async () => {
    const rows = [
        { type: 'assistant', sessionId: 's', uuid: 'old', timestamp: '2026-07-01T00:00:00.000Z', message: { id: 'old', model: 'model', usage: { input_tokens: 1 } } },
        { type: 'assistant', sessionId: 's', uuid: 'prior', timestamp: '2026-09-05T00:00:00.000Z', message: { id: 'prior', model: 'model', usage: { input_tokens: 1 }, content: [{ type: 'tool_use', id: 'prior', name: 'Bash' }] } },
        { type: 'user', sessionId: 's', uuid: 'result', timestamp: '2026-09-05T01:00:00.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'prior', is_error: true }] } },
        { type: 'assistant', sessionId: 's', uuid: 'now', timestamp: '2026-09-13T10:00:00.000Z', message: { id: 'now', model: 'model', usage: { input_tokens: 10 }, content: [{ type: 'tool_use', id: 'skill', name: 'Skill', input: { skill: 'review' } }, ...['WebFetch', 'SendToPeer', 'GenerateImage', 'mcp__cua-driver__click', 'JumpWorkspace', 'ClaudeCli'].map(name => ({ type: 'tool_use', id: name, name }))] } },
    ];
    const actual = await collectRetainedUsage(['/isolated/project/s.jsonl'], '2026-09-13T12:00:00.000Z', {
        timezone: 'UTC',
        readRecords: async (_path, consume) => {
            for (const [offset, value] of rows.entries()) await consume({ value, offset, generation: 'analytics' });
            return { bytesRead: 0, parseErrors: 0, oversizedRecords: 0, oversizedToolResults: 0, pendingTailBytes: 0, shortReads: 0, changedSources: 0 };
        },
    });
    const value = { type: 'usage', version: 1, snapshot: actual };
    expect(parseUsageCollectionResult(value)?.type).toBe('usage');
    expect(actual.ranges['7d'].rankedSessions.items[0]!.firstActiveAt).toBe('2026-09-13T10:00:00.000Z');
    const legacySpan = structuredClone(value);
    for (const range of Object.values(legacySpan.snapshot.ranges)) for (const item of range.rankedSessions.items) delete item.firstActiveAt;
    expect(parseUsageCollectionResult(legacySpan)?.type).toBe('usage');
    expect(actual.ranges['7d'].integrations).toHaveLength(6);
    expect(actual.ranges['7d'].previousPeriod!.modelRequests).toBe(1);
    const zeroModelBaseline = structuredClone(value);
    zeroModelBaseline.snapshot.ranges['7d'].previousPeriod!.modelRequests = 0;
    expect(parseUsageCollectionResult(zeroModelBaseline)?.type).toBe('usage');
    const invalid: ((range: any) => void)[] = [
        range => { delete range.days.at(-1).tokenSources; },
        range => { range.days.at(-1).tokenSources.chat.fresh++; },
        range => { range.days.at(-1).tokenSources.subagents.read = -1; },
        range => { range.days.at(-1).tokenSources.compaction = { fresh: '1', read: 0, write: 0, output: 0 }; },
        range => { range.days.at(-1).tokenSources.extra = {}; },
        range => { delete range.previousPeriod.results; },
        range => { delete range.previousPeriod.modelRequests; },
        range => { range.previousPeriod.modelRequests = -1; },
        range => { range.previousPeriod.modelRequests = 0.5; },
        range => { range.previousPeriod.modelRequests = Number.MAX_SAFE_INTEGER + 1; },
        range => { range.previousPeriod.modelRequests = 1000; },
        range => { range.previousPeriod.results = -1; },
        range => { range.previousPeriod.errors = range.previousPeriod.results + 1; },
        range => { range.previousPeriod.errors = Number.MAX_SAFE_INTEGER + 1; },
        range => { range.rankedSessions.items[0].tokenSources.chat.output++; },
        range => { range.rankedSessions.items[0].tools[0].requests++; },
        range => { range.rankedSessions.items[0].tools[0].input = 'secret'; },
        range => { range.rankedSessions.items[0].days[0].tokens.fresh++; },
        range => { range.rankedSessions.items[0].days[0].requests++; },
        range => { range.rankedSessions.items[0].days[0].results = -1; },
        range => { range.rankedSessions.items[0].days[0].errors = 1; },
        range => { range.rankedSessions.items[0].days[0].date = '2026-01-01'; },
        range => { range.rankedSessions.items[0].dailyDetail = 'invented'; },
        range => { range.rankedSessions.items[0].rank.tokens = 100; },
        range => { range.rankedSessions.items.push(structuredClone(range.rankedSessions.items[0])); },
        range => { range.rankedSessions.omitted = -1; },
        range => { delete range.rankedSessions.medianTokens; },
        range => { range.rankedSessions.medianTokens = null; },
        range => { range.rankedSessions.medianTokens = 0.25; },
        range => { range.rankedSessions.medianTokens = Infinity; },
        range => { range.rankedSessions.medianTokens = 9; },
        range => { range.rankedSessions.top10Tokens = -1; },
        range => { range.rankedSessions.top10Tokens = Number.MAX_SAFE_INTEGER + 1; },
        range => { range.rankedSessions.top10Tokens++; },
        range => { delete range.rankedSessions.items[0].lastActiveAt; },
        range => { range.rankedSessions.items[0].firstActiveAt = 'not-a-date'; },
        range => { range.rankedSessions.items[0].firstActiveAt = '2026-09-06T10:00:00.000Z'; },
        range => { range.rankedSessions.items[0].firstActiveAt = '2026-09-13T11:00:00.000Z'; },
        range => { range.rankedSessions.items[0].firstActiveAt = null; },
        range => { range.rankedSessions.items[0].lastActiveAt = 'not-a-date'; },
        range => { range.rankedSessions.items[0].lastActiveAt = '2026-09-06T10:00:00.000Z'; },
        range => { range.rankedSessions.items[0].lastActiveAt = '2026-09-13T13:00:00.000Z'; },
        range => { range.skills[0].requests = 100; },
        range => { range.skills[0].label = '界'.repeat(54); },
        range => { range.skills[0].args = 'secret'; },
        range => { range.skills[0].label = '../ invalid skill'; },
        range => { range.days.at(-1).skills = []; },
        range => { range.integrations[0].id = 'unapproved'; },
        range => { range.integrations[0].requests = -1; },
        range => { range.integrations[0].label = 'not-a-group'; },
        range => { range.days.at(-1).integrations = []; },
        range => { delete range.integrations; },
    ];
    for (const mutate of invalid) {
        const bad = structuredClone(value);
        mutate(bad.snapshot.ranges['7d']);
        expect(parseUsageCollectionResult(bad)).toBeNull();
    }
});
test('accepts exact half-token session medians and null empty medians with preserved truncated statistics', async () => {
    const snapshot = await collectRetainedUsage(['/isolated/project/s.jsonl'], '2026-09-13T12:00:00.000Z', {
        timezone: 'UTC',
        readRecords: async (_path, consume) => {
            for (let index = 0; index < 2; index++) await consume({
                value: { type: 'assistant', sessionId: `s${index}`, uuid: `row-${index}`, timestamp: '2026-09-13T10:00:00.000Z', message: { id: `api-${index}`, model: 'model', usage: { input_tokens: index + 4 } } },
                offset: index, generation: 'median',
            });
            return { bytesRead: 0, parseErrors: 0, oversizedRecords: 0, oversizedToolResults: 0, pendingTailBytes: 0, shortReads: 0, changedSources: 0 };
        },
    });
    const value = { type: 'usage', version: 1, snapshot };
    expect(snapshot.ranges['7d'].rankedSessions).toMatchObject({ medianTokens: 4.5, top10Tokens: 9 });
    expect(parseUsageCollectionResult(value)?.type).toBe('usage');
    const truncated = structuredClone(value);
    truncated.snapshot.ranges['7d'].rankedSessions.items = [];
    truncated.snapshot.ranges['7d'].rankedSessions.omitted = 2;
    truncated.snapshot.ranges['7d'].rankedSessions.state = 'truncated';
    expect(parseUsageCollectionResult(truncated)?.type).toBe('usage');
    truncated.snapshot.ranges['7d'].rankedSessions.omitted = 100;
    expect(parseUsageCollectionResult(truncated)).toBeNull();
    const empty = await collectRetainedUsage([], '2026-09-13T12:00:00.000Z', { timezone: 'UTC' });
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: empty })?.type).toBe('usage');
    empty.ranges['7d'].rankedSessions.medianTokens = 0;
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: empty })).toBeNull();
});
test('accepts a valid three-range snapshot and JSON line', () => {
    const value = usage();
    expect(parseUsageCollectionResult(value)?.type).toBe('usage');
    expect(parseUsageCollectionLine(JSON.stringify(value))?.type).toBe('usage');
});
test('rejects inconsistent parallel and effort aggregates at the worker boundary', () => {
    const wrongMinutes = snapshot() as any;
    wrongMinutes.ranges['7d'].parallel.minutes[0] = 1;
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: wrongMinutes })).toBeNull();
    const wrongEffort = snapshot() as any;
    wrongEffort.ranges['7d'].days.at(-1).effort.requests.high = 1;
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: wrongEffort })).toBeNull();
    const oversizedSlots = snapshot() as any;
    oversizedSlots.ranges['7d'].days.at(-1).parallel.tenMinutePeaks = Array.from({ length: 157 }, (_, slot) => [slot, 1]);
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: oversizedSlots })).toBeNull();
});
test('bounds new aggregates by recorded days and accepts attributed token deltas without a new request', () => {
    const withAggregate = (parallel: Record<string, unknown>, effort: Record<string, unknown>) => {
        const value = snapshot() as any;
        for (const range of Object.values(value.ranges) as any[]) {
            range.parallel = structuredClone(parallel);
            range.effort = structuredClone(effort);
            range.days.at(-1).parallel = structuredClone(parallel);
            range.days.at(-1).effort = structuredClone(effort);
        }
        return { type: 'usage', version: 1, snapshot: value };
    };
    const tokenOnly = { ...emptyEffort(), state: 'available', tokens: { low: 0, medium: 0, high: 2, xhigh: 0, max: 0, ultra: 0 } };
    expect(parseUsageCollectionResult(withAggregate(emptyParallel(), tokenOnly))?.type).toBe('usage');
    expect(parseUsageCollectionResult(withAggregate({ state: 'available', minutes: [1, 0, 0], peak: 2 }, emptyEffort()))).toBeNull();
    expect(parseUsageCollectionResult(withAggregate({ state: 'available', minutes: [1441, 0, 0], peak: 1 }, emptyEffort()))).toBeNull();
    expect(parseUsageCollectionResult(withAggregate(emptyParallel(), { ...tokenOnly, tokens: { ...tokenOnly.tokens, high: 11 } }))).toBeNull();
});
test('accepts real 22-hour and 26-hour local days', async () => {
    for (const [asOf, date, hours] of [
        ['2026-03-29T12:00:00.000Z', '2026-03-29', 22],
        ['2025-10-26T12:00:00.000Z', '2025-10-26', 26],
    ] as const) {
        const actual = await collectRetainedUsage([], asOf, { timezone: 'Antarctica/Troll' });
        expect(actual.ranges['7d'].days.find(day => day.date === date)?.hours).toHaveLength(hours);
        expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: actual })?.type).toBe('usage');
    }
});
test('keeps a cross-UTC-midnight timeline in its local day', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'usage-local-day-'));
    try {
        const at = '2026-09-13T18:00:00.000Z';
        const rows = [
            { type: 'assistant', sessionId: 's', uuid: 'a', timestamp: at, message: { id: 'a', model: 'm', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [{ type: 'tool_use', id: 't', name: 'Bash' }] } },
            { type: 'system', subtype: 'tool_execution_start', sessionId: 's', uuid: 'start', timestamp: at, schema_version: 1, tool_use_id: 't' },
        ];
        const file = join(directory, 'session.jsonl');
        await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n'));
        const actual = await collectRetainedUsage([file], '2026-09-14T05:00:00.000Z', { timezone: 'Asia/Bangkok' });
        const day = actual.ranges['7d'].days.find(item => item.date === '2026-09-14');
        expect(day?.contributors.items[0]?.timeline.items.some(item => item.startedAt === at)).toBe(true);
        expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: actual })?.type).toBe('usage');
    } finally { await rm(directory, { recursive: true, force: true }); }
});
test('accepts excluded timing records without marking token and tool coverage partial', () => {
    const value = usage();
    (value.snapshot as any).coverage.invalidTimings = 2;
    expect(parseUsageCollectionResult(value)?.type).toBe('usage');
});
test('complete coverage accepts classified oversized tool results and requires their count', () => {
    const value = usage();
    (value.snapshot as any).coverage.oversizedToolResults = 10;
    expect(parseUsageCollectionResult(value)?.type).toBe('usage');
    const legacy = usage();
    delete (legacy.snapshot as any).coverage.oversizedToolResults;
    expect(parseUsageCollectionResult(legacy)).toBeNull();
    const unknown = usage();
    (unknown.snapshot as any).coverage.oversizedRecords = 1;
    expect(parseUsageCollectionResult(unknown)).toBeNull();
});
test('rejects unknown keys, versions, counts, ratios, and grouping collisions', () => {
    const base = usage();
    expect(parseUsageCollectionResult({ ...base, extra: true })).toBeNull();
    expect(parseUsageCollectionResult({ ...base, version: 2 })).toBeNull();
    const badReporting = structuredClone(base) as any;
    badReporting.snapshot.ranges['7d'].cacheWriteReporting = 'guessed';
    expect(parseUsageCollectionResult(badReporting)).toBeNull();
    const contradictoryReporting = structuredClone(base) as any;
    contradictoryReporting.snapshot.ranges['7d'].cacheWriteReporting = 'unreported';
    expect(parseUsageCollectionResult(contradictoryReporting)).toBeNull();
    const badCount = structuredClone(base) as any;
    badCount.snapshot.ranges['7d'].tokens.fresh = -1;
    expect(parseUsageCollectionResult(badCount)).toBeNull();
    const badRatio = structuredClone(base) as any;
    badRatio.snapshot.ranges['30d'].cachedInputShare = 49;
    expect(parseUsageCollectionResult(badRatio)).toBeNull();
    const collision = structuredClone(base) as any;
    collision.snapshot.ranges['7d'].tools.push({ id: 'tool-a', kind: 'other', label: 'Other', requests: 0, results: 0, errors: 0 });
    expect(parseUsageCollectionResult(collision)).toBeNull();
});
test('previous periods require complete coverage and bounded truthful accounting', () => {
    const base = snapshot() as any;
    base.ranges['7d'].previousPeriod = {
        startInclusive: '2026-08-31T00:00:00.000Z', endInclusive: '2026-09-06T12:00:00.000Z',
        tokens: { fresh: 0, read: 0, write: 0, output: 0 }, sessions: 0, records: 0, requests: 0, results: 0, errors: 0, modelRequests: 0, activeDays: 0, cachedInputShare: null, cacheWriteReporting: 'unavailable',
    };
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: base })?.type).toBe('usage');
    const partial = structuredClone(base);
    partial.coverage.state = 'partial'; partial.coverage.parseErrors = 1;
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: partial })).toBeNull();
    const inactive = structuredClone(base);
    inactive.ranges['7d'].previousPeriod.requests = 1;
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: inactive })).toBeNull();
    const overAll = structuredClone(base);
    overAll.ranges['7d'].previousPeriod.tokens.fresh = 5;
    overAll.ranges['7d'].previousPeriod.activeDays = 1;
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: overAll })).toBeNull();
});
test('enforces multibyte label and encoded envelope boundaries', () => {
    const exact = '界'.repeat(Math.floor(MAX_USAGE_RECORD_BYTES / 3));
    expect(new TextEncoder().encode('界'.repeat(53)).byteLength).toBeLessThanOrEqual(MAX_USAGE_LABEL_BYTES);
    const ranges = snapshot().ranges as any;
    expect(parseUsageCollectionResult(usage({ ranges: { ...ranges, '7d': { ...ranges['7d'], models: [{ id: 'model-a', kind: 'named', label: '界'.repeat(53), tokens, tokenCost }], detail: { state: 'full', omittedModels: 0, omittedTools: 0 } } } }))).not.toBeNull();
    const oversized = usage({ snapshotId: 'x'.repeat(64), ranges: { ...ranges, '30d': { ...ranges['30d'], models: [{ id: 'model-a', kind: 'named', label: exact, tokens, tokenCost }] } } });
    expect(parseUsageCollectionResult(oversized)).toBeNull();
});
test('rejects malformed JSON lines and noncanonical dates', () => {
    expect(parseUsageCollectionLine('{')).toBeNull();
    const bad = usage();
    (bad.snapshot as any).asOf = '2026-09-13T12:00:00Z';
    expect(parseUsageCollectionResult(bad)).toBeNull();
    const invalidCalendar = usage();
    (invalidCalendar.snapshot as any).ranges['7d'].days[0].date = '2026-02-31';
    expect(parseUsageCollectionResult(invalidCalendar)).toBeNull();
    const incomplete = usage();
    (incomplete.snapshot as any).coverage.sourcesRead = 0;
    (incomplete.snapshot as any).coverage.state = 'complete';
    expect(parseUsageCollectionResult(incomplete)).toBeNull();
    const wrongRange = usage();
    (wrongRange.snapshot as any).ranges['7d'].range = '30d';
    expect(parseUsageCollectionResult(wrongRange)).toBeNull();
});


test('count policy rejects fractions, nonfinite and unsafe integers', () => {
  for (const count of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const value = usage();
    (value.snapshot as any).coverage.parseErrors = count;
    expect(parseUsageCollectionResult(value)).toBeNull();
  }
});

test('rejects inconsistent hourly cells and impossible tool outcomes', () => {
    for (const mutate of [
        (s: any) => s.ranges['7d'].days.at(-1).hours.pop(),
        (s: any) => s.ranges['7d'].days.at(-1).hours[0].requests = 1,
        (s: any) => { s.ranges['7d'].days.at(-1).hours[12].requests = 0; s.ranges['7d'].days.at(-1).hours[13].requests = 3; },
        (s: any) => s.ranges['7d'].tools[0].errors = 3,
        (s: any) => s.ranges['7d'].tools[0].results = 4,
        (s: any) => s.countingVersion = 20,
        (s: any) => s.pricingVersion = 0,
    ]) {
        const value = snapshot();
        mutate(value);
        expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: value })).toBeNull();
    }
});

test('rejects impossible residual outcomes after build attribution', () => {
    const value = snapshot() as any;
    value.ranges['7d'].days.at(-1).tools[0].builds = { items: [{
        sha: 'abcdef1', dirty: false, requests: 2, results: 2, errors: 0,
        firstObservedAt: '2026-09-13T12:00:00.000Z',
    }] };
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: value })).toBeNull();
});

test('accepts bounded timing data and rejects contradictory timeline measurements', () => {
    const value = snapshot() as any;
    value.ranges['7d'].timing.models = {
        state: 'available', logicalCalls: 1, retriedCalls: 0, streamingAttempts: 1,
        outcomes: { started: 1, succeeded: 1, failed: 0, cancelled: 0, incomplete: 0 },
        responseDuration: { samples: 1, p50Ms: 300, p95Ms: 300 },
        firstText: { samples: 1, p50Ms: 50, p95Ms: 50 },
    };
    value.ranges['7d'].days.at(-1).contributors.items[0].timeline = {
        state: 'available', omitted: 0, items: [{
            id: 'attempt-a', kind: 'model', callId: 'call-a',
            startedAt: '2026-09-13T12:00:00.000Z', label: 'Model',
            provider: 'firstParty', mode: 'streaming', attempt: 1,
            outcome: 'succeeded', durationMs: 300, firstTextMs: 50,
        }],
    };
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: value })?.type).toBe('usage');
    const impossibleAggregate = structuredClone(value);
    impossibleAggregate.ranges['7d'].timing.models.logicalCalls = 0;
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: impossibleAggregate })).toBeNull();
    const misplaced = structuredClone(value);
    misplaced.ranges['7d'].days.at(-1).contributors.items[0].timeline.items[0].startedAt = '2026-09-12T12:00:00.000Z';
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: misplaced })).toBeNull();
    value.ranges['7d'].days.at(-1).contributors.items[0].timeline.items[0].mode = 'non_streaming';
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: value })).toBeNull();
});

test('validates contributor bounds, reconciliation, and truthful truncation metadata', () => {
    for (const mutate of [
        (s: any) => s.ranges['7d'].days.at(-1).contributors.items[0].errors = 3,
        (s: any) => s.ranges['7d'].days.at(-1).contributors.items[0].tokens.fresh = 5,
        (s: any) => s.ranges['7d'].days.at(-1).contributors.omitted = 1,
        (s: any) => s.ranges['7d'].days.at(-1).contributors.items.push(structuredClone(s.ranges['7d'].days.at(-1).contributors.items[0])),
        (s: any) => s.ranges['7d'].days.at(-1).contributors.items[0].project = { id: 'project', label: '界'.repeat(54) },
        (s: any) => delete s.ranges['7d'].days.at(-1).contributors.items[0].rank,
        (s: any) => s.ranges['7d'].days.at(-1).contributors.items[0].rank.tokens = 2,
        (s: any) => s.ranges['7d'].days.at(-1).contributors.items[0].tokenCost.pricedTokens = 11,
        (s: any) => s.ranges['7d'].days.at(-1).contributors.items[0].models[0].tokenCost.usd = -1,
    ]) {
        const value = snapshot();
        mutate(value);
        expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: value })).toBeNull();
    }
    const unavailable = snapshot() as any;
    unavailable.ranges['7d'].days[0].contributors.state = 'unavailable';
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: unavailable })?.type).toBe('usage');
});


test('All rejects missing history, unordered buckets, illegal bucket sizes, and contributor payloads', () => {
    for (const mutate of [
        (s: any) => { delete s.ranges.all; },
        (s: any) => { s.ranges.all.bucketDays = 0; },
        (s: any) => { s.ranges.all.bucketDays = 1.5; },
        (s: any) => { s.ranges.all.bucketDays = Number.MAX_SAFE_INTEGER; },
        (s: any) => { s.ranges['7d'].bucketDays = 1; },
        (s: any) => { s.ranges.all.days.push(structuredClone(s.ranges.all.days[0])); },
        (s: any) => { s.ranges.all.days[0].date = '2026-09-14'; },
        (s: any) => { s.ranges.all.startInclusive = '2026-09-12T00:00:00.000Z'; },
        (s: any) => { s.ranges.all.days[0].contributors = structuredClone(s.ranges['7d'].days.at(-1).contributors); },
    ]) {
        const value = snapshot();
        mutate(value);
        expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: value })).toBeNull();
    }
});


test('validates hourly token and daily outcome reconciliation at the boundary', () => {
    for (const mutate of [
        (s: any) => { delete s.ranges['7d'].days[0].hours[0].tokens; },
        (s: any) => { s.ranges['7d'].days.at(-1).hours[12].tokens++; },
        (s: any) => { s.ranges['7d'].days.at(-1).hours.pop(); },
        (s: any) => { s.ranges['7d'].days.at(-1).hours[12].tokens = -1; },
        (s: any) => { s.ranges['7d'].days.at(-1).hours[12].tokens = 0; s.ranges['7d'].days.at(-1).hours[13].tokens = 10; },
        (s: any) => { s.ranges['30d'].days.at(-1).hours = structuredClone(s.ranges['7d'].days.at(-1).hours); },
        (s: any) => { delete s.ranges.all.days[0].results; },
        (s: any) => { s.ranges.all.days[0].errors = 3; },
        (s: any) => { s.ranges.all.days[0].results = 3; },
        (s: any) => { s.ranges['7d'].days.at(-1).errors = 0; },
    ]) {
        const value = snapshot();
        mutate(value);
        expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: value })).toBeNull();
    }
});

test('validates auto-mode category and route totals', () => {
    const value = usage() as any;
    const summary = value.snapshot.ranges['7d'].autoMode;
    summary.allTools = { outcomes: { allowed: 1, policy_blocked: 1, review_required: 0, operational_error: 0, cancelled: 0, unknown_outcome: 0, incomplete: 0 }, coverage: { state: 'complete', invalidRecords: 0, orphanRecords: 0 } };
    summary.commands = structuredClone(summary.allTools);
    summary.buckets = [{ date: '2026-09-13', allTools: structuredClone(summary.allTools), commands: structuredClone(summary.commands) }];
    summary.routes = [{ route: 'stage1', outcome: 'allowed', count: 1 }, { route: 'stage2', outcome: 'policy_blocked', count: 1 }];
    summary.categories = [{ key: 'built_in:filesystem', kind: 'named', label: 'filesystem', count: 1 }];
    expect(parseUsageCollectionResult(value)?.type).toBe('usage');
    const wrongCommands = structuredClone(value);
    wrongCommands.snapshot.ranges['7d'].autoMode.buckets[0].commands.outcomes.allowed = 0;
    expect(parseUsageCollectionResult(wrongCommands)).toBeNull();
    value.snapshot.ranges['7d'].autoMode.routes[0].count = 2;
    expect(parseUsageCollectionResult(value)).toBeNull();
});

test('rejects All auto-mode buckets outside the published local-day grid', () => {
    const value = snapshot() as any;
    const all = value.ranges.all;
    all.startDate = '2026-09-10';
    all.startInclusive = '2026-09-10T00:00:00.000Z';
    all.bucketDays = 2;
    all.days[0].date = '2026-09-10';
    const population = {
        outcomes: { allowed: 1, policy_blocked: 0, review_required: 0, operational_error: 0, cancelled: 0, unknown_outcome: 0, incomplete: 0 },
        coverage: { state: 'complete', invalidRecords: 0, orphanRecords: 0 },
    };
    all.autoMode = {
        allTools: structuredClone(population),
        commands: structuredClone(population),
        buckets: [{ date: '2026-09-10', allTools: structuredClone(population), commands: structuredClone(population) }],
        routes: [{ route: 'base', outcome: 'allowed', count: 1 }],
        categories: [],
    };
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: value })?.type).toBe('usage');
    all.autoMode.buckets[0].date = '2026-09-11';
    expect(parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: value })).toBeNull();
});

test('independent tool breakdown is optional, closed, bounded and reconciled', () => {
    expect(parseUsageCollectionResult(usage())?.type).toBe('usage');
    const value = usage() as any;
    const range = value.snapshot.ranges['7d'];
    range.toolBreakdown = { items: structuredClone(range.tools), omitted: 0 };
    expect(parseUsageCollectionResult(value)?.type).toBe('usage');
    const invalid = [
        (r: any) => { r.toolBreakdown.extra = true; },
        (r: any) => { r.toolBreakdown.items[0].extra = true; },
        (r: any) => { r.toolBreakdown.items.push(r.toolBreakdown.items[0]); },
        (r: any) => { r.toolBreakdown.items[0].label = 'Mismatch'; },
        (r: any) => { r.toolBreakdown.items[0].requests++; },
        (r: any) => { r.toolBreakdown.omitted = 1; },
        (r: any) => { r.toolBreakdown.items[0].kind = 'other'; r.toolBreakdown.items[0].id = 'other'; },
        (r: any) => { r.toolBreakdown.items = Array.from({ length: 51 }, (_, i) => ({ ...r.tools[0], id: `tool-${i}`, requests: 0, results: 0, errors: 0 })); },
    ];
    for (const mutate of invalid) {
        const bad = structuredClone(value);
        mutate(bad.snapshot.ranges['7d']);
        expect(parseUsageCollectionResult(bad)).toBeNull();
    }
    range.tools = [{ id: 'other', kind: 'other', label: 'Other', requests: 3, results: 2, errors: 1 }];
    range.detail = { state: 'grouped', omittedModels: 0, omittedTools: 1 };
    range.days = range.days.map((day: any) => ({ ...day, tools: day.tools.map((tool: any) => ({ ...tool, id: 'other' })) }));
    expect(parseUsageCollectionResult(value)?.type).toBe('usage');
    range.toolBreakdown.items[0].results = 1;
    expect(parseUsageCollectionResult(value)).toBeNull();
});

test('breakdown error series are reconciled per day and only accepted on breakdown rows', () => {
    const value = usage() as any;
    const range = value.snapshot.ranges['7d'];
    const errors = range.tools[0].errors;
    expect(errors).toBeGreaterThan(0);
    const series = range.days.map((_: unknown, i: number) => i === range.days.length - 1 ? errors : 0);
    range.toolBreakdown = { items: [{ ...structuredClone(range.tools[0]), dayErrors: series }], omitted: 0 };
    expect(parseUsageCollectionResult(value)?.type).toBe('usage');
    for (const mutate of [
        (r: any) => { r.toolBreakdown.items[0].dayErrors = series.slice(1); },
        (r: any) => { r.toolBreakdown.items[0].dayErrors = [...series, 0]; },
        (r: any) => { r.toolBreakdown.items[0].dayErrors = series.map((n: number, i: number) => i === 0 ? n + 1 : n); },
        (r: any) => { r.toolBreakdown.items[0].dayErrors = series.map((n: number, i: number) => i === 0 ? -1 : i === series.length - 1 ? n + 1 : n); },
        (r: any) => { r.toolBreakdown.items[0].dayErrors = series.map((n: number, i: number) => i === 0 ? 0.5 : i === series.length - 1 ? n - 0.5 : n); },
        (r: any) => { r.toolBreakdown.items[0].dayErrors = 'private'; },
        (r: any) => { r.tools[0].dayErrors = series; },
    ]) {
        const bad = structuredClone(value);
        mutate(bad.snapshot.ranges['7d']);
        expect(parseUsageCollectionResult(bad)).toBeNull();
    }
});

test('capped overview totals may group a tool whose daily detail is retained', () => {
    const value = usage() as any;
    value.snapshot.ranges['7d'].toolBreakdown = {
        items: [{ id: 'other', kind: 'other', label: 'Other', requests: 3, results: 2, errors: 1 }],
        omitted: 1,
    };
    expect(parseUsageCollectionResult(value)?.type).toBe('usage');
    value.snapshot.ranges['7d'].toolBreakdown.omitted = 2;
    expect(parseUsageCollectionResult(value)).toBeNull();
});

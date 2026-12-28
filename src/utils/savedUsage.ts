import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { getClaudeConfigHomeDir } from './envUtils.js';
import { MAX_USAGE_RECORD_BYTES, type UsageDashboardSnapshot } from '../../app/shared/usageDashboard.js';
import { parseUsageCollectionResult } from '../../app/shared/usageStatsWorker.js';

// Rebuildable derived state, separate from the engine's legacy statistics cache.
export const usageIndexPath = () => join(getClaudeConfigHomeDir(), 'usage-dashboard', 'index-v14.sqlite');
// Fitting and contributor metadata changes must replay even unchanged indexed events.
export const SAVED_USAGE_FITTING_VERSION = 7;
export const SAVED_USAGE_PATCH_ACTIVITY_VERSION = 2;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function readSavedUsage(path = usageIndexPath()): UsageDashboardSnapshot | null {
    let db: Database | undefined;
    try {
        db = new Database(path, { readonly: true });
        // The private cache header is separate from the validated wire envelope.
        const row = db.query<{ value: string }, [number]>('SELECT value FROM snapshot WHERE id=1 AND length(CAST(value AS BLOB)) <= ?').get(MAX_USAGE_RECORD_BYTES + 256);
        const saved: unknown = row ? JSON.parse(row.value) : null;
        if (!object(saved) || saved.fittingVersion !== SAVED_USAGE_FITTING_VERSION || saved.patchActivityVersion !== SAVED_USAGE_PATCH_ACTIVITY_VERSION) return null;
        const parsed = parseUsageCollectionResult({ type: 'usage', version: 1, snapshot: saved.snapshot });
        if (parsed?.type !== 'usage') return null;
        // Wire compatibility does not make pre-span aggregates current. Reuse the indexed events.
        return Object.values(parsed.snapshot.ranges).every(range => range.rankedSessions.items.every(item => item.firstActiveAt !== undefined))
            ? parsed.snapshot : null;
    } catch { return null; }
    finally { db?.close(); }
}

import { join } from 'path'
import { isENOENT } from './errors.js'
import { getProjectsDir } from './envUtils.js'
import { getFsImplementation } from './fsOperations.js'
import { UsageFailure, usageDeadlineFailure } from './statsFailure.js'

/**
 * Get all session files from all project directories.
 * Includes both main session files and subagent transcript files.
 */
export async function getAllSessionFiles(limits?: { deadline: number; maxSources: number }): Promise<string[]> {
  const projectsDir = getProjectsDir()
  const fs = getFsImplementation()
  const files: string[] = []
  let sourcePathBytes = 0
  const MAX_PATH_BYTES = 16 * 1024 * 1024
  const addFile = (path: string) => {
    sourcePathBytes += path.length * 2
    if (limits && sourcePathBytes > MAX_PATH_BYTES) {
      throw new UsageFailure('Usage discovery resource limit', 'discovery-limit', 'discovery', { guard: 'path-bytes', observed: sourcePathBytes, limit: MAX_PATH_BYTES })
    }
    files.push(path)
  }
  const check = (entries = 0) => {
    if (!limits) return
    if (Date.now() > limits.deadline) throw usageDeadlineFailure('discovery')
    if (entries > limits.maxSources) {
      throw new UsageFailure('Usage discovery resource limit', 'discovery-limit', 'discovery', { guard: 'directory-entries', observed: entries, limit: limits.maxSources })
    }
    if (files.length > limits.maxSources) {
      throw new UsageFailure('Usage discovery resource limit', 'discovery-limit', 'discovery', { guard: 'sources', observed: files.length, limit: limits.maxSources })
    }
  }
  const readDirectory = async (path: string) => {
    if (!limits) return fs.readdir(path)
    const { opendir } = await import('node:fs/promises')
    const directory = await opendir(path)
    const entries = []
    for await (const entry of directory) {
      entries.push(entry)
      check(entries.length)
    }
    return entries
  }
  let projects
  try { projects = await readDirectory(projectsDir) }
  catch (error) { if (isENOENT(error)) return []; throw error }
  check(projects.length)
  // Sequential directory traversal bounds concurrent discovery work too.
  for (const project of projects) {
    check()
    if (!project.isDirectory()) continue
    const projectDir = join(projectsDir, project.name)
    const entries = await readDirectory(projectDir)
    check(entries.length)
    for (const entry of entries) {
      check()
      if (entry.isFile() && entry.name.endsWith('.jsonl')) addFile(join(projectDir, entry.name))
      if (!entry.isDirectory()) continue
      const subagentsDir = join(projectDir, entry.name, 'subagents')
      let subagents
      try { subagents = await readDirectory(subagentsDir) }
      catch (error) { if (isENOENT(error)) continue; throw error }
      check(subagents.length)
      for (const agent of subagents) {
        if (agent.isFile() && agent.name.startsWith('agent-') && agent.name.endsWith('.jsonl')) addFile(join(subagentsDir, agent.name))
        check()
      }
    }
  }
  check()
  return files
}

/** The desktop metric version uses its own incremental index, separate from legacy caches. */
export async function aggregateUsageDashboard(asOf = new Date().toISOString(), options: {
  finalize?: (snapshot: import('../../app/shared/usageDashboard.js').UsageDashboardSnapshot) => import('../../app/shared/usageDashboard.js').UsageDashboardSnapshot;
  indexPath?: string;
  metrics?: import('./statsUsageIndex.js').UsageIndexMetrics;
} = {}) {
  const { USAGE_COLLECTION_TIMEOUT_MS } = await import('./statsUsage.js')
  const { collectIndexedUsage } = await import('./statsUsageIndex.js')
  const deadline = Date.now() + USAGE_COLLECTION_TIMEOUT_MS
  const files = await getAllSessionFiles({ deadline, maxSources: 25_000 })
  return collectIndexedUsage(files, asOf, { deadline, finalize: options.finalize, path: options.indexPath, metrics: options.metrics })
}

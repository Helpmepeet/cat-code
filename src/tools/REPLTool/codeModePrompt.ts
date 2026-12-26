import { SCRIPT_BASH_DIRECTORY_GUIDANCE } from '../BashTool/prompt.js'
import type { CodeModeCapabilities } from './codeModeCapabilities.js'
import { SCRIPT_SH_INTERPOLATION_GUIDANCE } from './constants.js'

export const shellGuidance = [
  'await $`cat -- ${path}` runs Bash. Interpolate outside quotes. Strings, finite numbers and booleans become single-quoted arguments, one per array item. Redirect with one path ($`wc -l < ${path}`). Use ${{raw: source}} only for trusted shell syntax. $.escape(s) quotes strings. $(command, timeoutMs?) runs shell source.',
  'Set .cwd(dir), .env({KEY:"value"}), .timeout(ms) (default 600000 within Bash limits), .quiet(), .throws(boolean) or .nothrow() synchronously, inline or across tags. Tags start when you yield or call another tool. By default failures throw $.ShellError with stdout, stderr, exitCode and truncated. Use .nothrow() to inspect. Recognized negatives like no matches return exitCode 1 and note.',
  'Results include stdout (command stdout and stderr merged), stderr (tool notices), exitCode, output, truncated and whole. Check error for tool failure. For background commands with running:{taskId,outputPath}, exitCode is null and readers throw.',
  'On a promise like const cmd = $`command`, await cmd.text(), .lines() or .json() can read beyond the preview (8 MiB encoded max). Then check cmd.whole. After const out = await cmd, synchronous readers see only the stdout preview. For verified spills, await out.readRange(offset, maxBytes) returns {text,nextOffset}. Follow UTF-8 byte offsets from 0 to out.savedBytes (default chunk 327680). out.file is the saved path. If out.spillComplete is false, only a prefix was saved. Avoid rerunning for output.',
  SCRIPT_BASH_DIRECTORY_GUIDANCE,
  'Legacy await sh`command` returns a nonthrowing receipt. await sh`command`.text() requires successful complete inline text. ' + SCRIPT_SH_INTERPOLATION_GUIDANCE,
].join('\n')

export const fileGuidance = 'file(path) has .name and rereads absolute or cwd-relative paths per call. Use await file(path).text() for exact text, .lines(), .json() or .exists(). For large files .slice(offset, limit) reads up to limit lines from 1-based offset. Use await Read({file_path:"shot.png"}) or await Read({file_path:"report.pdf", pages:"1-4"}). Success sends up to 8 images and 4 PDFs with the next model request. Uncaught errors drop them.'
export const writeGuidance = 'await write(path, content) writes a whole file, creates parents and returns bytes written.'
export function editGuidance(batch: boolean): string {
  return [
    'await edit(path, oldText, newText) replaces one literal match. Zero or multiple matches throw. Add {all:true} for all matches or {soft:true} for {ok:false,error}. Success includes ok and replacements.',
    batch && 'await edit(path, [[old1, next1], [old2, next2]], options) checks all anchors in order before writing. A later refusal can leave earlier edits applied.',
  ].filter(Boolean).join(' ')
}

// Keep the example executable. Delimited paths can contain whitespace and
// newlines. Check the completeness of both searches before choosing a target.
function workflow({ hasBash, hasRead, hasEdit }: CodeModeCapabilities): string {
  if (!hasBash && !hasRead) return ''
  const example = hasBash ? [
    'const [defs, uses] = await Promise.all([',
    '  $`rg -l -0 -F "function retryPolicy(" src`,',
    '  $`rg -l -0 -F "retryPolicy(" src test`,',
    '])',
    'if (!defs.whole || !uses.whole) throw Error("Incomplete search")',
    'const paths = r => r.text().split("\\0").filter(Boolean)',
    'const matches = paths(defs)',
    'if (matches.length !== 1) throw Error("Expected one definition")',
    'const target = matches[0], callers = paths(uses).filter(p => p !== target)',
    ...(hasEdit ? [
      'await edit(target, "maxAttempts: 3", "maxAttempts: 5")',
      'return { edited: target, callers, test: $`bun test ./test/retry.test.ts`.nothrow() }',
    ] : [hasRead ? 'return { target, callers, source: file(target).slice(1, 80) }' : 'return { target, callers }']),
  ] : [
    'const [source, test] = await Promise.all([',
    '  file("src/retry.ts").lines(), file("test/retry.test.ts").text(),',
    '])',
    'return { definition: source.find(line => line.includes("function retryPolicy(")), tested: test.includes("retryPolicy(") }',
  ]
  return ['Retry policy example', '```js', ...example, '```'].join('\n')
}

export function describeScript(grants: CodeModeCapabilities, signatures: string[], background: boolean): string {
  return [
    'Run isolated JavaScript with top-level await. Use granted tools for I/O. Compose calls and branch on results. Pause for judgment. Separate independent operations to expose failures. Promise.all can overlap eligible reads. Await dependencies and serialize overlapping edits.',
    workflow(grants),
    'Variables, functions and results persist across cells. Use the last expression or return. Promises in nested objects and arrays resolve automatically. Filter large results. log(...args) adds lines. output(value) overrides the result with JSON. preview(value, n=200) shortens text. console.log/info/debug/warn/error stay private. Use console.tail(n) for recent lines, console.buffer() for retained text and console.dropped() for dropped line count.',
    'self is globalThis. sleep(ms), setTimeout, setInterval, clearTimeout, clearInterval, atob and btoa are available. Timers end with the cell.',
    'tools.list() lists callable names. await searchTools(query, max=5) gives names, descriptions and input types. await describeTool(name) gives description and JSON input schema. Use await tools[name](input) or call by name. Native tools return data or {error}. MCP errors throw and may carry .detail.',
    signatures.length && ['Granted coding tools', ...signatures].join('\n'),
    'Check dataComplete and contentComplete on await tools.call({name,input}) receipts. With nothrow:true check isError. Invalid requests and host stops still reject. Discovery also supports tools.discover({op:"search",query}) or tools.discover({op:"describe",name}).',
    grants.hasBash && shellGuidance,
    grants.hasBash && process.platform === 'win32' && 'Bash uses Git Bash on Windows. In PowerShell, aliases take precedence over functions of the same name.',
    grants.hasBash && background && 'In Auto or bypass, await Bash({command:"npm run dev", run_in_background:true, work_lifetime:"service"}) starts a dev server in Tasks. Keep its backgroundTaskId.',
    grants.hasRead && fileGuidance,
    grants.hasWrite && writeGuidance,
    grants.hasEdit && editGuidance(grants.hasRead),
    grants.hasPatch && 'For the apply_patch({input:patch}) envelope format use await describeTool("apply_patch").',
    grants.hasAgent && 'Agent({subagent_type, description, prompt}) launches a local worker with its own grants and interpreter. Standalone Agent also supports forks and teams.',
    'Detached rejections may go unreported. An uncaught error stops new tool work. Completed effects and assignments persist. Reassign unfinished names before use. Resume, restart, fork, workspace change or interpreter reset clears state without replay.',
    'Permissions and hooks apply to every operation. Contextual Auto reviews the cell once when needed. Legacy Auto checks admission separately. New file instructions arrive on the next model request.',
    background && 'run_in_background:true gives a task receipt then a separate result. Scripts start in order and share one notebook.',
    background && grants.hasPoll && 'In Auto or bypass, quick Scripts return inline. After about 30 seconds of active work you may get a running task. Independent Scripts can proceed during tool waits. Wait for results before dependent work. Do not repeat the Script. run_in_background:false keeps it foreground.',
    background && grants.hasPoll && grants.hasBash && 'In Auto or bypass, end on a separate value during a build. A running receipt may arrive early. Late logs and value arrive together after review.\nconst build = $`npm run build`.nothrow().then(r => self.log(r.exitCode, preview(r)))\n"started"',
    grants.hasTaskOutput && 'TaskOutput({task_id, block:false, timeout:0}) checks status. Collect running shell commands by task ID.',
    grants.hasPoll && 'You do not need to call Poll after a Script. If you need a pending Script result before ending this turn, you can call Poll directly with {}. Otherwise end the turn and let the result arrive automatically.',
  ].filter(Boolean).join('\n')
}

import { SCRIPT_BASH_DIRECTORY_GUIDANCE } from '../BashTool/prompt.js'
import type { CodeModeCapabilities } from './codeModeCapabilities.js'
import { SCRIPT_SH_INTERPOLATION_GUIDANCE } from './constants.js'

export const shellGuidance = [
  'await $`command` runs Bash. Write $`cat -- ${path}` with values outside quotes. Strings, finite numbers and booleans become single-quoted arguments. Arrays give one argument per item. Use a single path for a redirect, as in $`wc -l < ${path}`. Use ${{raw: source}} only for trusted shell syntax. $.escape(s) quotes a string. $(command, timeoutMs?) runs shell source.',
  'Set .cwd(dir), .env({KEY:"value"}), .timeout(ms) (default 600000, subject to Bash limits), .quiet(), .throws(boolean) or .nothrow() synchronously, either inline or across a batch of shell tags. Tags start eagerly when you yield or call another tool. Failures throw $.ShellError with stdout, stderr, exitCode and truncated. Use .nothrow() to inspect them. Recognized negatives like a search with no matches give exitCode 1 and note.',
  'The result has stdout (command stdout and stderr merged), stderr (tool notices), exitCode, output, truncated and whole. Check error for a tool failure or running:{taskId,outputPath} for a background command with null exitCode. Readers throw while running.',
  'await $`command`.text(), .lines() or .json() reads beyond the preview when possible (up to 8 MiB encoded). Use await cmd.text() on the command promise and check cmd.whole afterwards. On the awaited result, readers synchronously read the stdout preview only. For a verified spill, use const out = await cmd then await out.readRange(offset, maxBytes) for {text,nextOffset}. Follow UTF-8 byte offsets from 0 to out.savedBytes (default chunk 327680). out.file is the saved path. If out.spillComplete is false, only a prefix was saved. Avoid rerunning a command for its output.',
  SCRIPT_BASH_DIRECTORY_GUIDANCE,
  'Legacy await sh`command` returns a nonthrowing receipt. await sh`command`.text() requires successful complete inline text. ' + SCRIPT_SH_INTERPOLATION_GUIDANCE,
].join('\n')

export const fileGuidance = 'file(path) has .name and reads on each call, relative to the current directory or by absolute path. Use await file(path).text() for exact text, .lines(), .json(), .exists(), or .slice(offset, limit) for at most limit lines from offset (1-based). For large files select a range. To see images or PDFs, use await Read({file_path:"shot.png"}) or await Read({file_path:"report.pdf", pages:"1-4"}). Up to 8 images and 4 PDFs accompany a successful Script result on the next model request. An uncaught error drops them.'
export const writeGuidance = 'await write(path, content) writes a whole file, creating parent directories, and returns the byte count.'
export function editGuidance(batch: boolean): string {
  return [
    'await edit(path, oldText, newText) replaces one exact match literally. Zero or multiple matches throw. Add {all:true} to replace every match or {soft:true} to receive {ok:false,error}. Success includes ok and replacements.',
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
  return ['Example for a project with a retry policy and its tests', '```js', ...example, '```'].join('\n')
}

export function describeScript(grants: CodeModeCapabilities, signatures: string[], background: boolean): string {
  return [
    'Run JavaScript with top-level await in a persistent, isolated interpreter. Use granted tools for I/O. Compose calls, inspect results and branch here. Keep independent operations separate so a later command cannot hide an earlier failure. Promise.all can overlap eligible reads. Await dependencies and sequence overlapping edits. Pause when you need a new decision.',
    workflow(grants),
    'Variables, functions and results persist between cells. Return the final expression or use return. Promises nested in objects and arrays are resolved. Filter large results first. log(...args) adds lines to the result. output(value) explicitly selects JSON in place of the final value. preview(value, n=200) shortens text. console.log/info/debug/warn/error stay private. Use console.tail(n) for recent lines, console.buffer() for retained text and console.dropped() for the dropped line count.',
    'self is globalThis. sleep(ms), setTimeout, setInterval, clearTimeout, clearInterval, atob and btoa are available. Timers end with the cell.',
    'tools.list() lists callable names. await searchTools(query, max=5) returns names, descriptions and input types. await describeTool(name) gives the description and JSON input schema. Call await tools[name](input) or use the name as a function. Native tools return data or {error}. MCP errors throw and may carry .detail.',
    signatures.length && ['Coding tools available here (input types)', ...signatures].join('\n'),
    'For a receipt use await tools.call({name,input}). Check dataComplete and contentComplete. Add nothrow:true and check isError to handle failures. Invalid requests and host stops still reject. tools.discover({op:"search",query}) and tools.discover({op:"describe",name}) also work.',
    grants.hasBash && shellGuidance,
    grants.hasBash && process.platform === 'win32' && 'Bash uses Git Bash on Windows. In PowerShell, aliases take precedence over functions of the same name.',
    grants.hasBash && background && 'For a dev server in Auto or bypass, use await Bash({command:"npm run dev", run_in_background:true, work_lifetime:"service"}). It appears in Tasks. Keep its backgroundTaskId.',
    grants.hasRead && fileGuidance,
    grants.hasWrite && writeGuidance,
    grants.hasEdit && editGuidance(grants.hasRead),
    grants.hasPatch && 'apply_patch({input:patch}) accepts a patch envelope. See await describeTool("apply_patch") for its format.',
    grants.hasAgent && 'Agent({subagent_type, description, prompt}) can launch a local worker with its own grants and interpreter. The standalone tool also handles forks and team launches.',
    'Await work you depend on. Detached rejections can go unreported. An uncaught failure stops new tool work. Completed effects and assignments remain. Reassign unfinished names before use. Resume, restart, fork, workspace change or an interpreter reset clears state without replaying cells.',
    'Permissions and hooks apply to every operation. Contextual Auto reviews the cell once when needed. Legacy Auto checks admission separately. New file instructions arrive on the next model request.',
    background && 'Use run_in_background:true for a task receipt and separate final delivery. Scripts start in order and share one notebook.',
    background && grants.hasPoll && 'In Auto or bypass mode, quick Scripts return inline. After about 30 seconds of active work, a longer Script may return a running task instead. Independent Scripts can continue during tool waits. Wait for the result before depending on unfinished work. Do not repeat the Script. Set run_in_background:false to stay foreground.',
    background && grants.hasPoll && grants.hasBash && 'To work during a build in Auto or bypass, end on a separate value. A running receipt can arrive early. Late logs and the value arrive together after review.\nconst build = $`npm run build`.nothrow().then(r => self.log(r.exitCode, preview(r)))\n"started"',
    grants.hasTaskOutput && 'Use TaskOutput({task_id, block:false, timeout:0}) for task status. Collect a running shell command by task ID.',
    grants.hasPoll && 'You do not need to call Poll after a Script. If you need a pending Script result before ending this turn, you can call Poll directly with {}. Otherwise end the turn and let the result arrive automatically.',
  ].filter(Boolean).join('\n')
}

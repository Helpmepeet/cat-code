import { SCRIPT_BASH_DIRECTORY_GUIDANCE } from '../BashTool/prompt.js'
import type { CodeModeCapabilities } from './codeModeCapabilities.js'
import { SCRIPT_SH_INTERPOLATION_GUIDANCE } from './constants.js'

export const shellGuidance = [
  'await $`cat -- ${path}` runs Bash. Interpolate outside quotes. Strings, finite numbers and booleans become single-quoted arguments, one per array item (e.g. $`for f in ${paths}; do wc -l < "$f"; done`). A complete $ result interpolates as one argument from its original stdout minus one trailing newline. Await it first; running or partial results are refused. Redirect with one path ($`wc -l < ${path}`). Use ${{raw: source}} only for trusted shell syntax. $.escape(s) quotes strings. $(command, timeoutMs?) runs shell source.',
  'Set .cwd(dir), .env({KEY:"value"}), .timeout(ms) (default 600000 within Bash limits), .quiet(), .throws(boolean) or .nothrow() synchronously before yielding or calling another tool, even across tags. Failures throw $.ShellError with stdout, stderr, exitCode, truncated and file (the full output, when long) unless you use .nothrow(). Recognized negatives like no matches return exitCode 1 and note.',
  'const cmd = $`command`\nconst out = await cmd\nResults include stdout (command stdout and stderr merged), stderr (tool notices), exitCode, output, truncated and whole. Check out.error. For long commands check out.running before reading. Even after a timeout, running:{taskId,outputPath} means Bash continues, exitCode is null and readers throw. Keep the taskId.',
  'Synchronous readers like out.text() see only the stdout preview. For more (up to 64 MiB UTF-8 if it fits in the Script heap), use await cmd.text(), .lines() or .json() and check cmd.whole. For verified spills, await out.readRange(offset, maxBytes) returns {text,nextOffset}. Follow UTF-8 byte offsets from 0 to out.savedBytes (default chunk 327680). out.file is the saved path. If out.spillComplete is false, only a prefix was saved. Avoid rerunning for output.',
  SCRIPT_BASH_DIRECTORY_GUIDANCE,
  'Legacy await sh`command` returns a nonthrowing receipt. await sh`command`.text() requires successful complete inline text. ' + SCRIPT_SH_INTERPOLATION_GUIDANCE,
].join('\n')

export const fileGuidance = 'file(path) has .name and rereads absolute or cwd-relative paths per call. Use await file(path).text() for exact text, .lines() for a string array, .json() or .exists(). For ranges, .slice(offset, limit) returns text for up to limit lines from a 1-based offset. Use await Read({file_path:"shot.png"}) or await Read({file_path:"report.pdf", pages:"1-4"}). Success sends up to 8 images and 4 PDFs with the next model request. Uncaught errors drop them.'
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
    'Run isolated JavaScript with top-level await. Use granted tools for I/O. Await dependencies and serialize overlapping edits.',
    workflow(grants),
    'Variables, functions and results persist across cells. Avoid helper names like output for saved values. Return a concise result or use the last expression. Promises in objects and arrays resolve automatically. To keep finished results when one call in a batch fails, name the promises first: const jobs = [a(), b()]; await Promise.all(jobs). A later cell can still await jobs[0]. Each output(value) appends one JSON value and suppresses the implicit result. Summarize batches once. log(...args) adds lines. preview(value, n=200) shortens text. Console logs stay private. Use console.tail(n) for recent lines, console.buffer() for retained text and console.dropped() for dropped line count.',
    'self is globalThis. sleep(ms), setTimeout, setInterval, clearTimeout, clearInterval, atob and btoa are available. Timers end with the cell.',
    'tools.list() lists callable names. await searchTools(query, max=5) gives names, descriptions and input types. await describeTool(name) gives description and JSON input schema. Use await tools[name](input) or call by name. Native tools return data or {error}. MCP errors throw and may carry .detail.',
    signatures.length && ['Granted coding tools', ...signatures].join('\n'),
    'Check dataComplete and contentComplete on await tools.call({name,input}) receipts. With nothrow:true check isError. Invalid requests and host stops still reject. Discovery also supports tools.discover({op:"search",query}) or tools.discover({op:"describe",name}).',
    (grants.hasBash || grants.hasRead) && '.lines() preserves a trailing empty string after a final newline. For path lists, drop empty entries with .filter(Boolean) before reading.',
    grants.hasBash && shellGuidance,
    grants.hasBash && process.platform === 'win32' && 'Bash uses Git Bash on Windows. In PowerShell, aliases take precedence over functions of the same name.',
    grants.hasBash && background && [
      'To build while inspecting files, launch the build once as a finite Bash task. Preserve the working directory, environment and arguments.',
      '```js',
      'const build = await Bash({',
      '  command: "npm run build",',
      '  run_in_background: true,',
      '  work_lifetime: "finite"',
      '})',
      'if (build.error) throw new Error(build.error)',
      'output(build.backgroundTaskId ?? build)',
      '```',
      'Keep the Bash task ID separate from the Script ID. The launching Script can finish while Bash runs. Continue independent work until Bash announces completion. Verify the exit code before relying on success.',
    ].join('\n'),
    grants.hasBash && background && 'For servers and continuous watchers, use await Bash({command:"npm run dev", run_in_background:true, work_lifetime:"service"}). Keep its backgroundTaskId.',
    grants.hasRead && fileGuidance,
    grants.hasWrite && writeGuidance,
    grants.hasEdit && editGuidance(grants.hasRead),
    grants.hasPatch && 'For apply_patch({input:patch}) use await describeTool("apply_patch"). Delete File requires a prior standalone Read outside Script.',
    grants.hasAgent && 'Agent({subagent_type, description, prompt}) launches a local worker with its own grants and interpreter. Standalone Agent also supports forks and teams.',
    'Detached rejections may go unreported. An uncaught error stops new tool work. Completed effects and assignments persist. Reassign unfinished names before use. Resume, restart, fork, workspace change or interpreter reset clears state without replay.',
    'Permissions and hooks apply to every operation. Contextual Auto reviews the cell when needed; a later notebook change can require fresh review. Legacy Auto checks admission separately. New file instructions arrive on the next model request.',
    background && 'Script run_in_background:true gives a Script task receipt and lets the conversation continue; other Scripts or tools may still wait. Scripts start in order and share one notebook. An accepted Script will start automatically; a queued Script has not started. A child waiting for a tool slot has not run. Do not resubmit pending Scripts.',
    background && grants.hasPoll && 'In Auto or bypass, quick Scripts return inline. You may get a pending task after about 30 seconds of active work, five seconds queued, or on eligible user input. Wait for results before dependent work. run_in_background:false keeps the Script foreground.',
    background && grants.hasPoll && grants.hasBash && 'In Auto or bypass, an unawaited tool promise can log after the cell yields a separate value. The Script stays pending while the tool finishes. Late logs and value arrive together after review.\nconst check = $`git status --short`.nothrow().then(r => self.log(r.exitCode, preview(r)))\n"started"',
    grants.hasPoll && 'Script results arrive automatically. To wait this turn, call Poll directly with {}.' + (grants.hasBash && background ? ' For background Bash, call it after receiving the launch result.' : ''),
    grants.hasTaskOutput && 'After completion, use TaskOutput({task_id, block:false}) if you need output. Check retrieval_status and task.status' + (grants.hasBash ? ', plus task.exitCode for Bash.' : '.'),
  ].filter(Boolean).join('\n')
}

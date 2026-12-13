import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const fileParityScenarios: Record<string, string[]> = {
  'file-parity-cwd': [`
await write('target.txt', 'root');
await write('part/target.txt', 'child');
await $\`cd part && pwd\`;
const here = (await file('target.txt').text());
await edit('target.txt', 'child', 'edited');
await write('new.txt', 'created');
const fromRoot = await $\`cat target.txt\`.cwd('..').text();
const stillHere = await file('target.txt').text();
return {here, fromRoot, stillHere};
`],
  'file-parity-reads': [`
const doc = file('exact.txt');
const before = await doc.text();
await write('exact.txt', 'new\\n');
output({name:doc.name,before,after:await doc.text(),lines:await file('lines.txt').lines(),
  slice:await file('lines.txt').slice(2,1),zero:await doc.slice(1,0),
  exists:await doc.exists(),binary:await file('fixture.exe').exists(),missing:await file('missing.txt').exists(),
  data:await file('author.json').json(),large:await file('large.txt').slice(4002,1),
  max: (await file('million.txt').text()).length});
`],
  'file-parity-method-edges': [`
const documentRef = file('bom.json');
const originalName = documentRef.name;
documentRef.name = 'decoy.json';
const emptyRef = file('empty.txt'), uniformRef = file('uniform.txt'), oversizedRef = file('oversized-crlf.txt');
let oversized;
try { await oversizedRef.lines(); } catch (error) { oversized = error.message; }
output({originalName,rawBom:(await documentRef.text()).charCodeAt(0),
  empty:{lines:await emptyRef.lines(),whole:await emptyRef.slice(),beyond:await emptyRef.slice(2,1)},
  uniform:await (async () => {
    const lines = await uniformRef.lines();
    return {length:lines.length,first:lines[0],last:lines.at(-2),tail:lines.at(-1)};
  })(),
  firstRange:await uniformRef.slice(undefined,2),lastRange:await uniformRef.slice(125001,2),
  beyond:await uniformRef.slice(125003,3),zero:await uniformRef.slice(1,0),
  oversized,oversizedTail:await oversizedRef.slice(125001,1)});
`, `
const before = await documentRef.json();
const edits = await edit('bom.json', [['author','writer'],['writer','editor']]);
const after = await documentRef.json();
const failed = await edit('bom.json', [['editor','would-change'],['missing','lost']], {all:true,soft:true});
let malformed;
try { await file('double-bom.json').json(); } catch (error) { malformed = error.name; }
output({before,after,edits:{ok:edits.ok,replacements:edits.replacements},
  failed:{ok:failed.ok,replacements:failed.replacements,error:failed.error},malformed,rawBom:(await documentRef.text()).charCodeAt(0)});
`],
  'file-parity-mutations': [`
const written = await write('new/deep.txt', 'hé🙂\\n');
const utf16 = await write('encoded.txt', 'é\\n');
const once = await edit('unread.txt', 'before', 'after');
const duplicates = await edit('duplicate.txt', 'before', 'after', {all:true});
const all = await edit('batch.txt', [['old\\r\\n', 'next\\r\\n'], ['next', 'final']], {all:true});
const soft = await edit('batch.txt', [['final', 'would-change'], ['absent', 'x']], {all:true,soft:true});
output({written,utf16,once:{ok:once.ok,replacements:once.replacements},duplicates:duplicates.replacements,
  all:{ok:all.ok,replacements:all.replacements},soft});
`],
  'file-parity-exact': [`
const unchanged = await edit('no-op.txt', 'same', 'same');
const missing = await edit('literal.txt', 'const phrase = "quoted"', 'bad', {soft:true});
const literal = await edit('literal.txt', 'needle', '$&', {all:true});
const deleteExact = await edit('literal.txt', 'DELETE', '');
output({unchanged:{ok:unchanged.ok,replacements:unchanged.replacements},missing,
  literal:literal.replacements,deleteExact:deleteExact.replacements});
`],
  'file-parity-single-edit-growth': [`
const oversized = await edit('growth.txt', 'x', 'abc'.repeat(600), {all:true,soft:true});
const local = await edit('already-large.txt', 'unique-anchor', 'a slightly longer unique-anchor');
output({oversized,local:{ok:local.ok,replacements:local.replacements}});
`],
  'file-parity-large-batch-input': [`
output(await edit('large.txt', [['needle','unexpected'], ['x'.repeat(2097152),'end']], {soft:true}));
`],
  'file-parity-large-batch': [`
const edited = await edit('large.txt', [['needle','changed'], ['TAIL','END']]);
const over = await edit('oversized.txt', [['needle','unexpected']], {soft:true});
const growth = await edit('growth.txt', [['x','a'.repeat(1000)], ['a'.repeat(1000),'b'.repeat(1800)]], {all:true,soft:true});
const fileRef = file('large.txt');
const full = await fileRef.text();
output({edited:{ok:edited.ok,replacements:edited.replacements},over,growth,fullLength:full.length,tail:await fileRef.slice(3,1)});
`],
  'file-parity-large-batch-hook-withheld': [`
output(await edit('large.txt', [['needle','unexpected']], {soft:true}));
`],
  'file-parity-ambiguous-noop': [`
const single = await edit('ambiguous.txt', 'same', 'same', {soft:true});
const batch = await edit('ambiguous.txt', [['same', 'same']], {soft:true});
const all = await edit('ambiguous.txt', 'same', 'same', {all:true});
output({single,batch,all:{ok:all.ok,replacements:all.replacements}});
`],
  'file-parity-batch-withheld': [`
output(await edit('batch.txt', [['old', 'first'], ['first', 'blocked']], {soft:true}));
`],
  'file-parity-batch-refused': [`
const result = await edit('batch.txt', [['old', 'next'], ['next', 'final'], ['final', 'last']], {all:true,soft:true});
output(result);
`],
  'file-parity-batch-interference': [`
const result = await edit('batch.txt', [['old', 'next'], ['next', 'final']], {all:true,soft:true});
output(result);
`],
  'file-parity-batch-rewrite': [`
const result = await edit('batch.txt', [['old', 'next'], ['next', 'final']], {all:true,soft:true});
output(result);
`],
  'file-parity-read-hook-stop': [`
try { output(await file('hook.txt').text()); } catch (error) { output(error.message); }
`],
  'file-parity-read-hook-block': [`
try { output(await file('hook.txt').text()); } catch (error) { output(error.message); }
`],
  'file-parity-read-range-rewrite': [`
try { output(await file('hook.txt').slice(1,1)); } catch (error) { output(error.message); }
`],
  'file-parity-patch-edit': [`
const single = await edit('single.txt', 'needle', '$&', {all:true});
const noop = await edit('single.txt', '$&', '$&', {all:true});
const batch = await edit('batch.txt', [['old', 'next'], ['next', 'last']], {all:true});
const missing = await edit('batch.txt', [['last', 'would-change'], ['absent', 'new']], {all:true,soft:true});
const mixed = await edit('mixed.txt', 'old', 'new', {soft:true});
const crlf = await edit('uniform.txt', 'old\\r\\n', 'new\\r\\n');
output({single:single.replacements,noop:noop.replacements,batch:batch.replacements,missing,mixed,crlf:crlf.replacements});
`],
  'file-parity-patch-edit-wide': [`
const fileName = 'wide.txt';
const failed = await edit(fileName, [['start','middle'],['absent','end']], {soft:true});
const edited = await edit(fileName, [['start','middle'],['middle','last'],['last','end']]);
output({failed, count:edited.replacements});
`],
  'file-parity-patch-edit-recovery': [`
const result = await apply_patch({input: [
  "*** Begin Patch", "*** Update File: batch.txt", "@@", "-old", "-old", "+first",
  "*** Update File: other.txt", "@@", "-old", "-old", "+second", "*** End Patch",
].join("\\n")});
return {handled: Boolean(result.error)};
`],
  'file-parity-patch-edit-race': [`
output(await edit('batch.txt', [['old', 'next'], ['next', 'last']], {all:true,soft:true}));
`],
  'file-parity-patch-edit-rewrite': [`
output(await edit('batch.txt', 'old', 'next', {all:true,soft:true}));
`],
  'file-parity-patch-edit-path-denied': [`
output(await edit('batch.txt', 'old', 'next', {all:true,soft:true}));
`],
  'file-parity-patch-edit-refused': [`
output(await edit('batch.txt', [['old', 'next'], ['next', 'last']], {all:true,soft:true}));
`],
  'file-parity-readonly': [`
output({read: typeof file, write: typeof write, edit: typeof edit});
`],
}

export async function setupFileParityScenario(scenario: string): Promise<void> {
  if (scenario === 'file-parity-reads') {
    await Promise.all([
      writeFile('exact.txt', '\uFEFFone\r\ntwo\r\nthree\n'),
      writeFile('lines.txt', 'one\r\ntwo\r\nthree\n'),
      writeFile('fixture.exe', Buffer.from([0, 0, 255])),
      writeFile('author.json', '{"answer":42}'),
      writeFile('large.txt', 'many\n'.repeat(4001) + 'selected\n' + 'x'.repeat(10 * 1024 * 1024)),
      writeFile('million.txt', 'x'.repeat(1_000_000)),
    ])
  } else if (scenario === 'file-parity-method-edges') {
    await Promise.all([
      writeFile('bom.json', '\uFEFF' + JSON.stringify({ name: 'author', marker: '\uFEFF' })),
      writeFile('double-bom.json', '\uFEFF\uFEFF{"name":"bad"}'),
      writeFile('decoy.json', '{"name":"wrong"}'),
      writeFile('empty.txt', ''),
      writeFile('uniform.txt', 'row\r\n'.repeat(125_000) + 'last\r\n'),
      writeFile('oversized-crlf.txt', ('wide-row-' + 'x'.repeat(60) + '\r\n').repeat(125_000) + 'larger file tail\r\n'),
    ])
  } else if (scenario === 'file-parity-single-edit-growth') {
    await Promise.all([
      writeFile('growth.txt', Buffer.from('\uFEFF' + 'x\n'.repeat(640), 'utf16le')),
      writeFile('already-large.txt', 'unique-anchor\n' + 'p'.repeat(3 * 1024 * 1024)),
    ])
  } else if (scenario === 'file-parity-exact') {
    await Promise.all([
      writeFile('no-op.txt', 'same\n'),
      writeFile('literal.txt', 'const phrase = “quoted”\r\nneedle needle\nDELETE\nlast\n'),
    ])
  } else if (scenario === 'file-parity-mutations') {
    await Promise.all([
      writeFile('unread.txt', 'before\n'),
      writeFile('duplicate.txt', 'before\nbefore\n'),
      writeFile('batch.txt', 'old\r\nold\r\nkeep\n'),
      writeFile('encoded.txt', Buffer.from('\uFEFForiginal', 'utf16le')),
    ])
  } else if (scenario.startsWith('file-parity-read-hook-') || scenario === 'file-parity-read-range-rewrite') {
    const config = process.env.CLAUDE_CONFIG_DIR!
    const postHook = scenario.startsWith('file-parity-read-hook-')
    await writeFile('hook.txt', postHook ? 'x'.repeat(8192) + '\nHIDDEN_PAYLOAD_MARKER\n' : 'allowed\nHIDDEN_PAYLOAD_MARKER\n')
    const hookOutput = JSON.stringify(scenario === 'file-parity-read-hook-stop'
      ? { continue: false, stopReason: 'READ_HOOK_SAW_COMPLETE_TEXT' }
      : scenario === 'file-parity-read-hook-block'
        ? { decision: 'block', reason: 'READ_HOOK_DECLINED_COMPLETE_TEXT' }
        : { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: {
          file_path: join(process.cwd(), 'hook.txt'), offset: 2, limit: 1,
        } } })
    const command = postHook
      ? `if grep -q HIDDEN_PAYLOAD_''MARKER; then printf '%s' '${hookOutput}'; fi`
      : `printf '%s' '${hookOutput}'`
    await writeFile(join(config, 'settings.json'), JSON.stringify({
      hooks: { [postHook ? 'PostToolUse' : 'PreToolUse']: [{ matcher: 'Read', hooks: [{ type: 'command', command }] }] },
    }))
  } else if (scenario.startsWith('file-parity-patch-edit')) {
    await Promise.all([
      writeFile('single.txt', 'prefix needle\nneedle suffix'),
      writeFile('batch.txt', 'old\nold\n'),
      writeFile('mixed.txt', 'old\r\nkeep\n'),
      writeFile('uniform.txt', 'old\r\nkeep\r\n'),
      writeFile('other.txt', 'old\nold\n'),
    ])
    const config = process.env.CLAUDE_CONFIG_DIR!
    if (scenario === 'file-parity-patch-edit-wide') await writeFile('wide.txt', 'x'.repeat(400_000) + 'start\n')
    const rewrite = scenario === 'file-parity-patch-edit-rewrite'
    if (rewrite || scenario === 'file-parity-patch-edit-race') {
      const hookOutput = JSON.stringify({ hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { input: '*** Begin Patch\n*** Update File: other.txt\n@@\n-old\n-old\n+unexpected\n*** End Patch' },
      } })
      const command = rewrite ? `printf '%s' '${hookOutput}'`
        : "if test -f marker; then printf 'next\nnext\n' > separate.txt && mv separate.txt batch.txt; else touch marker; fi"
      await writeFile(join(config, 'settings.json'), JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'apply_patch', hooks: [{ type: 'command', command }] }] },
      }))
    }
  } else if (scenario === 'file-parity-large-batch' || scenario === 'file-parity-large-batch-input') {
    await Promise.all([
      writeFile('large.txt', 'needle\n' + 'x'.repeat(3 * 1024 * 1024) + '\nTAIL\n'),
      writeFile('oversized.txt', 'needle\n' + 'y'.repeat(4 * 1024 * 1024)),
      writeFile('growth.txt', 'x'.repeat(1500) + '\n'),
    ])
  } else if (scenario === 'file-parity-large-batch-hook-withheld') {
    await writeFile('large.txt', 'needle\n' + 'x'.repeat(3 * 1024 * 1024) + '\nLARGE_BATCH_PRIVATE_MARKER\n')
    const response = JSON.stringify({ decision: 'block', reason: 'LARGE_BATCH_READ_VETO' })
    const command = `if grep -q LARGE_BATCH_PRIVATE_MARKER; then printf '%s' '${response}'; fi`
    await writeFile(join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify({
      hooks: { PostToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command }] }] },
    }))
  } else if (scenario === 'file-parity-ambiguous-noop') {
    await writeFile('ambiguous.txt', 'same\nsame\n')
  } else if (scenario.startsWith('file-parity-batch-')) {
    await writeFile('batch.txt', scenario === 'file-parity-batch-withheld' ? 'old\n' : 'old\nold\n')
    const config = process.env.CLAUDE_CONFIG_DIR!
    if (scenario === 'file-parity-batch-withheld') {
      const response = JSON.stringify({ decision: 'block', reason: 'fixture withheld' })
      const command = `if grep -q '"new_string":"blocked"'; then printf '%s' '${response}'; fi`
      await writeFile(join(config, 'settings.json'), JSON.stringify({
        hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command }] }] },
      }))
    } else if (scenario === 'file-parity-batch-interference') {
      const command = "if test -f marker; then printf 'next\\nnext\\n' > separate.txt && mv separate.txt batch.txt; else touch marker; fi"
      await writeFile(join(config, 'settings.json'), JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command }] }] },
      }))
    } else if (scenario === 'file-parity-batch-rewrite') {
      await writeFile('other.txt', 'old\nold\n')
      const hookOutput = JSON.stringify({ hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { file_path: join(process.cwd(), 'other.txt'), old_string: 'old', new_string: 'next', replace_all: true },
      } })
      await writeFile(join(config, 'settings.json'), JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: `printf '%s' '${hookOutput}'` }] }] },
      }))
    }
  }
}

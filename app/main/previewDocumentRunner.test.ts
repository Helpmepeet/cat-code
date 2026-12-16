import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createPreviewDocumentRunner } from './previewDocumentRunner.js'

const fixture = join(import.meta.dir, 'previewDocumentRunner.fixture.ts')
const input = (value: unknown) => ({ format: 'csv' as const, bytes: Buffer.from(JSON.stringify(value)) })

test.skipIf(process.platform !== 'darwin')('document sandbox blocks file writes and a listening network destination, excludes tokens, reuses idle workers and reaps on abort', async () => {
  const root=await mkdtemp(join(tmpdir(),'catcode-document-gate-'))
  const path=join(root,'unchanged.txt');await writeFile(path,'original')
  const server=createServer(socket=>socket.end())
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  const port=(server.address() as {port:number}).port
  const runner=createPreviewDocumentRunner({command:process.execPath,args:[fixture],cwd:root})
  const previous=process.env.PREVIEW_DOCUMENT_TEST_SECRET
  process.env.PREVIEW_DOCUMENT_TEST_SECRET='must-not-be-in-parser-env'
  try {
    // Positive control: the destination is listening and reachable outside the sandbox.
    await new Promise<void>((resolve,reject)=>{const socket=connect(port,'127.0.0.1',()=>{socket.destroy();resolve()});socket.once('error',reject)})
    const first=await runner.read(input({port,path}))
    expect(first.ok).toBe(true)
    if(!first.ok) throw new Error('Sandbox could not start; run outside the outer process sandbox')
    const observed=JSON.parse(first.table.rows[0]![0]!.text)
    expect(observed).toMatchObject({write:false,network:false})
    expect(observed.secret).toBeUndefined()
    expect(await readFile(path,'utf8')).toBe('original')
    const again=await runner.read(input({port,path}))
    expect(again.ok&&JSON.parse(again.table.rows[0]![0]!.text).pid).toBe(observed.pid)
    const hanging=runner.read(input({hang:true}))
    // Replacing a busy parse must kill it before a new worker can answer.
    await Bun.sleep(50)
    const replacement=runner.read(input({port,path}))
    expect(await hanging).toEqual({ok:false,reason:'cancelled'})
    const next=await replacement
    expect(next.ok).toBe(true)
    if(!next.ok) throw new Error('Replacement could not start')
    const pid=JSON.parse(next.table.rows[0]![0]!.text).pid
    expect(pid).not.toBe(observed.pid)
    expect(()=>process.kill(observed.pid,0)).toThrow()
    await runner.abort()
    expect(()=>process.kill(pid,0)).toThrow()
  } finally {
    await runner.abort();server.close();await rm(root,{recursive:true,force:true})
    if(previous===undefined)delete process.env.PREVIEW_DOCUMENT_TEST_SECRET
    else process.env.PREVIEW_DOCUMENT_TEST_SECRET=previous
  }
})

test.skipIf(process.platform !== 'darwin')('warm parser starts no idle RSS probes, expires, and enforces RSS limits after reuse', async () => {
  // Patch the built-in only inside this subprocess, not in the desktop test process.
  const script = `
    const assert = require('node:assert/strict');
    const cp = require('node:child_process');
    const execFile = cp.execFile;
    const probes = [];
    let mode = 'normal';
    cp.execFile = (command, args, options, callback) => {
      if (command !== '/bin/ps' || args[1] !== 'rss=') return execFile(command, args, options, callback);
      probes.push(Number(args[3]));
      const sampled = mode;
      return execFile(command, args, options, (error, stdout, stderr) => {
        if (sampled === 'unavailable') callback(new Error('RSS unavailable'), stdout, stderr);
        else callback(error, sampled === 'over budget' ? '524289' : stdout, stderr);
      });
    };
    require('node:module').syncBuiltinESMExports();
    const { createPreviewDocumentRunner } = await import(process.argv[1]);
    const runner = createPreviewDocumentRunner({ command: process.execPath, args: [process.argv[2]], cwd: process.cwd() }, { idleMs: 1000, requestMs: 1500 });
    const read = (value = {}) => runner.read({format: 'csv', bytes: Buffer.from(JSON.stringify(value))});
    const successfulPid = async () => {
      const reply = await read();
      assert(reply.ok, JSON.stringify(reply));
      return JSON.parse(reply.table.rows[0][0].text).pid;
    };
    const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code !== 'ESRCH') throw error; return false; } };
    try {
      const first = await successfulPid();
      let count = probes.length;
      assert.equal(probes.at(-1), first, 'a quick reply must still be sampled');
      await Bun.sleep(350);
      assert.equal(probes.length, count, 'no probes during warm idle');
      assert.equal(await successfulPid(), first, 'reuse before idle expiry');
      count = probes.length;
      const deadline = performance.now() + 1750;
      while (alive(first) && performance.now() < deadline) await Bun.sleep(25);
      assert(!alive(first), 'idle worker must exit without another request');
      assert.equal(probes.length, count, 'no probes through idle retirement');

      const next = await successfulPid();
      assert.notEqual(next, first, 'a new request starts a new worker after expiry');
      mode = 'over budget';
      count = probes.length;
      assert.deepEqual(await read({ hang: true }), { ok: false, reason: 'limit' });
      assert.equal(probes[count], next, 'an in-flight parse is sampled on the reused worker');
      assert.equal(probes.length, count + 1, 'an over-budget sample stops the worker before timeout');
      assert(!alive(next), 'over-budget worker is reaped');

      mode = 'normal';
      const fast = await successfulPid();
      mode = 'unavailable';
      assert.deepEqual(await read(), { ok: false, reason: 'failed' }, 'a quick reply is withheld without a good RSS sample');
      assert(!alive(fast), 'unsampled worker is reaped');
      mode = 'normal';
      const recovered = await successfulPid();
      await runner.abort();
      assert(!alive(recovered), 'shutdown reaps the current idle worker');
    } finally { await runner.abort(); }
  `
  await promisify(execFile)(process.execPath, ['-e', script, join(import.meta.dir, 'previewDocumentRunner.ts'), fixture], { timeout: 5500 })
}, 6500)

test.skipIf(process.platform !== 'darwin')('timeout and caller cancellation reap busy parsers before reuse', async () => {
  const runner = createPreviewDocumentRunner({ command: process.execPath, args: [fixture], cwd: process.cwd() }, { idleMs: 300, requestMs: 450 })
  const successfulPid = async () => {
    const reply = await runner.read(input({}))
    if (!reply.ok) throw new Error(JSON.stringify(reply))
    return JSON.parse(reply.table.rows[0]![0]!.text).pid
  }
  try {
    const first = await successfulPid()
    expect(await runner.read(input({ hang: true }))).toEqual({ ok: false, reason: 'limit' })
    expect(() => process.kill(first, 0)).toThrow()
    const second = await successfulPid()
    const controller = new AbortController()
    const busy = runner.read(input({ hang: true }), controller.signal)
    await Bun.sleep(25)
    controller.abort()
    expect(await busy).toEqual({ ok: false, reason: 'cancelled' })
    expect(() => process.kill(second, 0)).toThrow()

    const starting = runner.read(input({}))
    await Promise.resolve() // Let the operation enter the asynchronous executable lookup.
    await runner.abort()
    expect(await starting).toEqual({ ok: false, reason: 'cancelled' })
    expect(await successfulPid()).not.toBe(second)
  } finally { await runner.abort() }
})

import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Run the Electron mock in a child so its module binding cannot leak into other suites.
async function fixture(navigationWait?: 'reload' | 'history' | 'history-load' | 'navigate' | 'scoped' | 'retire') {
  const root = await mkdtemp(join(tmpdir(), 'browser-renderer-start-'))
  const source = `
    import { mock } from 'bun:test';
    import { strict as assert } from 'node:assert';
    import { EventEmitter } from 'node:events';
    const events = [];
    const surfaces = [];
    const bounds = [];
    const visibility = [];
    let failBounds = false, failVisible = false;
    let started = false;
    let activeIndex = 0;
    let finishHistory = true;
    const historyEntries = [{ id: 11, url: 'http://localhost:3000/same' }, { id: 12, url: 'http://localhost:3000/same' }];
    class Image {
      constructor(width, height, scale = 1) { this.width = width; this.height = height; this.scale = scale; }
      isEmpty() { return this.width === 0 || this.height === 0; }
      getSize() { return { width: this.width, height: this.height }; }
      resize({width, height}) { return new Image(width, height, this.scale); }
      toPNG() {
        const png = Buffer.alloc(24);
        png.writeUInt32BE(this.width * this.scale, 16);
        png.writeUInt32BE(this.height * this.scale, 20);
        return png;
      }
    }
    class Contents extends EventEmitter {
      debugger = Object.assign(new EventEmitter(), {
        attach() {},
        async sendCommand(method) {
          events.push(method);
          if (!started) throw new Error('CDP page command sent before renderer startup');
          if (method === 'Page.getNavigationHistory') return { currentIndex: activeIndex, entries: historyEntries };
          return {};
        },
      });
      async loadURL(url) { events.push('load:' + url); started = true; }
      reload() { events.push('reload'); }
      navigationHistory = {
        goToIndex: index => { events.push('index:' + index); activeIndex = index; if (finishHistory) this.emit('did-finish-load'); },
        canGoBack: () => activeIndex > 0,
        canGoForward: () => activeIndex < historyEntries.length - 1,
      };
      async capturePage() { return new Image(1400, 1400, 2); }
      getURL() { return 'about:blank'; }
      setWindowOpenHandler() {}
      isDestroyed() { return false; }
      close() {}
    }
    let beforeRequest;
    const partition = new Proxy({ protocol: { handle() {} }, webRequest: { onBeforeRequest(handler) { beforeRequest = handler; } } }, {
      get(target, key) { return target[key] ?? (() => {}); },
    });
    mock.module('electron', () => ({
      app: { getPath: () => process.env.BROWSER_RENDERER_TEST_ROOT },
      protocol: { registerSchemesAsPrivileged() {} },
      session: { fromPartition: () => partition },
      nativeImage: { createFromBuffer: (png, options) => new Image(png.readUInt32BE(16), png.readUInt32BE(20), options?.scaleFactor ?? 1) },
      BaseWindow: class {
        constructor(options) { this.options = options; surfaces.push(this); }
        contentView = {
          addChildView: child => { this.child = child; },
          removeChildView: child => { assert.equal(this.child, child); this.child = undefined; },
        }
        isDestroyed() { return !!this.destroyed; }
        destroy() { assert(!this.destroyed && !this.child); this.destroyed = true; }
      },
      WebContentsView: class {
        webContents = new Contents();
        getBounds() { return bounds.at(-1); }
        setBounds(rect) { bounds.push(rect); if (failBounds) throw new Error('bounds failed'); }
        setVisible(value) { visibility.push(value); if (failVisible) throw new Error('visible failed'); }
      },
    }));
    const { createBrowserPaneElectronAdapter, createBrowserPanePresentationNative } = await import(${JSON.stringify(new URL('./browserPaneElectron.ts', import.meta.url).pathname)});
    const { BrowserPanePolicy } = await import(${JSON.stringify(new URL('./browserPanePolicy.ts', import.meta.url).pathname)});
    const adapter = createBrowserPaneElectronAdapter();
    const policy = new BrowserPanePolicy({ folders: () => null, devOrigin: null });
    const view = await adapter.create('probe', policy);
    const hookEvents = [];
    view.setHooks({ navigated: replacedDocument => hookEvents.push('navigation:' + replacedDocument),
      loaded: () => hookEvents.push('loaded'), titleUpdated: () => hookEvents.push('title') });
    view.nativeView.webContents.emit('page-title-updated');
    view.nativeView.webContents.emit('did-navigate-in-page', {}, 'about:blank#child', false);
    view.nativeView.webContents.emit('did-navigate-in-page', {}, 'about:blank#main', true);
    view.nativeView.webContents.emit('did-navigate');
    view.nativeView.webContents.emit('did-finish-load');
    assert.deepEqual(hookEvents, ['title', 'navigation:false', 'navigation:true', 'loaded']);
    const firstEntry = await view.historyEntry();
    activeIndex = 1;
    const secondEntry = await view.historyEntry();
    assert.notEqual(firstEntry, secondEntry);
    await view.restoreHistoryEntry(firstEntry);
    assert.equal(activeIndex, 0);
    assert.equal(events.at(-1), 'index:0');
    await view.restoreHistoryEntry(secondEntry);
    assert.equal(activeIndex, 1);
    const navigationWait = ${JSON.stringify(navigationWait)};
    if (navigationWait && navigationWait !== 'retire') {
      const contents = view.nativeView.webContents;
      const nextTurn = () => new Promise(resolve => setImmediate(resolve));
      const completesThisTurn = navigation => Promise.race([navigation.then(() => true), nextTurn().then(() => false)]);
      const pageUrl = 'http://localhost:3000/same#state';
      const inPage = mainFrame => contents.emit('did-navigate-in-page', {}, pageUrl, mainFrame);
      const navEvents = ['did-start-navigation', 'did-navigate-in-page', 'did-finish-load', 'did-fail-load', 'will-prevent-unload'];
      const listenerCounts = () => navEvents.map(event => contents.listenerCount(event));
      const idleListeners = listenerCounts();
      if (navigationWait === 'navigate') {
        // The outgoing page's iframe changes history while the main request
        // is pending. Electron resolves loadURL on this child-frame event.
        contents.loadURL = async () => {
          contents.emit('did-start-navigation', {}, pageUrl, false, true);
          inPage(false);
        };
        const opening = view.navigate(pageUrl);
        assert.equal(await completesThisTurn(opening), false, 'iframe resolved direct navigation');
        inPage(true);
        assert.equal(await completesThisTurn(opening), false, 'startup hash change resolved direct navigation');
        contents.emit('did-finish-load');
        await opening;
        contents.loadURL = async () => {
          contents.emit('did-start-navigation', {}, pageUrl, true, true);
          inPage(true);
        };
        await view.navigate(pageUrl);
        contents.loadURL = async () => { throw new Error('direct load rejected') };
        await assert.rejects(view.navigate(pageUrl), /direct load rejected/);
      } else if (navigationWait === 'scoped') {
        const origin = 'http://localhost:3000';
        const same = origin + '/redirect';
        const other = 'http://localhost:3001/redirect';
        let current = origin + '/old';
        let stopped = 0;
        contents.getURL = () => current;
        contents.stop = () => { stopped++; };
        contents.loadURL = async () => { contents.emit('did-start-navigation', {}, pageUrl, false, true); };
        const redirectCancelled = (url, isMainFrame = true, eventName = 'will-redirect') => {
          let cancelled = false;
          contents.emit(eventName, { url, isMainFrame, preventDefault() { cancelled = true; } }, url);
          return cancelled;
        };
        const requestCancelled = (url, resourceType = 'mainFrame') => {
          let cancelled;
          beforeRequest({ url, resourceType }, result => { cancelled = result.cancel; });
          return cancelled;
        };
        const abort = new AbortController();
        const options = { sameOrigin: { origin, signal: abort.signal } };
        assert.equal(redirectCancelled(other), false, 'ordinary navigation policy changed');
        const opening = view.navigate(pageUrl, options);
        assert.equal(redirectCancelled(same), false);
        assert.equal(requestCancelled(same), false);
        assert.equal(redirectCancelled(other), true);
        assert.equal(redirectCancelled(other, true, 'will-navigate'), true);
        assert.equal(requestCancelled(other), true);
        assert.equal(redirectCancelled(other, false), false, 'subframe policy changed');
        assert.equal(requestCancelled(other, 'xhr'), false, 'subresource policy changed');
        assert.equal(requestCancelled('file:///tmp/page.html'), true);
        assert.equal(requestCancelled('http://user:pass@localhost:3000/secret'), true);
        current = same;
        contents.emit('did-finish-load');
        await opening;
        assert.equal(redirectCancelled(other), false, 'restriction outlived the approved load');
        const interrupted = view.navigate(pageUrl, options);
        const refused = assert.rejects(interrupted, /interrupted/);
        abort.abort();
        await refused;
        assert.equal(stopped, 1);
        assert.equal(requestCancelled(other), false, 'aborted restriction leaked to the next navigation');
      } else if (navigationWait === 'reload') {
        const reloading = view.reload();
        inPage(true);
        const finishedBeforeLoad = await completesThisTurn(reloading);
        contents.emit('did-finish-load');
        await reloading;
        assert.equal(finishedBeforeLoad, false, 'reload resolved before the main page finished loading');
      } else {
        finishHistory = false;
        const restoring = view.restoreHistoryEntry(firstEntry);
        await nextTurn();
        assert.equal(events.at(-1), 'index:0');
        let finishedOnSubframe = false;
        if (navigationWait === 'history-load') {
          contents.emit('did-start-navigation', {}, pageUrl, false, true);
        } else {
          inPage(false);
          finishedOnSubframe = await completesThisTurn(restoring);
        }
        inPage(true);
        const finishedOnMainFrame = await completesThisTurn(restoring);
        contents.emit('did-finish-load');
        await restoring;
        assert.equal(finishedOnSubframe, false, 'child frame resolved the main history navigation');
        assert.equal(finishedOnMainFrame, navigationWait === 'history', 'history must only end early for a same-document navigation');
        activeIndex = 1;
      }
      assert.deepEqual(listenerCounts(), idleListeners);
      const failing = view.reload();
      contents.emit('did-fail-load', {}, -2, 'subframe failed', pageUrl, false);
      const observedFailure = assert.rejects(failing, { message: 'Navigation failed (-3): main frame failed' });
      contents.emit('did-fail-load', {}, -3, 'main frame failed', pageUrl, true);
      await observedFailure;
      assert.deepEqual(listenerCounts(), idleListeners);
    }
    historyEntries.pop();
    await assert.rejects(view.restoreHistoryEntry(secondEntry), /no longer available/);
    await assert.rejects(view.restoreHistoryEntry('different-view:11'), /no longer available/);
    assert.deepEqual(events.filter(event => event.startsWith('load:')), ['load:about:blank']);
    const capture = await view.capturePage(2000000);
    const png = Buffer.from(capture.data, 'base64');
    const presentation = createBrowserPanePresentationNative();
    const owner = new EventEmitter();
    const unmount = presentation.prepareHidden(owner, view);
    const initial = surfaces[0];
    assert.equal(initial.options.show, false);
    assert.equal(initial.options.focusable, false);
    assert.equal(initial.child, view.nativeView);
    presentation.visible(view, false);
    assert.equal(visibility.at(-1), true);
    view.nativeView.webContents.emit('did-navigate');
    assert.deepEqual(bounds.at(-1), { x: 0, y: 0, width: 1024, height: 768 });
    unmount();
    assert.equal(visibility.at(-1), false);
    assert(initial.isDestroyed());
    assert.equal(owner.listenerCount('closed'), 0);
    const release = presentation.prepareHidden(owner, view);
    owner.emit('closed');
    assert(surfaces[1].isDestroyed());
    release();
    let zoom = 1.1;
    const window = { isDestroyed: () => false, contentView: { addChildView() {}, removeChildView() {} }, webContents: { getZoomFactor: () => zoom } };
    presentation.attach(window, view);
    const rect = { x: 100, y: 50, width: 600, height: 400 };
    presentation.bounds(view, rect);
    const converted = bounds.at(-1);
    presentation.visible(view, true);
    const counts = [bounds.length, visibility.length];
    presentation.bounds(view, { ...rect });
    presentation.visible(view, true);
    assert.deepEqual([bounds.length, visibility.length], counts);
    presentation.bounds(view, { ...rect, width: 601 });
    assert.equal(bounds.at(-1).width, 661);
    zoom = 1.25;
    presentation.bounds(view, rect);
    assert.deepEqual(bounds.at(-1), { x: 125, y: 63, width: 750, height: 500 });
    failBounds = true;
    assert.throws(() => presentation.bounds(view, { ...rect, x: 101 }));
    failBounds = false;
    const failedBoundsCount = bounds.length;
    presentation.bounds(view, { ...rect, x: 101 });
    assert.equal(bounds.length, failedBoundsCount + 1);
    failVisible = true;
    assert.throws(() => presentation.visible(view, false));
    failVisible = false;
    const failedVisibleCount = visibility.length;
    presentation.visible(view, false);
    assert.equal(visibility.length, failedVisibleCount + 1);
    presentation.detach(window, view);
    presentation.attach(window, view);
    const reattachCounts = [bounds.length, visibility.length];
    presentation.bounds(view, { ...rect, x: 101 });
    presentation.visible(view, false);
    assert.deepEqual([bounds.length, visibility.length], reattachCounts.map(n => n + 1));
    if (navigationWait === 'retire') {
      const retiredBeforeRequest = beforeRequest;
      const retiredContents = view.nativeView.webContents;
      const requestCancelled = handler => {
        let cancelled;
        handler({ url: historyEntries[0].url, resourceType: 'mainFrame' }, result => { cancelled = result.cancel; });
        return cancelled;
      };
      assert.equal(requestCancelled(retiredBeforeRequest), false);
      const hookCount = hookEvents.length;
      view.destroy();
      retiredContents.emit('page-title-updated');
      assert.equal(hookEvents.length, hookCount);
      assert.equal(requestCancelled(retiredBeforeRequest), true);
      const replacement = await adapter.create('probe', policy);
      assert.equal(requestCancelled(beforeRequest), false);
      view.destroy();
      assert.equal(requestCancelled(beforeRequest), false);
      retiredContents.emit('destroyed');
      assert.equal(requestCancelled(beforeRequest), false);
      assert.equal(requestCancelled(retiredBeforeRequest), true);
      replacement.nativeView.webContents.emit('destroyed');
      assert.equal(requestCancelled(beforeRequest), true);
    }
    view.nativeView.webContents = undefined;
    presentation.visible(view, true);
    assert.equal(visibility.at(-1), false);
    console.log(JSON.stringify({ events, capture, pixels: { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }, bounds: converted }));
  `
  try {
    const child = Bun.spawn([process.execPath, '-e', source], {
      stdout: 'pipe', stderr: 'pipe', env: { ...process.env, BROWSER_RENDERER_TEST_ROOT: root },
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(code, stderr).toBe(0)
    return JSON.parse(stdout) as { events: string[]; capture: { width: number; height: number }; pixels: { width: number; height: number }; bounds: { x: number; y: number; width: number; height: number } }
  } finally { await rm(root, { recursive: true, force: true }) }
}

test('a new browser view starts its blank renderer before sending CDP page commands', async () => {
  const { events } = await fixture()
  expect(events.indexOf('load:about:blank')).toBeGreaterThanOrEqual(0)
  expect(events.indexOf('load:about:blank')).toBeLessThan(events.indexOf('Page.enable'))
})

test('native operations deduplicate effective bounds and visibility, track zoom and geometry, and retry after failures or reattach', async () => {
  expect((await fixture()).bounds).toEqual({ x: 110, y: 55, width: 660, height: 440 })
})

test('Retina screenshots are capped in encoded pixels with matching image dimensions', async () => {
  const { capture, pixels } = await fixture()
  expect(pixels).toEqual({ width: capture.width, height: capture.height })
  expect(pixels.width * pixels.height).toBeLessThanOrEqual(2_000_000)
})

test('scoped navigation restricts only top-level redirects and releases the restriction on completion or cancellation', async () => {
  await fixture('scoped')
})

test('reload waits for the document load even when the page updates history during startup', async () => {
  await fixture('reload')
})

test('direct navigation waits past an outgoing subframe history update and propagates load failures', async () => {
  await fixture('navigate')
})

test('restoring main-frame history ignores same-document events from child frames', async () => {
  await fixture('history')
})

test('restoring history across documents waits for the document load', async () => {
  await fixture('history-load')
})

test('retiring a browser view releases its hooks and request policy without affecting a replacement', async () => {
  await fixture('retire')
})

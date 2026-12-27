import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BannerStack } from './BannerStack.js'
import { SidePaneShell } from './SidePaneShell.js'
import { Sidebar } from './Sidebar.js'
import { SubagentDock } from './SubagentDock.js'
import { TabBar } from './TabBar.js'
import { layoutBrowser, runLayoutBrowser } from './layoutBrowser.testSupport.js'

const noop = () => {}

test.skipIf(!layoutBrowser)('hover tabs preserve access to the chat dock, sidebar and right pane', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'workspace-tab-reveal-'))
  try {
    const markup = renderToStaticMarkup(
      <SidePaneShell>
        <TabBar overlay tabs={[]} fullscreenMedia={null}
          onSelect={noop} onClose={noop} onRestart={noop} onNewTab={noop} />
        <div className="relative flex min-h-0 flex-1">
          <Sidebar rows={[]} activeSessionId={null} activeView="chat" storage={null} menuActive
            onSelectView={noop} onSelectLive={noop} onRestore={noop} onOpenHistory={noop} />
          <div className="flex" data-window-panel>
            <div className="subagent-workspace">
              <div className="subagent-workspace-layout">
                <div className="subagent-parent">
                  <SubagentDock state={{ active: [], finished: [], chipFaces: [], nextUpdateAt: null }}
                    collapsed onCollapsedChange={noop} onClearFinished={noop} onOpenWorker={noop} onOpenWorkers={noop}
                    views={[{ kind: 'browser', label: 'Browser', detail: 'Local preview' }]} />
                  <div><button id="chat-control">Chat control</button></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </SidePaneShell>,
    )
    const notice = renderToStaticMarkup(<BannerStack
      banners={[{ id: 'retry', title: 'Could not stop the chat', tone: 'danger', actions: [{ key: 'retry', label: 'Retry' }] }]}
      onAction={noop} />)
    const css = (name: string) => readFileSync(new URL(`./${name}.css`, import.meta.url), 'utf8')
    const theme = css('theme')
    const dockBase = theme.slice(theme.indexOf('.subagent-dock {'), theme.indexOf('@keyframes subagent-resume-wash'))
    const file = join(scratch, 'workspace-tabs.html')
    writeFileSync(file, `<!doctype html><style>
      body { margin:0; }
      .h-10 { height:40px; } .w-12 { width:48px; } .sidebar-expanded { width:var(--sidebar-expanded-width); }
      .flex { display:flex; } .flex-1 { flex:1; } .relative { position:relative; }
      .items-center { align-items:center; } .justify-between { justify-content:space-between; }
      .flex-col { flex-direction:column; } .shrink-0 { flex-shrink:0; } .z-10 { z-index:10; }
      .overflow-hidden { overflow:hidden; }
      [data-window-panel] { flex:1; }
      #sidebar { width:360px; height:40px; }
      #chat-control { margin:44px 0 0 272px; }
      :root { --fullscreen-notch-left:46vw; --fullscreen-notch-top:45px; }
      ${['subagentSidePanel', 'subagentDock', 'sidePaneShell'].map(css).join('\n')}
      ${dockBase}
    </style>${markup}<template id="top-notice">${notice}</template><pre id="result"></pre><script>
      window.addEventListener('load', () => {
      const main = document.querySelector('.side-pane-shell-main');
      main.style.setProperty('--sidebar-expanded-width', '290px');
      const host = document.querySelector('.side-pane-shell-host');
      const reveal = document.querySelector('.workspace-tab-reveal');
      const bar = document.querySelector('[data-workspace-tab-bar]');
      const chat = document.querySelector('[data-window-panel]');
      const control = document.querySelector('#chat-control');
      const dock = document.querySelector('.subagent-dock');
      const expandDock = dock.querySelector('[aria-label="Show all"]');
      const rail = document.querySelector('aside[aria-label="Primary"]');
      const railHeader = rail.firstElementChild;
      const collapse = rail.querySelector('[aria-label="Collapse sidebar"]');
      const nativeWell = reveal.querySelector('.workspace-tab-drag-well');
      const atCenter = element => {
        const rect = element.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      };
      const sidebar = document.createElement('button');
      sidebar.id = 'sidebar';
      sidebar.textContent = 'Close sidebar';
      sidebar.className = 'subagent-shared-slot';
      host.append(sidebar);
      const settle = () => {
        getComputedStyle(bar).transform;
        [...bar.getAnimations({subtree:true}), ...rail.getAnimations()].forEach(animation => animation.finish());
      };
      const paint = () => ({
        opacity: Number(getComputedStyle(bar).opacity),
        chatTop: chat.getBoundingClientRect().top,
        railTop: rail.getBoundingClientRect().top,
        railHeaderStart: railHeader.firstElementChild.getBoundingClientRect().left,
        collapseClickable: collapse.contains(atCenter(collapse)),
        nativeWellOnTop: document.elementFromPoint(25, 20) === nativeWell,
        controlTop: control.getBoundingClientRect().top,
        dockClickable: expandDock.contains(atCenter(expandDock)),
        dockTopInChat: dock.getBoundingClientRect().top - chat.getBoundingClientRect().top,
        barBottom: bar.getBoundingClientRect().bottom,
        barLeft: bar.getBoundingClientRect().left,
        barRight: bar.getBoundingClientRect().right,
        railRight: rail.getBoundingClientRect().right,
        sidebarLeft: sidebar.getBoundingClientRect().left,
        sidebarTop: sidebar.getBoundingClientRect().top,
        sidebarClickable: document.elementFromPoint(sidebar.getBoundingClientRect().left + 10, sidebar.getBoundingClientRect().top + 10) === sidebar,
      });
      const hidden = paint();
      const hit = document.elementFromPoint(325, 38) === reveal;
      const pastTrigger = document.elementFromPoint(323, 48) === control;
      const well = getComputedStyle(nativeWell).display;
      nativeWell.remove();
      const withoutNativeWell = paint();
      reveal.append(nativeWell);
      // A text input matches :focus-visible without a native key event.
      const focusProbe = bar.appendChild(document.createElement('input'));
      focusProbe.focus({preventScroll:true});
      settle();
      const keyboard = { focusVisible: focusProbe.matches(':focus-visible'), opacity: paint().opacity };
      const focusDiagnostics = { documentFocused: document.hasFocus(), inputFocused: document.activeElement === focusProbe };
      focusProbe.remove();
      collapse.focus({preventScroll:true});
      settle();
      const browsing = paint();
      collapse.blur();
      settle();
      const pinnedIdle = paint();
      reveal.dataset.peek = '';
      settle();
      const peek = paint();
      delete reveal.dataset.peek;
      settle();
      const afterPeek = paint();
      reveal.dataset.actionsOpen = '';
      settle();
      const open = paint();
      const tabBesideRail = bar.contains(document.elementFromPoint(open.railRight + 5, 20));
      sidebar.remove();
      const unsplit = { barRight: paint().barRight, mainRight: main.getBoundingClientRect().right };
      chat.append(sidebar);
      delete reveal.dataset.actionsOpen;
      settle();
      const stacked = paint();
      host.append(sidebar);
      document.documentElement.dataset.macFullscreenNotch = '';
      settle();
      const notched = paint();
      delete document.documentElement.dataset.macFullscreenNotch;
      delete reveal.dataset.overlay;
      settle();
      const inFlow = paint();
      reveal.dataset.overlay = '';
      reveal.dataset.peek = '';
      rail.classList.remove('sidebar-expanded');
      rail.classList.add('w-12');
      settle();
      const collapsed = { ...paint(), tabsStart: bar.querySelector('[data-workspace-tab-well]').getBoundingClientRect().right };
      // Unnotched fullscreen removes the native well and inserts its Exit button.
      nativeWell.remove();
      const exitFullscreen = document.createElement('button');
      exitFullscreen.textContent = 'Exit fullscreen';
      bar.querySelector('[data-workspace-tab-well]').after(exitFullscreen);
      settle();
      const exitBounds = exitFullscreen.getBoundingClientRect();
      const fullscreen = { ...paint(), exitStart: exitBounds.left, exitLeftClickable:
        document.elementFromPoint(exitBounds.left + 4, exitBounds.top + 10) === exitFullscreen };
      chat.prepend(document.querySelector('#top-notice').content.cloneNode(true));
      const retry = chat.querySelector('button');
      settle();
      const notice = { ...paint(), retryClickable: retry.contains(atCenter(retry)) };
      document.querySelector('#result').textContent = JSON.stringify({ hidden, withoutNativeWell, hit, pastTrigger, well, keyboard, browsing, pinnedIdle, peek, afterPeek, open, tabBesideRail, unsplit, stacked, notched, inFlow, collapsed, fullscreen, notice, focusDiagnostics });
      });
    </script>`)
    const run = runLayoutBrowser(file, join(scratch, 'profile'), 1200)
    const output = run.stdout.match(new RegExp('<pre id="result">(.*?)</pre>'))?.[1]
    expect(output, run.diagnostics).toBeDefined()
    const result = JSON.parse(output!)
    expect(result.hidden).toMatchObject({ opacity: 0, chatTop: 0, railTop: 0, collapseClickable: true, nativeWellOnTop: true, barBottom: 0, sidebarTop: 0, sidebarClickable: true })
    expect(result.hidden.dockClickable).toBe(true)
    expect(result.hidden.railHeaderStart).toBeGreaterThanOrEqual(84)
    expect(result.withoutNativeWell).toMatchObject({ railTop: 0, collapseClickable: true })
    expect(result.withoutNativeWell.railHeaderStart).toBeLessThan(84)
    expect(result.hit).toBe(true)
    expect(result.pastTrigger).toBe(true)
    expect(result.well).toBe('block')
    expect(result.keyboard, JSON.stringify(result.focusDiagnostics)).toEqual({ focusVisible: true, opacity: 1 })
    expect(result.browsing).toMatchObject({ opacity: 1, collapseClickable: true })
    expect(result.pinnedIdle.opacity).toBe(0)
    expect(result.peek).toMatchObject({ opacity: 1, chatTop: 0, collapseClickable: true })
    expect(result.afterPeek.opacity).toBe(0)
    expect(result.open).toMatchObject({ opacity: 1, barBottom: 40, chatTop: 0, railTop: 0, nativeWellOnTop: true, collapseClickable: true, sidebarTop: 0, sidebarClickable: true })
    expect(result.open.dockClickable).toBe(true)
    expect(result.open.dockTopInChat).toBeGreaterThanOrEqual(result.open.barBottom)
    expect(result.open.barLeft).toBe(result.open.railRight)
    expect(result.tabBesideRail).toBe(true)
    expect(result.fullscreen).toMatchObject({ railTop: 0, railRight: 48, barBottom: 40, exitLeftClickable: true })
    expect(result.fullscreen.exitStart).toBe(result.fullscreen.railRight)
    expect(result.collapsed).toMatchObject({ barBottom: 40, nativeWellOnTop: true, railTop: 0, tabsStart: 84 })
    expect(result.collapsed.barLeft).toBe(result.collapsed.railRight)
    expect(result.open.controlTop).toBe(result.hidden.controlTop)
    expect(result.open.barRight).toBe(result.open.sidebarLeft)
    expect(result.unsplit.barRight).toBe(result.unsplit.mainRight)
    expect(result.stacked).toMatchObject({ opacity: 1, barBottom: 40, chatTop: 40, railTop: 40, collapseClickable: true })
    expect(result.notched).toMatchObject({ opacity: 1, barBottom: 45, chatTop: 45, railTop: 45, sidebarTop: 45, collapseClickable: true })
    expect(result.inFlow).toMatchObject({ opacity: 1, barBottom: 40, chatTop: 40, railTop: 40, collapseClickable: true })
    expect(result.inFlow.dockTopInChat).toBe(12)
    expect(result.notice).toMatchObject({ opacity: 1, barBottom: 40, chatTop: 40, retryClickable: true })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)

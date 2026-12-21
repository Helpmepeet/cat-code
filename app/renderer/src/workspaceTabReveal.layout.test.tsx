import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SidePaneShell } from './SidePaneShell.js'
import { TabBar } from './TabBar.js'
import { layoutBrowser, runLayoutBrowser } from './layoutBrowser.testSupport.js'

const noop = () => {}

test.skipIf(!layoutBrowser)('revealed tabs cover chat without shifting it or covering the side pane', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'workspace-tab-reveal-'))
  try {
    const markup = renderToStaticMarkup(
      <SidePaneShell>
        <TabBar overlay tabs={[]} fullscreenMedia={null}
          onSelect={noop} onClose={noop} onRestart={noop} onNewTab={noop} />
        <div data-window-panel><button id="chat-control">Chat control</button><input id="focus-origin" /></div>
      </SidePaneShell>,
    )
    const css = readFileSync(new URL('./sidePaneShell.css', import.meta.url), 'utf8')
    const file = join(scratch, 'workspace-tabs.html')
    writeFileSync(file, `<!doctype html><style>
      body { margin:0; }
      .h-10 { height:40px; }
      [data-window-panel] { flex:1; }
      #sidebar { width:360px; height:40px; }
      #chat-control { margin:24px 0 0 112px; }
      :root { --fullscreen-notch-left:46vw; --fullscreen-notch-top:45px; }
      ${css}
    </style>${markup}<pre id="result"></pre><script>
      const main = document.querySelector('.side-pane-shell-main');
      const host = document.querySelector('.side-pane-shell-host');
      const reveal = document.querySelector('.workspace-tab-reveal');
      const bar = document.querySelector('[data-workspace-tab-bar]');
      const chat = document.querySelector('[data-window-panel]');
      const control = document.querySelector('#chat-control');
      const sidebar = document.createElement('button');
      sidebar.id = 'sidebar';
      sidebar.textContent = 'Close sidebar';
      sidebar.className = 'subagent-shared-slot';
      host.append(sidebar);
      const settle = () => {
        getComputedStyle(bar).transform;
        bar.getAnimations().forEach(animation => animation.finish());
      };
      const paint = () => ({
        opacity: Number(getComputedStyle(bar).opacity),
        chatTop: chat.getBoundingClientRect().top,
        controlTop: control.getBoundingClientRect().top,
        barBottom: bar.getBoundingClientRect().bottom,
        barRight: bar.getBoundingClientRect().right,
        sidebarLeft: sidebar.getBoundingClientRect().left,
        sidebarTop: sidebar.getBoundingClientRect().top,
        sidebarClickable: document.elementFromPoint(sidebar.getBoundingClientRect().left + 10, sidebar.getBoundingClientRect().top + 10) === sidebar,
      });
      const hidden = paint();
      const hit = document.elementFromPoint(115, 9) === reveal;
      const pastTrigger = document.elementFromPoint(118, 28) === control;
      const well = getComputedStyle(reveal.querySelector('.workspace-tab-drag-well')).display;
      // Seed focus from a text input, which is focus-visible in Chromium even
      // when the headless window starts without keyboard modality.
      document.querySelector('#focus-origin').focus({preventScroll:true});
      bar.querySelector('button').focus({preventScroll:true, focusVisible:true});
      settle();
      const keyboard = { focusVisible: bar.querySelector('button').matches(':focus-visible'), opacity: paint().opacity };
      bar.querySelector('button').blur();
      reveal.dataset.actionsOpen = '';
      settle();
      const open = paint();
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
      document.querySelector('#result').textContent = JSON.stringify({ hidden, hit, pastTrigger, well, keyboard, open, unsplit, stacked, notched });
    </script>`)
    const run = runLayoutBrowser(file, join(scratch, 'profile'), 1200)
    const output = run.stdout.match(new RegExp('<pre id="result">(.*?)</pre>'))?.[1]
    expect(output, run.diagnostics).toBeDefined()
    const result = JSON.parse(output!)
    expect(result.hidden).toMatchObject({ opacity: 0, chatTop: 0, barBottom: 0, sidebarTop: 0, sidebarClickable: true })
    expect(result.hit).toBe(true)
    expect(result.pastTrigger).toBe(true)
    expect(result.well).toBe('block')
    expect(result.keyboard).toEqual({ focusVisible: true, opacity: 1 })
    expect(result.open).toMatchObject({ opacity: 1, barBottom: 40, chatTop: 0, sidebarTop: 0, sidebarClickable: true })
    expect(result.open.controlTop).toBe(result.hidden.controlTop)
    expect(result.open.barRight).toBe(result.open.sidebarLeft)
    expect(result.unsplit.barRight).toBe(result.unsplit.mainRight)
    expect(result.stacked).toMatchObject({ opacity: 1, barBottom: 40, chatTop: 40 })
    expect(result.notched).toMatchObject({ opacity: 1, barBottom: 45, chatTop: 45, sidebarTop: 45 })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

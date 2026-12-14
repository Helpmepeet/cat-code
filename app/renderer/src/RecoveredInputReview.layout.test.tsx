import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { layoutBrowser, runLayoutBrowser } from './layoutBrowser.testSupport.js'

test.skipIf(!layoutBrowser)('opening saved messages at the bottom of a long chat reveals the actions without stealing focus', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'saved-message-layout-'))
  const sourcePath = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)))
  try {
    const entry = join(scratch, 'entry.ts')
    writeFileSync(entry, `
      import { createElement } from ${sourcePath('../../node_modules/react/index.js')};
      import { createRoot } from ${sourcePath('../../node_modules/react-dom/client.js')};
      import { flushSync } from ${sourcePath('../../node_modules/react-dom/index.js')};
      import { RecoveredInputReview } from ${sourcePath('./RecoveredInputReview.tsx')};
      const transcript = document.querySelector('main');
      flushSync(() => createRoot(document.querySelector('#recovery')).render(createElement(RecoveredInputReview, {
        total: 2,
        inputs: [{ id: 'first', text: 'then stop' }, { id: 'second', text: 'Another saved message' }],
        onReview() {}, onRemove() {},
      })));
      const details = transcript.querySelector('details');
      const summary = details.querySelector('summary');
      transcript.scrollTop = transcript.scrollHeight;
      summary.focus({ preventScroll: true });
      const initialScroll = transcript.scrollTop;
      details.addEventListener('toggle', () => {
        const viewport = transcript.getBoundingClientRect();
        const fullyVisible = element => {
          const bounds = element.getBoundingClientRect();
          return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom;
        };
        document.querySelector('#result').textContent = JSON.stringify({
          open: details.open,
          scrolled: transcript.scrollTop > initialScroll,
          explanationVisible: fullyVisible(details.querySelector('p')),
          actionsVisible: [...details.querySelectorAll('li:first-child button')].every(fullyVisible),
          focusRetained: document.activeElement === summary,
        });
      }, { once: true });
      summary.click();
    `)
    const built = await Bun.build({ entrypoints: [entry], outdir: scratch, target: 'browser', format: 'iife' })
    expect(built.success, built.logs.join('\n')).toBe(true)
    const script = pathToFileURL(built.outputs[0]!.path).href
    const file = join(scratch, 'fixture.html')
    writeFileSync(file, `<!doctype html><meta charset="utf-8"><style>
      main { width: 400px; height: 360px; overflow: auto; overflow-anchor: none; }
      .history { height: 2000px; }
      details, li { padding: 8px; }
      .flex { display: flex; }
      .flex-col { flex-direction: column; }
    </style><main><div class="history"></div><div id="recovery"></div></main>
    <pre id="result"></pre><script src="${script}"></script>`)
    const run = runLayoutBrowser(file, join(scratch, 'profile'), 500)
    const output = run.stdout.match(/<pre id="result">(.+?)<\/pre>/)?.[1]
    expect(output, run.diagnostics).toBeDefined()
    expect(JSON.parse(output!)).toEqual({
      open: true, scrolled: true, explanationVisible: true, actionsVisible: true, focusRetained: true,
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 25_000)

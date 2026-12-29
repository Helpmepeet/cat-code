import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { layoutBrowser, runLayoutBrowser } from './layoutBrowser.testSupport.js'

test.skipIf(!layoutBrowser)('the outline lens preserves the uniform tick layout before focus and after release', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'outline-lens-layout-'))
  try {
    const entry = join(scratch, 'entry.ts')
    const lensPath = JSON.stringify(fileURLToPath(new URL('./transcriptOutlineLens.ts', import.meta.url)))
    writeFileSync(entry, `
      import { mountTranscriptOutlineLens } from ${lensPath};
      const rail = document.querySelector('#lens .transcript-outline-rail');
      const reference = document.querySelector('#reference .transcript-outline-rail');
      const appendTick = (container, index) => {
        const tick = document.createElement('button');
        tick.type = 'button';
        tick.className = 'transcript-outline-tick';
        tick.dataset.index = String(index);
        container.append(tick);
      };
      const results = [];
      for (const [count, height] of [[513, 700], [735, 749], [736, 749], [822, 548], [1025, 606]]) {
        for (const el of [rail, reference]) el.style.height = height + 'px';
        for (let i = rail.children.length; i < count; i++) {
          appendTick(rail, i);
          appendTick(reference, i);
        }
        const pitch = height / count;
        const referenceTicks = [...reference.children];
        let start = 0;
        referenceTicks.forEach((tick, index) => {
          const mark = (index + .5) * pitch;
          const end = index === count - 1 ? pitch * count : (mark + (index + 1.5) * pitch) / 2;
          tick.style.top = start + 'px';
          tick.style.height = end - start + 'px';
          tick.style.setProperty('--outline-mark-y', mark - start + 'px');
          start = end;
        });
        const ticks = [...rail.children];
        const lens = mountTranscriptOutlineLens(rail, () => {});
        const differences = () => ticks.filter((tick, index) => {
          const actual = tick.getBoundingClientRect();
          const expected = referenceTicks[index].getBoundingClientRect();
          return actual.top !== expected.top || actual.height !== expected.height;
        }).length;
        const elementsRetained = () => rail.children.length === ticks.length &&
          ticks.every((tick, index) => rail.children[index] === tick);
        const before = differences();
        const originalHeight = ticks[310].getBoundingClientRect().height;
        lens.focus(310);
        const expanded = ticks[310].getBoundingClientRect().height > originalHeight;
        const retainedOnFocus = elementsRetained();
        lens.release();
        results.push({ before, after: differences(), expanded,
          retained: retainedOnFocus && elementsRetained() });
        lens.dispose();
      }
      document.querySelector('#result').textContent = JSON.stringify(results);
    `)
    const built = await Bun.build({ entrypoints: [entry], outdir: scratch, target: 'browser', format: 'iife' })
    expect(built.success, built.logs.join('\n')).toBe(true)
    const script = pathToFileURL(built.outputs[0]!.path).href
    const file = join(scratch, 'fixture.html')
    const css = readFileSync(new URL('./transcriptOutline.css', import.meta.url), 'utf8')
    writeFileSync(file, `<!doctype html><meta charset="utf-8"><style>
      ${css}
      *, *::before, *::after { box-sizing: border-box; transition: none !important }
      #lens, #reference { position: absolute; top: 0; width: 52px; height: 781px }
      #lens { left: 0 }
      #reference { left: 100px }
    </style>
    <div id="lens" class="transcript-outline"><nav class="transcript-outline-rail"></nav></div>
    <div id="reference" class="transcript-outline"><nav class="transcript-outline-rail"></nav></div>
    <pre id="result"></pre><script src="${script}"></script>`)
    const run = runLayoutBrowser(file, join(scratch, 'profile'), 500)
    const output = run.stdout.match(/<pre id="result">(.+?)<\/pre>/)?.[1]
    expect(output, run.diagnostics).toBeDefined()
    expect(JSON.parse(output!)).toEqual(Array(5).fill({
      before: 0, after: 0, expanded: true, retained: true,
    }))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 25_000)

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Pillow handles alpha-aware cropping/resampling; cwebp preserves the resized alpha
// losslessly. Local PNGs can rebuild the WebPs. A checkout may ship only WebPs.
const result = spawnSync('uv', [
  'run', '--offline', '--with', 'pillow', 'python', '-c', String.raw`
import pathlib, re, subprocess, sys, tempfile
from PIL import Image

root = pathlib.Path(sys.argv[1])
check = '--check' in sys.argv[2:]
module = root / 'app/renderer/src/generatedWelcomeCats.ts'
names = re.findall(r"generated-welcome-cats/([\w-]+)\.webp'", module.read_text())
folder = module.parent / 'assets/generated-welcome-cats'
source_bytes = paired_display_bytes = display_bytes = 0
with tempfile.TemporaryDirectory() as temporary:
    for name in names:
        source = folder / (name + '.png')
        target = folder / (name + '.webp')
        prepared = None
        if source.is_file():
            with Image.open(source) as image:
                prepared = image.convert('RGBA')
            bounds = prepared.getchannel('A').getbbox()
            assert bounds is not None, name
            prepared = prepared.crop(bounds)
            # Two device pixels per CSS pixel in the 248 x 211 hero slot.
            prepared.thumbnail((496, 422), Image.Resampling.LANCZOS)
            # Resampling can erase isolated subpixel alpha at the source edges.
            prepared = prepared.crop(prepared.getchannel('A').getbbox())
            if not check:
                resized = pathlib.Path(temporary) / (name + '.png')
                prepared.save(resized)
                subprocess.run(['cwebp', '-quiet', '-q', '85', '-m', '6',
                                '-alpha_q', '100', '-exact', str(resized),
                                '-o', str(target)], check=True)
        with Image.open(target) as display:
            assert display.format == 'WEBP', name
            assert display.width <= 496 and display.height <= 422, (name, display.size)
            alpha = display.convert('RGBA').getchannel('A')
            if prepared is not None:
                assert display.size == prepared.size, (name, display.size, prepared.size)
                assert alpha.tobytes() == prepared.getchannel('A').tobytes(), name
            box = alpha.getbbox()
            assert box is not None, name
            margins = (box[0], box[1], display.width-box[2], display.height-box[3])
            assert max(margins) <= 2, (name, margins)
            assert alpha.getextrema()[0] == 0, (name, 'missing transparency')
            size = target.stat().st_size
            print(f'{name}: {display.width}x{display.height}, alpha margins {margins}, {size} bytes')
        if prepared is not None:
            source_bytes += source.stat().st_size
            paired_display_bytes += size
        display_bytes += size
if source_bytes:
    assert paired_display_bytes < source_bytes / 10, (source_bytes, paired_display_bytes)
print(f'Display: {len(names)} WebPs, {display_bytes} bytes total')
`, fileURLToPath(new URL('../../', import.meta.url)), ...process.argv.slice(2),
], { stdio: 'inherit' })
if (result.error) throw result.error
process.exit(result.status ?? 1)

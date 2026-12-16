/**
 * Compare two screenshot sets and report the percent of differing pixels per page.
 *
 *   node test/visual/compare.js before-bs3 after-1a [--threshold 0.1]
 *
 * Writes diff images to test/visual/screenshots/diff-<a>-vs-<b>/<viewport>/<page>.png
 * Pages whose heights differ are reported as SIZE (layout shift), not pixel-diffed.
 */
const fs = require('fs')
const path = require('path')
const { PNG } = require('pngjs')
const pixelmatch = require('pixelmatch')

const [a, b] = process.argv.slice(2)
if (!a || !b) { console.error('usage: compare.js <labelA> <labelB>'); process.exit(1) }
const root = path.join(__dirname, 'screenshots')
const rows = []

for (const vp of fs.readdirSync(path.join(root, a)).filter(f => !f.startsWith('.'))) {
  for (const file of fs.readdirSync(path.join(root, a, vp)).filter(f => f.endsWith('.png'))) {
    const pb = path.join(root, b, vp, file)
    if (!fs.existsSync(pb)) { rows.push([vp, file, 'MISSING in ' + b]); continue }
    const imgA = PNG.sync.read(fs.readFileSync(path.join(root, a, vp, file)))
    const imgB = PNG.sync.read(fs.readFileSync(pb))
    if (imgA.width !== imgB.width || imgA.height !== imgB.height) {
      rows.push([vp, file, `SIZE ${imgA.width}x${imgA.height} -> ${imgB.width}x${imgB.height}`]); continue
    }
    const diff = new PNG({ width: imgA.width, height: imgA.height })
    const n = pixelmatch(imgA.data, imgB.data, diff.data, imgA.width, imgA.height, { threshold: 0.1 })
    const out = path.join(root, `diff-${a}-vs-${b}`, vp, file)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, PNG.sync.write(diff))
    rows.push([vp, file, `${(100 * n / (imgA.width * imgA.height)).toFixed(2)}% differ`])
  }
}
for (const r of rows) console.log(r[0].padEnd(8), r[1].padEnd(42), r[2])

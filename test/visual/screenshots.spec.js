/**
 * Visual baseline capture for the Bootstrap 3 -> 5 migration.
 *
 *   VISUAL_LABEL=before-bs3 yarn visual            # capture all pages
 *   VISUAL_LABEL=before-bs3 yarn visual -g explore  # subset
 *
 * Output: test/visual/screenshots/<label>/<viewport>/<page>.png
 * Compare two labels with: node test/visual/compare.js before-bs3 after-bs5
 */
const { test } = require('@playwright/test')
const fs = require('fs')
const path = require('path')
const { pages } = require('./pages')

const label = process.env.VISUAL_LABEL || 'current'
const authFile = path.join(__dirname, '.auth', 'user.json')

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 }
}

// freeze anything that moves so screenshots are comparable run-to-run
const STABILIZE_CSS = `
  *, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
  .plotly .modebar, .modebar-container { display: none !important; }
`

for (const [vpName, viewport] of Object.entries(VIEWPORTS)) {
  test.describe(vpName, () => {
    test.use({ viewport })

    for (const def of pages) {
      test(def.name, async ({ browser }) => {
        test.skip(def.auth && !fs.existsSync(authFile), 'no saved login; run node test/visual/save-auth.js')
        const context = await browser.newContext({
          viewport,
          ignoreHTTPSErrors: true,
          reducedMotion: 'reduce',
          baseURL: process.env.SCP_BASE_URL || 'https://localhost:3000/single_cell/',
          storageState: def.auth ? authFile : undefined
        })
        const page = await context.newPage()
        const url = (def.urlFn ? await def.urlFn(page) : def.url).replace(/^\//, '')
        await page.goto(url, { waitUntil: 'networkidle' })
        const readies = [].concat(def.ready)
        await page.locator(readies.join(', ')).first().waitFor({ state: 'visible', timeout: 20_000 })
        await page.addStyleTag({ content: STABILIZE_CSS })
        if (def.setup) { await def.setup(page) }
        await page.waitForLoadState('networkidle')
        await page.waitForTimeout(1500) // let plots/legends/modals settle
        const out = path.join(__dirname, 'screenshots', label, vpName, `${def.name}.png`)
        fs.mkdirSync(path.dirname(out), { recursive: true })
        await page.screenshot({ path: out, fullPage: true })
        await context.close()
      })
    }
  })
}

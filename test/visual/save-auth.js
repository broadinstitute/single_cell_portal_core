/**
 * One-time (per session expiry) login helper for visual baselines.
 *
 * Opens a headed Chromium at the local portal, waits for you to complete the Google
 * OAuth sign-in by hand, then saves cookies to test/visual/.auth/<name>.json (gitignored).
 *
 * Usage: node test/visual/save-auth.js [name]     (default name: user)
 */
const { chromium } = require('@playwright/test')
const fs = require('fs')
const path = require('path')

const name = process.argv[2] || 'user'
const baseUrl = process.env.SCP_BASE_URL || 'https://localhost:3000/single_cell'
const outFile = path.join(__dirname, '.auth', `${name}.json`)

;(async () => {
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  const browser = await chromium.launch({ headless: false })
  const context = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await context.newPage()
  await page.goto(baseUrl)
  console.log(`Sign in to the portal in the browser window (5 minute limit)...`)
  // the nav only renders a sign-out link once authenticated
  await page.waitForSelector('a[href*="sign_out"]', { state: 'attached', timeout: 5 * 60 * 1000 })
  await context.storageState({ path: outFile })
  console.log(`Saved session to ${outFile}`)
  await browser.close()
})().catch(err => { console.error(err); process.exit(1) })

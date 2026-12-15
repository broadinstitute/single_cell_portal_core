// Playwright config for before/after Bootstrap migration screenshots.
// Run with: yarn visual --label before-bs3   (see test/visual/README.md)
const { defineConfig } = require('@playwright/test')
const fs = require('fs')
const path = require('path')

const authFile = path.join(__dirname, '.auth', 'user.json')

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: /.*\.spec\.js/,
  outputDir: path.join(__dirname, '.results'),
  timeout: 120_000,
  workers: 1, // one shared local server; keeps ordering/stability simple
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.SCP_BASE_URL || 'https://localhost:3000/single_cell',
    ignoreHTTPSErrors: true,
    reducedMotion: 'reduce',
    storageState: fs.existsSync(authFile) ? authFile : undefined
  }
})

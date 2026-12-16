/**
 * Page list for before/after Bootstrap screenshots.
 *
 * Each entry: { name, url | urlFn, auth, ready, setup }
 *   auth:  true  -> uses saved storage state (test/visual/.auth/user.json), false -> anonymous
 *   ready: selector (or array) that must be visible before capture
 *   setup: optional async (page) => {} run after load, e.g. to open a modal
 *
 * Study accessions/names assume the local dev data described in README.md.
 */
const PUBLIC_STUDY = '/study/SCP193/lungmap-de-test'
const PRIVATE_STUDY = '/study/SCP194/scanvi-test-outputs'

const PLOT = '.plot-container .gl-canvas, .plot-container svg.main-svg'
const MODAL = '.modal.in, .modal.show'

// resolves a study's internal id from the edit link on its public page (works for BS3 and BS5)
async function studyId(page, studyPath) {
  await page.goto(`.${studyPath}`, { waitUntil: 'domcontentloaded' })
  const href = await page.locator('a[href*="/studies/"][href$="/edit"]').first().getAttribute('href')
  return href.match(/studies\/([0-9a-f]{24})/)[1]
}

const pages = [
  // ---- public ----
  { name: 'home-search', url: '/', auth: false, ready: '.study-results-container, .results-panel, #search-results-container, .study-panel' },
  { name: 'home-gene-search', url: '/app/genes', auth: false, ready: 'input[type=text]' },
  { name: 'study-overview', url: `${PUBLIC_STUDY}#study-summary`, auth: true, ready: 'h1:has-text("LungMAP")' },
  { name: 'explore-cluster', url: `${PUBLIC_STUDY}#study-visualize`, auth: false, ready: PLOT },
  { name: 'explore-gene-scatter', url: `${PUBLIC_STUDY}?genes=SFTPC#study-visualize`, auth: false, ready: PLOT },
  { name: 'explore-dotplot', url: `${PUBLIC_STUDY}?genes=SFTPC,AGER,PECAM1#study-visualize`, auth: false, ready: '#dotplot-1' },
  { name: 'explore-heatmap', url: `${PUBLIC_STUDY}?genes=SFTPC,AGER,PECAM1#study-visualize`, auth: false, ready: '#dotplot-1',
    setup: async page => { await page.locator('li.heatmap-tab-anchor a').click(); await page.waitForSelector('li.heatmap-tab-anchor.active'); await page.waitForTimeout(4000) } },
  { name: 'explore-de-panel', url: `${PUBLIC_STUDY}#study-visualize`, auth: false, ready: PLOT,
    setup: async page => { await page.locator('button.differential-expression').click(); await page.getByText('Compare one group to the rest').waitFor() } },
  { name: 'explore-cell-filtering', url: `${PUBLIC_STUDY}#study-visualize`, auth: false, ready: PLOT,
    setup: async page => { await page.locator('button:has-text("Filter plotted cells")').click(); await page.waitForTimeout(3000) } },
  { name: 'explore-tooltip', url: `${PUBLIC_STUDY}#study-visualize`, auth: false, ready: PLOT,
    setup: async page => { await page.locator('a.help-icon[data-toggle="tooltip"], a.help-icon[data-bs-toggle="tooltip"]').first().hover(); await page.waitForSelector('.tooltip', { timeout: 10_000 }) } },
  { name: 'study-download-tab', url: `${PUBLIC_STUDY}#study-download`, auth: true, ready: '#study-download' },

  // ---- signed in (study owner / admin) ----
  { name: 'private-study-explore', url: `${PRIVATE_STUDY}#study-visualize`, auth: true, ready: PLOT },
  { name: 'my-studies', url: '/studies', auth: true, ready: '#wrap h1, #wrap table' },
  { name: 'my-studies-react', url: '/app/studies', auth: true, ready: '#wrap' },
  { name: 'study-settings-edit', urlFn: async page => `/studies/${await studyId(page, PUBLIC_STUDY)}/edit`, auth: true, ready: '#wrap form' },
  { name: 'study-upload-wizard', urlFn: async page => `/studies/${await studyId(page, PUBLIC_STUDY)}/upload`, auth: true, ready: '#wrap form' },
  { name: 'study-usage-stats', urlFn: async page => `/studies/${await studyId(page, PUBLIC_STUDY)}/usage_stats`, auth: true, ready: '#wrap h3' },
  { name: 'new-study', url: '/studies/new', auth: true, ready: '#wrap form' },
  { name: 'user-annotations', url: '/user_annotations', auth: true, ready: '#wrap h1' },

  // ---- admin (DataTables-heavy) ----
  { name: 'admin-home', url: '/admin', auth: true, ready: '#wrap h1' },
  { name: 'admin-reports', url: '/reports', auth: true, ready: '#wrap h1' },
  { name: 'admin-feature-flags', url: '/feature_flags', auth: true, ready: '#wrap h1' },
  { name: 'admin-feature-announcements', url: '/feature_announcements', auth: true, ready: '#wrap h1' }
]

module.exports = { pages, MODAL }

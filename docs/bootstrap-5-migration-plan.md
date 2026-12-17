# Bootstrap 3 → 5.3 migration plan

Status: planning (branch `jb-bootstrap-update`). Last updated 2026-12-15.

## Goal

Move from Bootstrap 3.4.1 (`bootstrap-sass` gem, git-sourced) to the latest stable Bootstrap 5.3.x, delivered via yarn and Vite. This includes upgrading `react-bootstrap` (0.33 → 2.x), replacing Bootstrap 3-specific plugins, and migrating ERB/JS markup to Bootstrap 5 classes and `data-bs-*` attributes. A look refresh is in scope, but overall layout spacing should not change much.

## Decisions made

- **Source:** yarn + Vite (`bootstrap`, `@popperjs/core`). No CDN, no gem. Dart Sass compiles it, because Sprockets' sassc cannot compile Bootstrap 5.
- **Look:** the update includes a visual refresh. There is no legacy-look toggle. Keep layout spacing roughly stable.
- **Strategy:** multiple PRs, not one. The version flip (PR 1b) cannot be split, because Bootstrap 3 and 5 class names collide and `react-bootstrap` 2 requires Bootstrap 5 CSS. Everything around it is split into small, individually deployable PRs.
- **Integration branch:** All PRs merge into a long-lived `bootstrap-5-migration` branch, not `development`. That branch can be deployed to staging for testing while `development` stays on Bootstrap 3 for side-by-side comparison. Each PR is still tested and reviewed individually; one final PR merges `bootstrap-5-migration` into `development`. Keep the branch current by merging `development` into it regularly.
- **Regression net:** Playwright before/after screenshots (there is no other automated coverage for ERB/CSS).
- **Auth for screenshots:** saved Playwright storage state (Google OAuth cannot be scripted).

- **Sync is out of scope.** The study sync feature (`studies#sync_study` and its views: `sync_study.html.erb`, `_synced_*_form.html.erb`, `_sync_notice_modal.html.erb`, `sync_*.js.erb`, `update_study_file_from_sync.js.erb`) will be retired, so it is excluded from the screenshot baseline and from markup migration. Shared partials (e.g. `_study_file_form`, `_taxon_fields`) that sync reuses are still migrated as part of their other uses. Delete the sync-only views from the migration checklist and don't spend effort on them; if the feature is still live at PR 6, run a quick smoke check only.

## Scope snapshot (from grep, Dec 2026)

- 237 ERB views; `data-toggle` in 44 views and 28 JS files; `form-group` in 65 views; `col-xs-*` in 30; `btn-default` in 21; `label label-*` in 22; `well` in 21; `pull-left`/`pull-right` in 15; `panel-*` in 3 views and 9 JS files.
- `react-bootstrap` 0.33 used in ~36 JSX files (`Modal`, `Button`, `Popover`/`OverlayTrigger`, `Tooltip`, `Panel`, `PanelGroup`, `InputGroup`, `FormControl`, `Form`).
- Bootstrap 3-specific third-party pieces: `dataTables/bootstrap/3`, `jquery.bootstrap.wizard` (vendored), `bootstrap-select` 1.x, `will_paginate-bootstrap-style` gem.
- Glyphicons appear in only 4 files; Font Awesome is already in use.

## PR sequence

| # | PR | Visual change | Deployable alone |
|---|----|---------------|------------------|
| 0 | Prep: Playwright baseline tooling + Glyphicon → Font Awesome | None | Yes |
| 1a | Serve Bootstrap **3.4.1** from yarn/Vite; remove git-sourced gem | None | Yes |
| 1b | The flip to 5.3 + compat shim + `react-bootstrap` 2 | Refresh | Yes, after staging QA |
| 2–5 | Area-by-area markup migration (shim shrinks) | Minor | Yes, each |
| 6 | Remove shim, add lint guard, docs | None | Yes |

All PRs target `bootstrap-5-migration`; a final merge PR (`bootstrap-5-migration` → `development`) follows PR 6.

Optional, separate or folded into PRs 2–5: extract repeated markup (panel, label, modal, form-group) into helpers/partials.

### PR 0: Prep
- `test/visual/` Playwright setup: `save-auth.js`, `pages.js` (~25 pages × desktop 1440 and tablet 768), `screenshots.spec.js`; `yarn visual`; Jest ignores `test/visual`.
- Capture the `before-bs3` baseline.
- Replace the Glyphicon usages with Font Awesome (done: 2 refresh buttons). **Glyphicons CSS and font must stay for now:** the minified Morpheus bundle (`morpheus-external-r.js`) emits `glyphicon glyphicon-ok` for menu checkmarks. Either keep a tiny `.glyphicon-ok` shim through 1b, or leave it until Morpheus is modernized (SCP-3249).
- Audit of load order, `data-remote`, `.in`/`.active` toggling, and tab markup: done, see "Audit findings" below.

### PR 1a: Change delivery only
- Remove the `bootstrap-sass` git gem; add the `bootstrap-sass` npm package (same Bootstrap 3.4.1 sources, so the output is identical) and keep delivery **through Sprockets**, using the `node_modules` asset path that already exists in `config/initializers/assets.rb`. Bootstrap JS must stay a synchronous Sprockets script (see audit finding 1); moving it to Vite would break inline view scripts. Glyphicons stay in the build for now (Morpheus needs `glyphicon-ok`), with `$icon-font-path` pointed at the npm package's fonts.
- Proves the Sass compile path, jQuery-before-Bootstrap load order, CSP, and the Docker build (`yarn install` runs in the image; `assets:precompile` runs at container start) with no visual change. Verify with `compare.js before-bs3 after-1a`.
- Note this revises the earlier "via Vite" idea: moving CSS compilation to Vite happens in 1b, when Dart Sass becomes necessary.
- **Verified:** compiled `application.js` is byte-identical to the gem build; compiled `application.css` is identical after stripping debug source comments, except the Glyphicon font URLs (new path prefix, same content hashes). Also drops `autoprefixer-rails` and an unused ruby-platform `nokogiri` entry from `Gemfile.lock` (platform builds for arm64/x86_64 darwin and x86_64-linux remain).

### PR 1b: The flip (largest, riskiest)
- Install `bootstrap@^5.3` (verify the latest 5.3.x at start) and `@popperjs/core`. Load the Bootstrap 5 **bundle** JS through Sprockets after jQuery, so the jQuery plugins (`$(el).modal()`, `.tooltip()`) register and `shown.bs.modal` events keep working. Compile the Bootstrap 5 CSS with Dart Sass via Vite; Vite CSS loads after the Sprockets CSS (datatables, morpheus, slick, animate), so check cascade order against the screenshots.
- Add `_bs3-compat.scss` shim aliasing removed classes: `col-xs-*`, `col-*-offset-*`, `panel*`, `well`, `label-*`, `pull-*`, `btn-default`, `help-block`, `form-group`, `table-condensed`, `text-left`/`text-right`, `hidden`, `btn-block`, `btn-xs`, `navbar-inverse`, `.in` → `.show`.
- Mechanical `data-*` → `data-bs-*` rewrite across views and JS.
- Replace plugins: `dataTables.bootstrap5` (DataTables used in ~4 admin/billing/report views), a Bootstrap 5 `will_paginate` renderer (2 views). `jquery.bootstrap.wizard` and `bootstrap-select` appear to be unused (see audit finding 8): delete rather than port, after confirming with screenshots.
- Rename `tooltip('destroy')` → `dispose`, and update the two `.tooltip.fade.top.in` selectors to the Bootstrap 5 classes.
- Upgrade `react-bootstrap` to 2.x in all ~36 files (`Panel` → `Card`/`Accordion`, `Popover`/`OverlayTrigger` API, `variant="default"` → `secondary`, import paths); update Jest tests.
- Silence Dart Sass `@import` deprecation warnings in the Vite config (Bootstrap 5.3 still uses `@import`).
- Hand-fix what the shim can't cover: tab/dropdown/input-group structure, modal close buttons, JS behavior.
- Fallback if the shim leaks too much: run this as a long-lived integration branch with sub-PRs.

### PRs 2–5: Markup by area (highest traffic first)
1. Layout, navbar, footer, global partials.
2. Study overview and explore pages + associated JS.
3. Study settings and upload wizard (`form-group`, `form-horizontal`, `checkbox`/`radio` → `form-check`, `input-group-addon`, `btn-block`).
4. Admin/site-admin pages, DataTables, mailers.

Each PR converts markup to native Bootstrap 5 and deletes the corresponding shim rules.

### PR 6: Cleanup
Delete the shim and old vendored plugin files; add a CI grep/stylelint guard banning Bootstrap 3-only classes; update docs.

## Visual regression workflow

- Local server: `https://localhost:3000/single_cell`; public study `SCP193` (`/study/SCP193/lungmap-de-test`), private study `SCP194` (`/study/SCP194/scanvi-test-outputs`).
- One-time login: `node test/visual/save-auth.js` (sign in by hand; session saved to gitignored `test/visual/.auth/user.json`; re-run when it expires).
- Capture: `VISUAL_LABEL=before-bs3 yarn visual` → `test/visual/screenshots/<label>/<viewport>/<page>.png` (gitignored). Use labels such as `before-bs3`, `after-1a`, `after-1b`.
- Pages: home/search, gene search, study overview, explore (cluster, gene scatter, dot plot, heatmap), DE and cell-filtering modals, info popover, download tab, private study, my studies, study settings/upload wizard/sync/usage stats, new study, user annotations, admin lists.

## Rough effort (estimates, not measured)

PR 0: 2–3 days · PR 1a: 1–2 days · PR 1b: 1–2 weeks · PRs 2–5: 2–4 days each · PR 6: 1 day. About 4–6 weeks total.

## Risks

- The shim hides class-level breakage but not JS behavior or structural markup changes; only QA catches those.
- Bootstrap 5 resets base styles (font size, line-height, link underlines, headings). Expect drift to tune per area since we are not preserving the Bootstrap 3 look exactly.
- Pipeline problems may appear only in the Docker build or production precompile (relevant to PR 1a).
- Bootstrap 6 may be in development; confirm the target version at the start of PR 1a.
- Sass `@import` deprecation warnings under Dart Sass 1.77+.

## Audit findings (Dec 2026, excluding sync views, minified and vendored files)

1. **Load order.** `application.html.erb` loads Sprockets `application.js` synchronously in `<head>` (jQuery, jquery_ujs, DataTables, `bootstrap-sprockets`), then the Vite entry as a deferred module. Inline view scripts use `$` and Bootstrap plugins at parse time, so Bootstrap JS cannot move into Vite. Sprockets already has `node_modules` on its asset path. CSS: Bootstrap is compiled by Sprockets before the Vite CSS today.
2. **`data-remote` modals: none.** The 40 `remote: true` hits are Rails UJS, unrelated to Bootstrap 3's modal remote loading (removed in 5).
3. **`.in` class handling is minimal.** No `hasClass/addClass('in')` calls. Only `_explore.scss:110` (`.panel-collapse.in`) and two selectors that remove stuck tooltips (`.tooltip.fade.top.in` in `DifferentialExpressionPanel.jsx:539` and `vite/application.js:40`) need updating to `.show`.
4. **Tabs.** 5 ERB files use `<li class="active"><a data-toggle="tab">` (`site/_study_tabs_nav`, `site/_study_settings_form`, `profiles/show`, `admin_configurations/index`, `ab_tests/_ab_test_form`), plus `application.js:692` (`.tab('show')`) and `li.active` selectors in `_global`, `_uploadWizard`, `_forms`, `_explore` SCSS. Bootstrap 5 puts `.active` on the `a.nav-link`, and its markup needs `nav-item`/`nav-link`. React tabs in `PlotTabs.jsx` also use `nav-tabs`.
5. **Tooltips and popovers are the biggest JS surface.** A global delegated init at `application.js:239`, hover popovers at `application.js:305`, 103 `data-toggle="tooltip|popover"`, 46 `data-original-title`, 18 `data-content/trigger/html`, 31 `data-placement`, 23 `.tooltip(`/`.popover(` calls, and one `tooltip('destroy')` (`studies/_initialize_expression_form`, now `dispose`). Bootstrap 5's sanitizer also affects `html: true` popovers.
6. **Modals and events.** 28 `.modal(` calls in 22 files (1 with an options object, in `admin_configurations/index`). The 14 `*.bs.*` event handlers, mostly `shown`/`hidden.bs.modal`, keep working under jQuery.
7. **Removed Bootstrap 3 APIs: none used.** No `.button('loading')`, affix, scrollspy, or carousel. `jquery-ui` is only in `package.json` (no code uses it), so there is no `$.fn.tooltip` clash.
8. **Likely dead code.** No calls to `bootstrapWizard` and no `selectpicker` usage outside the vendored files, so `jquery.bootstrap.wizard.js` and `bootstrap-select.min.css` are probably removable. (Morpheus bundles its own copies.)
9. **Class-change surface (files / hits):** `form-group` 85/222, `panel*` 34/178, `btn-xs` + `btn-block` 25/88 (46 and 42), `badge` 25/74, `col-xs-*` 33/63, `well` 31/50, `help-block` 25/39, `btn-default` 24/39, `label-*` 20/38, `pull-left/right` 19/26, `table-condensed` 15/19, `.close` buttons 13/17, `col-*-offset/push/pull` 12/19, `text-left/right` 8/11, `sr-only` 4/14, `form-inline` 5/6, `input-group-addon/btn` 3/3, `dropdown-menu-right/divider` 3/8, `navbar-*` BS3-only 3/8, `caret` 1/2.
10. **Library dependencies of Bootstrap 3 markup:** `will_paginate` renderer in 2 views (`user_annotations/index`, `admin_configurations/index`); DataTables in `billing_projects/*` and `reports/index`.

## PR 1b learnings

- **Stale `public/assets`**: a precompiled `public/assets/` (gitignored) is served by the dev server through the Sprockets manifest, masking
  any pipeline change. Move or clobber it (`rails assets:clobber`) before verifying asset changes in a browser. PR 1a's in-browser check was
  done against stale assets; its compile-level equivalence check stands, but spot-check 1a on staging.
- **DataTables** moved from the `jquery-datatables-rails` gem to npm `datatables.net` / `datatables.net-bs5` (1.13.x line).
- **`will_paginate-bootstrap-style`** already emits Bootstrap 4/5 pagination markup; no change needed.
- **Bootstrap JS stays in Sprockets** (`app/assets/javascripts/bootstrap_jquery.js`): inline view scripts call `$().modal()` etc. at parse time.
  Bootstrap 5 only registers its jQuery plugins on DOMContentLoaded, so that file registers them immediately.
- **Compat shim** `app/javascript/styles/_bs3-compat.scss` carries Bootstrap 3 classes/behaviors (grid offsets, panels, labels, wells, tabs, etc.).
  It is temporary: PRs 2-5 migrate markup area by area and delete shim sections; PR 6 removes it.
- **Navbar** is now portal-owned (`_navbar.scss`, `scp-navbar-*` classes) rather than Bootstrap's navbar.
- **Tabs**: markup needs `nav-item` on each `li`, `role="tab"` on each anchor, and `active` on the initially-active anchor (Bootstrap 5 Tab JS).
- **`.row` / `.input-group`** wrap in Bootstrap 5; the shim and `.wizard-content` undo this to keep Bootstrap 3 layouts.
- Removed in Bootstrap 5 and handled: `data-toggle="buttons"` (now `btn-check`), `data-loading-text`, `.collapse.in` -> `.show`,
  `tooltip('destroy')` -> `dispose`, `.data('bs.modal')` -> `bootstrap.Modal.getInstance`.
- react-bootstrap 2: `Panel`/`PanelGroup` removed (plain markup), `OverlayTrigger` has no imperative hide (controlled `show`), custom overlay
  children need `forwardRef`.
- Visual comparison (`after-1b` vs `before-bs3`): layout heights within a few px on nearly all pages; remaining drift is the intended
  look refresh (button colors, form control radii, pill sizes).

## PR 2 notes (layout, navbar, footer, global partials)

- Layout partials now use native Bootstrap 5: `float-start/end`, `visually-hidden`, `btn-close`, `badge text-bg-warning`, `dropdown-item` /
  `dropdown-divider` / `dropdown-header`, `dropdown-menu-end`, and Bootstrap's own dropdown caret (the manual `.caret` span is gone).
- Bootstrap 5 only skips Popper positioning inside its own `.navbar-nav`; `_navbar.scss` overrides it for the stacked mobile menu.
- The mobile navbar was already awkward under Bootstrap 3 (fixed 45px `.rectangle` height); it now expands with the open menu.
- `.btn-default` stays as a portal-defined button class (kept in `_bs3-compat.scss` for now) rather than being swapped for `btn-outline-secondary`
  everywhere; decide in PR 6 whether to rename it. Shim rules for `pull-*`, `.close`, `.label` etc. remain until later PRs remove their last uses.

## PR 3 notes (study overview and explore)

- Explore React components and `site/` study views use native classes: `col-12`/`offset-*`, `float-end`, `d-none`, `mb-3` (was `form-group`),
  `form-text` (was `help-block`), `table-sm`, `btn-close`, `tab-pane active show`, `card`/`card-header`/`card-body` (display controls), and
  `bg-body-tertiary border rounded p-2` (was `well well-sm`).
- The create-annotation box is a plain block (not a flex `.card`) so its negative-margin layout still collapses margins as before.
- Disabled buttons need tooltips on a wrapper span (Bootstrap 5 sets `pointer-events: none`); see `ExploreDisplayPanelManager.jsx`.
- Left for PR 4: study settings forms, `_study_description_edit`-style forms, `reviewer_access`, upload wizard. `.btn-default` stays portal-defined.

### Tab state (fixed in PR 3 branch)
Bootstrap 5's Tab JS toggles `.active` on the **anchor only**, never on the parent `li` (Bootstrap 3 toggled the `li`). The earlier PR 1b assumption that
it toggled both was wrong: server-rendered `li.active` stayed stale and the headers never changed. Tab markup now puts `active` on the anchor only
(`li.nav-item > a[role=tab].active`); CSS targets `a.active` (or `li:has(> a.active)` for the settings sidebar). React-driven tabs (`PlotTabs`,
upload wizard) still set `li.active` themselves. Also: `#settings-tab-root` is now a flex container because Bootstrap 3's floated columns are gone.

## PR 4 notes (study settings, upload wizard, admin and other forms)

- Mechanical class-token conversion over non-sync views, upload wizard JSX and Ruby helpers that emit markup:
  `form-group`→`mb-3`, `btn-xs`→`btn-sm`, `btn-block`→`w-100`, `help-block`→`form-text`, `table-condensed`→`table-sm`,
  `sr-only`→`visually-hidden`, `pull-*`→`float-*`, `text-left/right`→`text-start/end`, `col-xs-*`→`col-*`,
  `label label-X`→`badge text-bg-X` (default→secondary), `well*`→utility classes, `img-responsive`→`img-fluid`.
- `.hidden` is intentionally not converted (JS toggles it; shim keeps it until PR 6).
- Panels (`studies/show`, `preset_searches/_form`) became cards; `.panel-collapse` JS handlers now target `.card > .collapse`.
- Modal `.close` buttons became `.btn-close`; `form-inline` became `d-flex flex-wrap align-items-center gap-2`.
- Contextual `bg-X`/`text-X` pairs need `bg-X-subtle text-X-emphasis` (e.g. Public/Private pill in `Study#visibility`).
- Gotcha: `.col-*` must be a direct child of `.row`. A wrapper div between them (profile form) collapses the columns under flex.
- Not touched: sync pages (to be retired), `.well-red`, search/home panels (PR 5).

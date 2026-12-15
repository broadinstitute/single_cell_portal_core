# Bootstrap 3 → 5.3 migration plan

Status: planning (branch `jb-bootstrap-update`). Last updated 2026-12-15.

## Goal

Move from Bootstrap 3.4.1 (`bootstrap-sass` gem, git-sourced) to the latest stable Bootstrap 5.3.x, delivered via yarn and Vite. This includes upgrading `react-bootstrap` (0.33 → 2.x), replacing Bootstrap 3-specific plugins, and migrating ERB/JS markup to Bootstrap 5 classes and `data-bs-*` attributes. A look refresh is in scope, but overall layout spacing should not change much.

## Decisions made

- **Source:** yarn + Vite (`bootstrap`, `@popperjs/core`). No CDN, no gem. Dart Sass compiles it, because Sprockets' sassc cannot compile Bootstrap 5.
- **Look:** the update includes a visual refresh. There is no legacy-look toggle. Keep layout spacing roughly stable.
- **Strategy:** multiple PRs, not one. The version flip (PR 1b) cannot be split, because Bootstrap 3 and 5 class names collide and `react-bootstrap` 2 requires Bootstrap 5 CSS. Everything around it is split into small, individually deployable PRs.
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

Optional, separate or folded into PRs 2–5: extract repeated markup (panel, label, modal, form-group) into helpers/partials.

### PR 0: Prep
- `test/visual/` Playwright setup: `save-auth.js`, `pages.js` (~25 pages × desktop 1440 and tablet 768), `screenshots.spec.js`; `yarn visual`; Jest ignores `test/visual`.
- Capture the `before-bs3` baseline.
- Replace the 4 Glyphicon usages with Font Awesome.
- Audit to confirm: Vite vs Sprockets script load order in the layout, `data-remote` modals (removed in BS5), JS that toggles `.in`/`.active`, `li.active` tab markup.

### PR 1a: Change delivery only
- Remove the `bootstrap-sass` git gem; load Bootstrap 3.4.1 from npm via Vite.
- Proves the Sass compile path, jQuery-before-Bootstrap load order, CSP, and the Docker build with no visual change. Verify against the PR 0 screenshots.

### PR 1b: The flip (largest, riskiest)
- Install `bootstrap@^5.3` (verify the latest 5.3.x at start) and `@popperjs/core`. jQuery stays loaded, so `$(el).modal()` and `shown.bs.modal` events keep working.
- Add `_bs3-compat.scss` shim aliasing removed classes: `col-xs-*`, `col-*-offset-*`, `panel*`, `well`, `label-*`, `pull-*`, `btn-default`, `help-block`, `form-group`, `table-condensed`, `text-left`/`text-right`, `hidden`, `navbar-inverse`, `.in` → `.show`.
- Mechanical `data-*` → `data-bs-*` rewrite across views and JS.
- Replace plugins: `dataTables.bootstrap5`, a wizard replacement, `bootstrap-select` 1.14+, a Bootstrap 5 `will_paginate` renderer.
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

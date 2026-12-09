# Proposal: Parallelizing the SCP Test Suite in CI

**Status:** Implemented and running in CI as three concurrent jobs (behind `TEST_WORKERS` / `TEST_GROUP`; unset = the original serial behavior). Total CI wall time is about 10.5 minutes, down from 35 to 55 minutes serial (§11). Sections below keep the original reasoning, annotated with what changed during implementation.
**Naming:** `<test_db>` is the base test database name from `config/mongoid.yml`; per-worker databases are `<test_db>-0`, `<test_db>-1`, ...
**Scope:** `bin/run_tests.sh`, `test/test_helper.rb`, `.github/workflows/run-all-tests.yml`
**Stack at time of writing:** Rails 8.1, Mongoid 9.1, minitest 5.27, minitest-hooks 1.5, delayed_job_mongoid 3.0, Ruby 3.4

---

## 1. Summary

The Rails test suite (~114 test files, plus a JS suite) runs **serially, in a single process, against a single shared MongoDB database**, after starting one pool of 6 Delayed::Job workers. The GitHub Actions workflow also serializes whole CI runs (`concurrency: group: Run-All-Tests`, `queue: max`), so a PR's CI time includes time spent waiting behind other PRs.

**Recommendation: parallelize with processes, not threads**, using Rails' built-in `parallelize(with: :processes)` and one MongoDB database per worker process (`<test_db>-0`, `-1`, ...). Threads look cheaper on paper, but this suite is a poor fit for them: it relies on process-global stubbing (`Minitest::Mock` / `.stub`, including `RestClient::Request.stub`), class-level `before(:all)` fixtures from `minitest-hooks`, global DB cleanup calls, and a process-wide Mongoid configuration. Each of these is either unsafe or silently wrong under threads, and none of them are problems under processes.

Processes do force three real pieces of work, all of which are tractable:

1. **Per-worker database isolation**, including for the Delayed::Job workers and for ingest jobs launched on Google Batch (which connect to MongoDB directly).
2. **Reworking the global cleanup hooks** in `test_helper.rb` and `run_tests.sh` so one worker cannot delete another's data.
3. **Making shared external state unique per worker**: Terra workspaces, files under `public/` and `data/`, log files, and SimpleCov output.

Expected benefit: wall-clock time approaches (serial time ÷ workers) for the DB-bound unit tests. Tests that wait on real external services (the `study_creation_test` parse wait alone is 1 to 10+ minutes) set a floor, but with parallelism they overlap with everything else instead of adding to it. Removing the CI-level concurrency lock (once DBs are per-run, see §7) is a second, independent win.

> **Update:** the sections below were written from reading the code. Implementation and runs corrected or added the following, now reflected throughout: (1) MongoDB users authenticate against an `auth_source`, so database grants alone are not enough (§5.1); (2) Rails runs `before(:all)`/`after(:all)` once per test *method* in process mode, and also runs them serially in the *parent* (§5.4.1); (3) Rails' default 50-test threshold silently disables parallelism for small selections (§3); (4) the suite is split into three concurrent CI jobs that share one MongoDB instance and Terra namespace, which required isolating them from each other (§7); (5) measured results are in §11.

---

## 2. Original state (before this change; what matters for parallelism)

| Area | Today | Why it matters |
|---|---|---|
| Test runner | `bin/run_tests.sh` runs `yarn ui-test`, then `bin/rails test` (serial) | No `parallelize` call anywhere in `test/` or `config/` |
| Database | One Mongo DB, `<test_db>` (`config/mongoid.yml`) | All tests share data; tests call `Study.all`-style global operations |
| Background jobs | `bin/delayed_job restart test -n 6` starts 6 daemon processes against the same DB | Workers poll the `delayed_backend_mongoid_jobs` collection *of whichever DB they are configured for* |
| Ingest | `BatchApiClient#set_environment_variables` passes `DATABASE_NAME => Mongoid::Config.clients["default"]["database"]` to the Batch job | Good news: the schema name is read at call time, not hard-coded |
| HTTP stubbing | `RestClient::Request.stub :execute, ...` (Minitest's `Object#stub`) in several files, plus `Study.stub`, `FireCloudClient.stub :new`, `ApplicationController.stub :firecloud_client`, etc. | `stub` swaps a method on a *global* class for the duration of a block |
| Hooks | `minitest-hooks` `before(:all)`/`after(:all)` used in ~104 places; `SelfCleaningSuite` keeps `@@studies_to_clean` / `@@users_to_clean` class variables | Rails' process mode runs these per *method*, and in the parent; see §5.4.1 |
| Cleanup | `run_tests.sh` runs `StudyCleanupTools.destroy_all_studies_and_workspaces`, `delete_all_orphaned_workspaces` (CI only) and `rake db:purge` before and after; some suites call `Study`/`User`/`FeatureFlag`/`Taxon.destroy_all` themselves | Global, destructive, and assumes it is the only thing running |
| Coverage | SimpleCov with LCOV formatter, uploaded to Codecov once at the end | Needs merging across workers |
| Logs | Single `log/test.log`; `log/delayed_job.test.log` | Interleaved output under parallelism |

---

## 3. How Rails parallelization works here

Rails offers two modes via `ActiveSupport::TestCase.parallelize`:

```ruby
parallelize(workers: :number_of_processors)                    # default: forked processes (DRb)
parallelize(workers: :number_of_processors, with: :threads)    # threads in one process
```

Details verified against the installed `activesupport-8.1.4.1`:

- **Processes:** the parent runs a DRb server holding a queue of `[test_class, test_method]` pairs; N forked workers pull from it. Work is distributed **per test method, not per test class**. Each worker gets `ActiveSupport::TestCase.parallel_worker_id` (0-based). Hooks: `parallelize_before_fork`, `parallelize_setup` (runs in each child after fork), `parallelize_teardown`.
- **Threads:** uses `Minitest::Parallel` (`parallelize_me!`); methods run on a thread pool inside one process.
- Rails' built-in per-worker database creation (`parallelize_databases`) only handles **ActiveRecord**. SCP uses Mongoid, so **we must do per-worker DB setup ourselves** in `parallelize_setup`. Nothing is provided for free.
- Rails skips parallelization below `test_parallelization_threshold` (default 50 tests). The full suite is well above that, but small selections (the 25-test long-running group, or a couple of files run locally) are not, and Rails then silently runs them in a single process. `ParallelHelper` therefore passes `threshold: 0` whenever `TEST_WORKERS` is greater than 1, since that variable is an explicit request to parallelize.

---

## 4. Processes vs threads

### 4.1 Processes

**Strengths**
- **True isolation** of global state: stubs, `ENV`, class variables, Mongoid config, `Rails.cache` (`:memory_store` is per-process), `Time` stubs, and monkey-patches (e.g. `rest_client_helper.rb`) cannot leak between workers.
- **Real CPU parallelism** (MRI's GVL prevents threads from using multiple cores for Ruby code).
- Matches what the Rails ecosystem tests and documents; failures are easier to reason about.
- Natural fit for **one database per worker**, which is the cleanest way to isolate Mongo-backed tests.

**Weaknesses**
- Higher memory (each fork duplicates the app; mitigated by copy-on-write, but the Rails env + Mongoid models + compiled assets are non-trivial). Must size workers to the runner (GitHub-hosted `ubuntu-24.04` has 4 vCPUs / 16 GB at time of writing; verify for our runner plan).
- Needs per-process setup/teardown (DB name, DJ workers, log file, SimpleCov command name).
- Forking after the Mongo client is connected can corrupt connections; must reconnect in `parallelize_setup` (`Mongoid.disconnect_clients` before fork / `Mongoid::Clients.clients.each_value(&:reconnect)` after).
- Database-per-worker means index creation and purge happen N times.

### 4.2 Threads

**Strengths**
- Lowest memory and fastest startup (one boot, one DB connection pool).
- No fork-related connection issues.
- Would work for I/O-bound waiting (our external-service tests spend most of their time sleeping).

**Weaknesses (these are the deal-breakers for this codebase)**
- **Stubs are global.** `RestClient::Request.stub :execute, mock do ... end` replaces `execute` on the class for *all threads* for the block's duration. A thread running an unrelated test that makes a real `RestClient` call during that window gets the mock instead; a thread that expects a *different* stub can have it overwritten or removed when another thread's block exits. Failures would be intermittent and order-dependent. This is exactly the RestClient concern raised, and the same applies to `Study.stub :find_by`, `FireCloudClient.stub :new`, etc. (`test/detached_helper.rb`, `download_agreement_test.rb`, ...).
- **`minitest-hooks` is not thread-safe with `parallelize_me!`.** `before(:all)`/`after(:all)` wrap a whole class and assume the class's tests run together on one thread. With per-method thread scheduling, `after(:all)` can fire while other methods in the class are still running, and the class-variable cleanup lists (`@@studies_to_clean`) are shared and unsynchronized.
- **Shared database** (one Mongoid config per process). Tests that do `FeatureFlag.destroy_all`, `Taxon.destroy_all`, `Study.all`, or assert on collection counts would interfere. Per-thread DB switching in Mongoid is possible (`Mongoid.override_database` is thread-local) but would need to wrap every test and every code path that spawns threads, and it does not reach Delayed::Job workers or ingest jobs.
- **Process-global state**: `ENV` mutation (`mock_env`), `Rails.cache`, `Time` stubs, and OmniAuth's global `OmniAuth.config.mock_auth` (set in `auth_as_user`, reset in `teardown`) would all collide.
- **No CPU benefit** for the DB/serialization-heavy portion of the suite because of the GVL.

### 4.3 Comparison

| Concern | Processes | Threads |
|---|---|---|
| Global stubs (`RestClient`, `Study.stub`, ...) | Safe | **Unsafe**; needs rewrite of every stub to injectable/thread-local |
| `minitest-hooks` `before(:all)` | Works (but see §5.4: per-method distribution) | **Unsafe** |
| DB isolation | One DB per worker; straightforward | Hard; thread-local overrides, doesn't cover DJ or Batch |
| Delayed::Job pickup | One worker pool per DB; doable | Same problem; shared DB means shared queue, jobs from any thread picked up by any DJ worker, with the wrong thread's stubs |
| Ingest on Google Batch | `DATABASE_NAME` correct per process automatically | `Mongoid::Config` is process-wide; `override_database` is thread-local so the right name is not guaranteed in helper threads |
| CPU use | Multi-core | GVL-bound |
| Memory | Higher | Lower |
| Effort to adopt | Medium, mostly setup/teardown | High, requires rewriting test architecture |
| Risk of flaky tests | Low | High |

**Conclusion:** processes. Threads would only become attractive after replacing global stubs with dependency injection (or a stubbing library that is thread-aware) and removing `before(:all)`. That is a much larger refactor than the one process-based parallelism requires.

---

## 5. Required changes (process-based)

### 5.1 Per-worker MongoDB database

Add a worker suffix to the database name in `config/mongoid.yml` (test only), driven by an environment variable so it works for any process, including Delayed::Job daemons and `rake` tasks:

```yaml
test:
  clients:
    default:
      database: <%= ENV.fetch('MONGO_DATABASE_NAME', '<test_db>') %>
      options:
        user: '<test_user>'
        password: '...'
        # the user is defined in the base test database; without this the driver authenticates against
        # whichever database it connects to, which fails for per-worker databases
        auth_source: <%= ENV.fetch('MONGO_AUTH_SOURCE', '<test_db>') %>
```

> **`auth_source` is required (found during implementation).** Without an explicit `auth_source`, the driver authenticates against the database it is connecting to. The test user is defined in the base test database, so connecting to a per-worker database fails with `AuthenticationFailed` even after roles have been granted on it. Pinning `auth_source` to the base database fixes this. Granting roles on the new databases (below) is still necessary; both are needed.

The per-worker setup is in `test/parallel_helper.rb` and is enabled from `test_helper.rb` with `ParallelHelper.install!`, which does nothing unless `TEST_WORKERS` is greater than 1. In each forked worker (`parallelize_setup`) it:

1. disconnects inherited Mongo clients, sets the worker's database name in `Mongoid::Config` and `ENV['MONGO_DATABASE_NAME']` (so spawned processes inherit it), calls `Mongoid::Clients.clear`, and verifies the new name took effect;
2. drops any leftover copy of that database, eager-loads models, and creates indexes with `Mongoid::Tasks::Database.create_indexes`;
3. points `Rails.logger` at `log/test-<worker>.log` and starts and verifies the worker's Delayed::Job process (§5.2).

In `parallelize_teardown` it stops the Delayed::Job process and drops the worker's database. Rails also runs teardown hooks in the parent with no worker id, so the hook ignores that case.

Database names are `<MONGO_DATABASE_BASE_NAME>-<TEST_DB_OFFSET + worker id>`. `TEST_DB_OFFSET` (default 0) lets concurrent CI jobs that share one MongoDB instance use disjoint databases (§7).

Items to verify / handle:
- **MongoDB user permissions.** The test user (defined in, and authenticating against, the base test database) must be granted `readWrite` and `dbAdmin` (needed for `dropDatabase`) on each per-worker database; roles can be granted on databases that do not exist yet. This must be done on **every MongoDB instance tests run against**, including the one used by CI. Older MongoDB shells lack some modern JavaScript (e.g. `flatMap`), so build the role list with a plain loop. This is an infrastructure change and should be done with whoever administers the Mongo instance. A role scoped by name pattern is not possible in MongoDB, so either grant a fixed set (`-0` .. `-7`) or grant on `admin`-scoped roles for the test instance only.
- **Indexes.** Created once per worker DB inside `parallelize_setup`. Measured total worker setup (database, Delayed::Job start, smoke job) is about 6 seconds.
- **Teardown on crash.** If a run is killed, `-N` databases remain. Each worker drops *its own* database at startup, so leftovers are cleaned up the next time that worker number runs. A blanket "drop every `<test_db>-*`" before the run is deliberately **not** done: with two CI jobs sharing one MongoDB instance (§7) it would delete the other job's live databases.
- **Seed data.** Anything the suite expects to exist at boot (taxa, search facets, feature flags, `AdminConfiguration` rows, the SA owner group lookup) must be seeded into *each* worker DB. Inventory what `rails test` currently depends on from earlier test files or `db:seed`-like steps. `run_tests.sh` comments note that "some tests change downstream behavior after they've run," so ordering dependencies must be found and removed.

### 5.2 Delayed::Job: making sure queued jobs are still picked up

Jobs are enqueued into the `delayed_backend_mongoid_jobs` collection **of the DB the enqueuing process is connected to**. Today's 6 daemons all watch `<test_db>`. Once workers use their own DB, those daemons would never see the jobs. Options:

| Option | How | Pros | Cons |
|---|---|---|---|
| **A. One DJ worker per test worker, spawned by that worker** (recommended) | In `parallelize_setup`, start a Delayed::Worker with `MONGO_DATABASE_NAME` set, either as a child process (`bin/delayed_job start test --identifier=wN` with env var) or an in-process thread running `Delayed::Worker.new(quiet: true).start`. Stop in `parallelize_teardown`. | Exactly matches the DB; jobs are picked up as today; clean shutdown with the worker | An extra process per worker (mitigation: 1 DJ worker each rather than 6 total); in-process thread variant shares the test process's stubs (see below) |
| B. Single DJ process that handles all DBs | Custom worker loop that rotates `Mongoid.override_database` | Fewer processes | Custom code on top of a gem; not supported upstream; risky |
| C. Shared jobs DB | Point only the `Delayed::Job` model at a fixed `jobs` client (`store_in client: :dj`) so the 6 existing daemons keep working | No DJ process changes | Jobs hold serialized objects (e.g. `UploadCleanupJob.new(study, file, 0)`) that reference documents by id in the *worker's* DB; the DJ process would load them from the wrong DB. **Not viable.** |

**Recommendation: Option A with a separate child process** (not an in-process thread), so DJ execution uses the real, un-stubbed code path just like today, and a test-process stub on e.g. `RestClient` cannot leak into the job. Note the corollary: tests that currently assert on *job side effects via the stubs* cannot be doing so (the comment in `study_test.rb:176` says "there's no way to verify the mock on a background process"), so behavior is unchanged.

Details:
- `bin/delayed_job` takes the env from `ARGV[1]` and loads `config/environment`; it will pick up `MONGO_DATABASE_NAME` from the environment automatically once `mongoid.yml` reads it.
- Pass `--identifier=<worker>` and a unique pid dir (`tmp/pids/delayed_job.<worker>.pid`), and a per-worker log (`log/delayed_job.test.<worker>.log`), or the daemons will collide on pid files (`Delayed::Command` names pids from the identifier).
- The app uses **two queues** (`default` and `cache`, e.g. `ClusterCacheService.delay(queue: :cache)`, `CacheRemovalJob`). The current daemons run with no `--queues` filter so they take both. Keep that (don't add `--queues`) or start the worker with both queues.
- Workers must be started **after** the per-worker DB exists and **stopped before** it is dropped (jobs in flight would otherwise error against a dropped DB and spam logs; the current code calls `Delayed::Job.delete_all` in `ingest_job_test.rb` for the same reason).
- `Delayed::Worker.max_attempts = 1` and `destroy_failed_jobs = true` are already set; no change needed.
- `rake`/`runner` invocations in `run_tests.sh` that touch the DB (`db:mongoid:create_indexes`, `db:purge`) need the env var set per worker or be replaced by in-process equivalents as shown above.
- `lib/delayed_job_accessor_test.rb`-style tests enqueue with a far-future `run_at` and `destroy` the job. They need no DJ worker and work unchanged.

**Implemented as Option A.** Each worker starts `bin/delayed_job` as a child process (identifier `w<N>`, per-worker log `log/delayed_job.test.w<N>.log`, serving both queues) and, at the end of setup, enqueues a trivial job and fails the worker if it is not processed within 60 seconds (`ParallelHelper.verify_delayed_job!`), which catches database/worker mismatches before any test runs.

### 5.3 Study creation / Google Batch ingest (`study_creation_test.rb`)

This test uploads files, calls the parse endpoint, which runs `IngestJob#push_remote_and_launch_ingest` (via Delayed::Job), which submits a **real** Google Batch job. The Batch VM runs the ingest pipeline, which connects **directly to MongoDB** and writes `genes`, `data_arrays`, `cell_metadata`, etc. The test then polls `parse_status` on the study via Rails.

What already works: `BatchApiClient#set_environment_variables` reads `Mongoid::Config.clients["default"]["database"]` at job submission time and passes it as `DATABASE_NAME`. In a worker whose Mongoid config points to `<test_db>-3`, the ingest job will write there, as long as:

1. **The submitting process has the worker's DB name in `Mongoid::Config`.** The submission happens inside the **Delayed::Job process** (`job.delay.push_remote_and_launch_ingest`), so that process must be configured for the same DB (hence §5.2, Option A with `MONGO_DATABASE_NAME`). With the current shared 6 daemons it would submit the *base* name and the data would land in the wrong DB, and the test's polling would time out. This is the main coupling to get right.
2. **The ingest VM can authenticate to the new databases.** The Batch job uses the same database credentials as the Rails app, so it has the same permissions requirement as §5.1. The ingest pipeline authenticates with the same `auth_source` as the Rails app (supported as of the 1.44.1 release).
3. **Network access.** No change is expected: additional databases on the same MongoDB host use the same network paths as the existing one.
4. **Completion callbacks.** The ingest pipeline reports via Pub/Sub / the Rails ingest endpoint; check that any callback URL or status check keys off study/file IDs only, not DB name (`summary_stats_utils.rb:216` reads `DATABASE_NAME` from the job env to filter jobs, which is actually helpful: stale-job filtering by schema).
5. **Cost / quota.** Parallelism multiplies concurrent Batch jobs and Terra workspace creation. Check Batch VM quotas, Terra rate limits, and make sure the CI service account can handle N concurrent workspace creates and deletes. `study_creation_test` runs 1 to 10+ min, so it should be scheduled first (see §6).
6. **Job labels.** Batch jobs are labelled with `environment: Rails.env`. For cleanup/diagnostics, consider adding the worker DB name as a label so orphan jobs can be traced.

Optionally, move the real-Batch tests (`test/integration/external/*`) into a separate CI job (§7), which makes the DB/Batch coupling a smaller surface.

### 5.4 `test_helper.rb` hooks

Current structure:

```
ActiveSupport::TestCase
  include Minitest::Hooks
  include SelfCleaningSuite    # @@studies_to_clean / @@users_to_clean + after(:all) cleanup
  include TestInstrumentor     # around / around(:all) logging
integration_test_helper / includes_helper reapply the same includes to
  ActionDispatch::IntegrationTest and ActionController::TestCase
```

Issues and proposed changes:

1. **`before(:all)`/`after(:all)` and work distribution (corrected after implementation).** The original text assumed Rails distributes `[class, method]` pairs and that a class's `before(:all)` runs once per worker touching the class. Reading `activesupport` and `minitest-hooks` shows the reality is worse:
   - minitest-hooks implements `before(:all)`/`after(:all)` in `Class.with_info_handler`. The Rails process worker calls `klass.with_info_handler` **once per test method**, so the "class-level" hooks ran around *every method*, effectively behaving like `setup`/`teardown` and multiplying fixture and Terra workspace cost.
   - Minitest enqueues each class's tests from *inside* `with_info_handler` in the **parent** process, so the parent also runs every class's `before(:all)`/`after(:all)` **serially** (against the base database, including real Terra workspace creation) while all workers sit idle. In the first full run this cost ~570 s before any worker had work.
   - **Implemented fix** (`test/parallel_helper.rb`):
     a. `ClassParallelization` buffers all tests, then hands out **one job per test class**, largest first, and the worker runs `klass.with_info_handler` once around all of that class's methods. `before(:all)` therefore runs once per class, as in a serial run.
     b. `SkipHooksInParent` (prepended to `Minitest::Hooks::ClassMethods`) makes `with_info_handler` a no-op in the parent, so it only enqueues. Workers, which have a worker id, run hooks normally.
   - Trade-off: balance is coarser, because one class cannot be split. The largest classes set the floor (see §11). Converting `before(:all)` to lazily memoized helpers (option b of the original proposal) would allow per-method distribution later.

2. **`@@studies_to_clean` / `@@users_to_clean`** are per-process class variables, so they are naturally per-worker under processes. No change needed. (Under threads they would be a shared mutable array: another reason to avoid threads.) The `after(:all)` cleanup removes Terra workspaces via `destroy_and_remove_workspace`, which is what we want to keep.

3. **Global destructive cleanup in tests**: `StudyCleanupTools.destroy_all_studies_and_workspaces` (`study_validation_test.rb`) is scoped by `Study.all` to the worker DB, so it is safe for DB data, but note it calls `destroy_and_remove_workspace` for every study in the DB (only that worker's). Keep. `delete_all_orphaned_workspaces` in `run_tests.sh` is **namespace-wide** in Terra (not DB-scoped) and would delete workspaces owned by other workers' in-flight studies. It must run **only once, before workers start** (never after, never per worker).

4. **`TestInstrumentor`** prints start/finish per test to stdout. Interleaved output from N workers is hard to read; prefix with the worker id: `"[w#{ActiveSupport::TestCase.parallel_worker_id}] ..."`. `around(:all)` prints once per worker per class; fine.

5. **`rake db:purge` in `clean_up`** (in `run_tests.sh`) purges the base DB, which parallel workers do not use. Per-worker databases are dropped at worker startup and again in `parallelize_teardown`.

6. **Files on disk.** `Study#data_dir` and `public/single_cell/data/<url_safe_name>` are derived from study names; factories add `SecureRandom.alphanumeric(5)` to names, so collisions are unlikely but not impossible for hand-named studies (`"Test Study #{@random_seed}"` is per-process-unique because `@random_seed` is a UUID). Add the worker id to factory name prefixes to be safe. Uploaded fixture files are read from `test/test_data` (read-only), fine.

7. **`OmniAuth.config.mock_auth`** and **`ENV` mocking (`mock_env`)** are process-global; safe under processes.

8. **`Rails.cache`** is `:memory_store` (2 GB cap, *per process*). With N workers that is N × up to 2 GB virtual limit; lower the cap in parallel runs (e.g., 256 MB) to avoid memory pressure.

9. **SimpleCov.** *(implemented, after a bug)* When `TEST_WORKERS` is greater than 1, `test/simplecov_helper.rb` enables `use_merging`, raises `merge_timeout` to an hour (the 10 minute default silently drops results from workers that finish early), and defines an `at_fork` handler that gives each worker a unique `command_name`. **SimpleCov only calls `at_fork` for `Process.fork`, but Rails' parallel workers use `Kernel#fork`, so the hook never ran.** Workers recorded no coverage and only the parent's (load-time) coverage was reported, which dropped Ruby coverage on Codecov from 76.5% to 41.8%. `ParallelHelper` now calls the handler explicitly at the start of each worker's setup, and each worker stores its result at teardown (`SimpleCov.result`) because SimpleCov's own exit handler did not reliably do so in a forked worker. The parent merges the stored results when it exits. A full local run then reproduced the serial figure (76.6% Ruby line coverage vs 76.5% serial; see §11).

10. **Logging.** *(implemented)* Each worker writes `log/test-<worker>.log` and its Delayed::Job process writes `log/delayed_job.test.w<worker>.log`. The workflow's log artifact paths use globs (`log/test*.log`, `log/delayed_job.test*.log`) so they are included.

### 5.5 RestClient and other stubs

Under processes, `RestClient::Request.stub :execute` only affects the process that calls it, so **no test changes are required for the process approach**. Items to be aware of:

- The stub is applied in the **test process only**. Delayed::Job workers (separate processes) always use the real code path. This is unchanged from today and is why tests call `*_without_delay` variants when they need to verify behavior.
- `test/rest_client_helper.rb` monkey-patches `RestClient::Exception#http_code` at load time. It is loaded before fork, so every worker inherits it. Fine.
- If we later want threads, the migration path would be: replace `Object#stub` on shared classes with injected clients (e.g. `ApplicationController.firecloud_client` returning a per-test double via a thread-local registry) or use a request-level stubbing library (WebMock) that is thread-safe. That is a large change and not needed for processes.

---

## 6. Other considerations

- **External rate limits and shared Terra namespace.** Many tests create/delete real workspaces (`study_creation_test`, `fire_cloud_client_test`, etc.). N workers means N× API traffic, and with the CI split up to 7 workers can be creating workspaces at once. Local four-worker runs worked without rate-limit errors, but a Terra error was seen once during a period of general Terra instability ("Service account pet-... does not exist" while creating a workspace); it was judged external and not investigated further. Keep watching for 429s and similar errors from Terra/Sam/Rawls.
- **Ordering dependencies.** `run_tests.sh` warns that "some tests change downstream behavior after they've run." Parallel + random distribution will expose these. Run the suite with `--seed` repeated and with `-n` per file to find tests that depend on global state; fix as discovered.
- **Balancing.** *(partly implemented)* Classes are handed out largest first by test count, and the three slowest classes (which wait on real external services) run in their own CI job. Ordering by recorded duration, instead of test count, could improve balance a little further.
- **Flaky tests.** Expect a burn-in period. Keep a switch (`TEST_WORKERS=1`) that preserves exact serial behavior for debugging.
- **JS tests** (`yarn ui-test`) are independent of Rails and Mongo, and now run in their own concurrent GitHub Actions job (`JS-Tests`) instead of serially before the Rails tests.

---

## 7. CI workflow changes

> **Implemented so far:**
> - `TEST_WORKERS`, `TEST_CACHE_SIZE_MB`, `TEST_GROUP` and `TEST_DB_OFFSET` are set on the test step in `.github/workflows/run-all-tests.yml` and forwarded into the test container by `bin/boot_docker`. Log artifacts use globs (`log/test*.log`, `log/delayed_job.test*.log`) to include per-worker logs.
> - **Three concurrent jobs** in the same workflow: `Run-All-Tests` (4 workers; all Rails tests except the long-running ones), `Long-Running-Integration` (3 workers; `StudyValidationTest`, `StudyCreationTest`, `FireCloudClientTest`), and `JS-Tests` (the jest suite only, `TEST_GROUP=js`). `JS-Tests` runs directly on the runner with node and yarn: no Docker image, secrets, gcloud, database, firewall rule or concurrency group, and `bin/run_tests.sh` exits right after `yarn ui-test` in that mode. It uploads its own coverage to Codecov. The split is defined by `LONG_RUNNING_TESTS` in `bin/run_tests.sh` (`-g long|standard` or `TEST_GROUP`; unset runs everything as before). Each job has its own concurrency group (`Run-All-Tests`, `Long-Running-Integration`, both kept); the existing group was not removed.
> - Because the jobs run at the same time against **one MongoDB instance and one Terra namespace**, they are isolated from each other: `Run-All-Tests` uses databases `-0` to `-3`, and `Long-Running-Integration` uses `-4` to `-6` (`TEST_DB_OFFSET=4`); the long job has its own firewall rule name and artifact name; and the namespace-wide orphaned-workspace cleanup is restricted (see below).
> - **Prerequisite:** the test user on the CI MongoDB instance needs `readWrite` + `dbAdmin` on per-worker databases `-0` through `-6`.
> - **Orphaned workspace cleanup:** it runs **once, at the start of `Run-All-Tests`** (after the base database purge), never at the end and never in `Long-Running-Integration`. It finds orphans by looking for workspaces with no `Study` in the current database, which cannot see studies in other runs' per-worker databases, so grouped runs pass `min_age` (`ORPHAN_MIN_AGE_HOURS`, default 3) to `StudyCleanupTools.delete_all_orphaned_workspaces` and only delete workspaces created at least that long ago. In-flight workspaces from the sibling job or from other workflow runs are far younger. Workspaces without a parseable creation date are never deleted when `min_age` is set. Ungrouped runs (no `TEST_GROUP`) behave as before.
> - Not done: item 2 below (relaxing the concurrency lock) and runner sizing (item 3). Each Rails job still runs on a standard GitHub-hosted 4 vCPU runner.

1. **Split into jobs that run concurrently** *(done: see the note above)*: (a) `yarn ui-test` (JS), (b) Rails unit/model/controller tests (parallel processes), (c) Rails external integration tests (study creation, FireCloud, etc.; slow, real services). Gate merges on all.
2. **Revisit `concurrency: group: Run-All-Tests`.** It exists because all runs share one Mongo DB and Terra namespace. With a per-run DB name (e.g. `<test_db>-${{ github.run_id }}-${{ worker }}`) the group could be relaxed or per-PR (`cancel-in-progress: true` for superseded pushes). Workspace names already carry random suffixes. **This could be a larger saving than test parallelism itself** if CI queues are long; it needs a decision on shared-resource safety (Terra quotas, Mongo capacity).
3. **Runner sizing.** GitHub-hosted `ubuntu-24.04` runners have 4 vCPUs, so 4 is the maximum worker count for `Run-All-Tests`; `Long-Running-Integration` uses 3 workers (one per class) because its classes wait on external services. A larger runner would only help `Run-All-Tests`.
4. **Docker image build and `assets:precompile`.** Each Rails job runs on its own runner, so each builds the image and precompiles assets once, before forking. Workers do not compile assets. `JS-Tests` needs neither.
5. **Artifacts.** *(done)* Per-worker logs are uploaded by each Rails job (`test-logs`, `test-logs-long-running`). Coverage is merged by SimpleCov in each Rails job (see §5.4 item 9 for the caveat) and uploaded to Codecov; `JS-Tests` uploads JS coverage.
6. **Env.** *(done)* `TEST_WORKERS`, `TEST_CACHE_SIZE_MB`, `TEST_GROUP` and `TEST_DB_OFFSET` are passed into the test container by `bin/boot_docker` (not `bin/load_env_secrets.sh`, which only forwards what is exported).

---

## 8. Rollout (status)

0. **Measure:** *done* (per-class timings from `TestInstrumentor` and the new `TIMING` output; §11).
1. **Spike:** *done* (two workers on model tests; per-worker database switch, indexes, Delayed::Job per database, teardown). Hook strategy decided: per-class distribution (§5.4.1).
2. **Infra:** *done* (Mongo grants for the numbered per-worker databases; the CI instance needs `-0` through `-6`).
3. **Implement** behind `TEST_WORKERS` (default `1` = original behavior): *done*.
4. **CI trial:** *skipped as a separate step*; the parallel jobs went straight into the main workflow.
5. **Cut over and split jobs:** *done* (three concurrent jobs). The concurrency groups are kept, and relaxing `Run-All-Tests` (§7 item 2) is still a separate decision.
6. **Follow-ups (not done):** convert heavy `before(:all)` fixtures to allow per-method distribution; order work by recorded durations; consider WebMock or dependency injection for stubs if threads are ever of interest.

---

## 9. Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Hidden test-order dependencies surface | High | `TEST_WORKERS=1` fallback; fix tests incrementally |
| Mongo permissions not granted for new DBs | Medium | Verified locally and in CI; both `readWrite` and `dbAdmin`, plus `auth_source` (§5.1), are needed |
| Delayed::Job/ingest writes to wrong DB | Medium | Env-var-driven DB name for every process; add the per-worker DJ smoke test |
| Terra/Batch rate limits or quotas | Medium | Start with 2-4 workers; put external tests in own job |
| Memory pressure on runner | Medium | Cap `memory_store`, size runner, limit workers |
| Orphaned DBs/workspaces after crashed runs | Medium | Workers drop their own database at startup; orphaned workspaces are cleaned at the start of `Run-All-Tests`, only if older than `ORPHAN_MIN_AGE_HOURS` (§7), so recent orphans wait for a later run |
| `before(:all)` duplicated across workers inflates time | Medium | Class-level distribution (§5.4.1a); hooks skipped in the parent (§5.4.1b) |
| Concurrent CI jobs interfere through shared MongoDB or Terra | Medium | Disjoint database ranges (`TEST_DB_OFFSET`), per-job firewall rule and artifact names, age-filtered orphan cleanup run once (§7) |
| Flaky external-service tests (Batch ingest, Terra, DUOS) | High | Tests that wait on ingest wait for the terminal state they expect (a failing ingest briefly reports `parsed` before `failed`); a failing `before(:all)` is now reported as an error without hiding the test summary |

---

## 10. Questions raised in the proposal (status)

1. *Who administers the test MongoDB instance, and can the test user be granted rights on a numbered set of DBs?* Resolved: yes, grants on a fixed numbered set (`-0` through `-6` for CI).
2. *What are the Terra/Batch quotas for concurrent workspace creates and Batch jobs from CI?* Still open. No quota errors have been seen so far.
3. *Is it acceptable to run the real-service tests in a separate job?* Resolved: yes, as `Long-Running-Integration`.
4. *Are we willing to drop the CI-wide concurrency lock once DBs are per-run?* Not decided. The existing group is kept (and the new job has its own group).
5. *What runner size is available?* GitHub-hosted, 4 vCPUs.
6. *Distribute by test class or by test method?* Resolved: by class (§5.4.1).

---

## Appendix: files touched

- `test/parallel_helper.rb` (new): per-worker databases and Delayed::Job processes, per-class work queue, hook skipping in the parent, timing output
- `test/test_helper.rb`: loads and installs `ParallelHelper`, worker prefix on instrumentation output
- `test/simplecov_helper.rb`: result merging across forked workers (merge timeout, `at_fork` handler started explicitly from `ParallelHelper`)
- `test/factories/study.rb`, `test/factories/branding_group.rb`: worker token in generated names
- `config/mongoid.yml`: database name and `auth_source` from environment variables (test only)
- `config/environments/test.rb`: per-process cache size from `TEST_CACHE_SIZE_MB`
- `config/initializers/delayed_job_config.rb`: per-worker Delayed::Job log file
- `bin/run_tests.sh`: `-w`/`TEST_WORKERS`, `-g`/`TEST_GROUP` (`long`, `standard`, `js`), `LONG_RUNNING_TESTS`, cleanup changes (age-filtered orphan cleanup at the start of the standard job)
- `bin/boot_docker`: passes `TEST_WORKERS`, `TEST_CACHE_SIZE_MB`, `TEST_GROUP`, `TEST_DB_OFFSET` into the container
- `.github/workflows/run-all-tests.yml`: three concurrent jobs, per-job firewall rule, artifact names and database ranges
- `lib/study_cleanup_tools.rb`: `min_age:` option for orphaned workspace cleanup
- `test/lib/study_cleanup_tools_test.rb`: test for the age check
- `test/integration/external/study_validation_test.rb`: waits for the expected `failed` state
- `app/models/duos_client.rb`: fixed `rescue` in `api_available?` (`e.response_status`), found when a DUOS outage made `DuosClientTest` error in `before(:all)`

---

## 11. Measured results

Full Rails suite: 769 tests, 114 classes. Serial baseline reported from CI: **35 to 55 minutes** (includes work that the local runs did not: `yarn ui-test`, asset precompile). The runs in the table were local (4 workers, one machine) and led to the final design; the CI result follows the table.

| Run | Wall time | Notes |
|---|---|---|
| 1. Per-class queue | 1333 s (22.2 min) | parent ran hooks serially |
| 2. Same, with timing output | 1340 s (22.3 min) | parent spent 570 s enqueuing; workers waited ~561 s, were busy 52 to 57% |
| 3. With `SkipHooksInParent` | **755 s (12.6 min)** | enqueue 0.4 s; workers busy 99% |
| 4. After ingest pipeline 1.44.1 | 779 s (13.0 min) | 769 runs, 2 failures (see below); workers busy 99% |
| 5. After fixing a test race in `StudyValidationTest` | **768 s (12.8 min)** | 769 runs, 3148 assertions, **0 failures**; workers busy 99% |

- Roughly **2.8x to 4.4x faster** than the 35 to 55 minute baseline (single run; compare against a CI run for a fair figure).
- Per-worker setup (database drop and index creation, Delayed::Job start, smoke job): about 6.5 s.
- Remaining imbalance: workers finished at ~600, ~615, ~750 and ~753 s. The floor is the largest single classes: `StudyValidationTest` (~411 s), `StudyCreationTest` (~271 s), `FireCloudClientTest` (~209 s). Ordering by recorded duration rather than test count could recover a minute or two.
- Runs 1 to 3: the only failure was `StudyCreationTest`, which ran before the ingest pipeline supported `auth_source`. After 1.44.1 it passes with `TEST_WORKERS=4`: all three files parse through real Batch jobs into the per-worker database.
- Run 4 had two failures in external tests that run real ingest jobs:
  - `StudyValidationTest#test_should_fail_all_ingest_pipeline_parse_jobs` (also reproduced in serial runs, so not caused by parallelism). **Cause: a race in the test, not a pipeline problem.** When an ingest job fails, `IngestJob#poll_for_completion` first sets `parse_status` to `'parsed'` and only a few seconds later (after logging analytics and copying the file) sets it to `'failed'`. The test's polling loop treated `'parsed'` as terminal, so a poll landing in that window exited the loop and asserted `'failed'` too early. The logs showed the pipeline correctly rejecting the file ("Duplicate gene"). Fixed by waiting for `'failed'` explicitly, since every file in that test is expected to fail.
  - `StudyCreationTest`: `cluster_group.points` was 0, expected 30. Not reproduced in an isolated re-run or in run 5; cause not determined (likely ordinary flakiness in a test that depends on real external jobs).
- Run 5 (with the test fix) passed completely.
- Note for other tests: during a failing ingest job `parse_status` is briefly `'parsed'`, so tests that expect a failure should wait for `'failed'` and not for "`'parsed'` or `'failed'`".
- Timing output: each worker prints a `TIMING [wN] db=... ...` line at teardown, and the parent prints enqueue and finish times (`grep TIMING`).

**CI result (final configuration).** With `Run-All-Tests`, `Long-Running-Integration` and `JS-Tests` running concurrently, all jobs passed and total workflow wall time was **about 10.5 minutes**, roughly **3.3x to 5.2x faster** than the 35 to 55 minute serial baseline. Local per-group test time was about 462 s for the standard group (4 workers), about 438 s for the long group (3 workers, bounded by `StudyValidationTest` at ~430 s), and about 15 s for the JS tests. Each Rails job also spends several minutes on setup (image build, secrets, asset precompile) that these numbers exclude, so the long-running job determines the wall time. Further gains would need that job's longest class (`StudyValidationTest`) to be split or shortened, or faster setup.

**Problems found while getting the CI split working** (all fixed): a parent-process hook crash for runs below Rails' 50-test threshold; a failing `before(:all)` crashing Rails' shutdown and swallowing the whole test summary; a latent `DuosClient#api_available?` bug exposed by a DUOS outage; the `StudyValidationTest` race described above; and lost worker coverage (below).

**Coverage regression (found via Codecov; fixed and confirmed in CI).** The first parallel PR reported 50.57% total coverage against a 72.13% base (Ruby lines 76.5% down to 41.8%, JS unchanged at 65.0%, `app/lib` 79% down to 14%). The drop appeared on the first parallel commit and did not change when the suite was split into jobs. Cause and fix are in §5.4 item 9: worker coverage was never recorded. After the fix, a full local 4-worker run gives 76.6% Ruby line coverage (`app/models` 75.6%, `app/controllers` 79.6%, `app/lib` 78.8%, `lib` 81.8%), matching the serial Codecov report to within a tenth of a percent in each area. In CI, `Run-All-Tests` and `Long-Running-Integration` each upload their own partial Rails coverage and Codecov combines the uploads (three sessions with `JS-Tests`). **Confirmed after the fix:** the PR's Codecov report recovered to about 72% total (71.45% in the Codecov UI at one point; 72.01% from the Codecov API for the latest commit, against a 72.13% base). By area, Ruby lines are 76.5% (identical to the serial base), `app/models` 75.6% (base 75.4%), `app/lib` 78.6% (base 78.8%). JS coverage moved from 65.0% to 64.6%: a few upload components lost coverage (e.g. `SequenceFileForm.jsx` went from 25 to 4 covered lines). This is probably because the JS tests now run directly on the runner (node 24) instead of in the Docker image, and has not been investigated.

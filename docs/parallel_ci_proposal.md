# Proposal: Parallelizing the SCP Test Suite in CI

**Status:** Implemented behind `TEST_WORKERS` (default `1` = serial); updated with findings from the first full parallel runs (see §11)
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

> **Update:** the sections below were written from reading the code. The implementation and four-worker runs corrected three things, now reflected throughout: (1) MongoDB users authenticate against an `auth_source`, so database grants alone are not enough (§5.1); (2) Rails runs `before(:all)`/`after(:all)` once per test *method* in process mode, and also runs them serially in the *parent* (§5.4.1); (3) measured results are in §11.

---

## 2. Current state (what matters for parallelism)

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
- Rails skips parallelization below `test_parallelization_threshold` (default 50 tests). We are well above that.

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

In `test_helper.rb`, set it per worker after fork:

```ruby
class ActiveSupport::TestCase
  parallelize(workers: ENV.fetch('TEST_WORKERS', :number_of_processors).then { |w| w.to_s =~ /\A\d+\z/ ? w.to_i : w })

  parallelize_setup do |worker|
    db_name = "<test_db>-#{worker}"
    ENV['MONGO_DATABASE_NAME'] = db_name            # inherited by anything we spawn (DJ worker, rake)
    Mongoid.disconnect_clients                      # drop connections inherited from the parent
    Mongoid::Config.clients['default']['database'] = db_name
    Mongoid::Clients.clear                           # force re-creation with the new database name
    Mongoid.default_client.database.name # sanity check; raise if it did not take
    Rake::Task['db:mongoid:create_indexes'].reenable
    Rake::Task['db:mongoid:create_indexes'].invoke
  end

  parallelize_teardown do |worker|
    Mongoid.default_client.database.drop            # replaces `rake db:purge` for this worker
  end
end
```

(The shipped version lives in `test/parallel_helper.rb` (`ParallelHelper.configure_database!`): it disconnects inherited clients, sets the database name, calls `Mongoid::Clients.clear`, verifies the new name took, drops any leftover database, and creates indexes with `Mongoid::Tasks::Database.create_indexes` after `eager_load!`.)

Items to verify / handle:
- **MongoDB user permissions.** The test user (defined in, and authenticating against, the base test database) must be granted `readWrite` and `dbAdmin` (needed for `dropDatabase`) on each per-worker database; roles can be granted on databases that do not exist yet. This must be done on **every MongoDB instance tests run against**, including the one used by CI. Older MongoDB shells lack some modern JavaScript (e.g. `flatMap`), so build the role list with a plain loop. This is an infrastructure change and should be done with whoever administers the Mongo instance. A role scoped by name pattern is not possible in MongoDB, so either grant a fixed set (`-0` .. `-7`) or grant on `admin`-scoped roles for the test instance only.
- **Indexes.** Created once per worker DB (seconds each; run inside `parallelize_setup`).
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

Verification test to add: enqueue a trivial `delay` job from each worker and assert it completes within N seconds, to catch DB/worker mismatch early.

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

9. **SimpleCov.** Each worker must set a unique `SimpleCov.command_name` and write its own result; merge before uploading to Codecov:
   ```ruby
   parallelize_setup { |w| SimpleCov.command_name "rails-test-#{w}" }
   ```
   `SimpleCov.use_merging true` plus the existing LCOV formatter, with a final `SimpleCov.collate` step in `run_tests.sh` before the codecov upload.

10. **Logging.** Per-worker log file (`log/test-#{worker}.log`) set in `parallelize_setup`, and update the upload-artifact step in the workflow (`log/test.log`, `log/delayed_job.test.log`) to glob `log/*.log`. `bin/run_tests.sh` currently does `rm ./log/test.log` and greps `rails_test.log` for failures; the summary step still works because the parent process prints the aggregated results.

### 5.5 RestClient and other stubs

Under processes, `RestClient::Request.stub :execute` only affects the process that calls it, so **no test changes are required for the process approach**. Items to be aware of:

- The stub is applied in the **test process only**. Delayed::Job workers (separate processes) always use the real code path. This is unchanged from today and is why tests call `*_without_delay` variants when they need to verify behavior.
- `test/rest_client_helper.rb` monkey-patches `RestClient::Exception#http_code` at load time. It is loaded before fork, so every worker inherits it. Fine.
- If we later want threads, the migration path would be: replace `Object#stub` on shared classes with injected clients (e.g. `ApplicationController.firecloud_client` returning a per-test double via a thread-local registry) or use a request-level stubbing library (WebMock) that is thread-safe. That is a large change and not needed for processes.

---

## 6. Other considerations

- **External rate limits and shared Terra namespace.** Many tests create/delete real workspaces (`study_creation_test`, `fire_cloud_client_test`, etc.). N workers means N× API traffic. Start at 2 workers and increase; watch for 429s from Terra/Sam/Rawls.
- **Ordering dependencies.** `run_tests.sh` warns that "some tests change downstream behavior after they've run." Parallel + random distribution will expose these. Run the suite with `--seed` repeated and with `-n` per file to find tests that depend on global state; fix as discovered.
- **Balancing.** Give `ingest_job_test.rb` (largest) and external integration tests their own queue priority (start long tests first) so the tail does not dominate. Rails' queue is FIFO by default; a custom order (longest-first, from recorded timings) helps a lot.
- **Flaky tests.** Expect a burn-in period. Keep a switch (`TEST_WORKERS=1`) that preserves exact serial behavior for debugging.
- **JS tests** (`yarn ui-test`) are independent of Rails and Mongo; run them in a separate parallel GitHub Actions job rather than serially before Rails tests.

---

## 7. CI workflow changes

> **Implemented so far:**
> - `TEST_WORKERS`, `TEST_CACHE_SIZE_MB`, `TEST_GROUP` and `TEST_DB_OFFSET` are set on the test step in `.github/workflows/run-all-tests.yml` and forwarded into the test container by `bin/boot_docker`. Log artifacts use globs (`log/test*.log`, `log/delayed_job.test*.log`) to include per-worker logs.
> - **Three concurrent jobs** in the same workflow: `Run-All-Tests` (4 workers; all Rails tests except the long-running ones), `Long-Running-Integration` (3 workers; `StudyValidationTest`, `StudyCreationTest`, `FireCloudClientTest`), and `JS-Tests` (the jest suite only, `TEST_GROUP=js`). `JS-Tests` runs directly on the runner with node and yarn: no Docker image, secrets, gcloud, database, firewall rule or concurrency group, and `bin/run_tests.sh` exits right after `yarn ui-test` in that mode. It uploads its own coverage to Codecov. The split is defined by `LONG_RUNNING_TESTS` in `bin/run_tests.sh` (`-g long|standard` or `TEST_GROUP`; unset runs everything as before). Each job has its own concurrency group (`Run-All-Tests`, `Long-Running-Integration`, both kept); the existing group was not removed.
> - Because the jobs run at the same time against **one MongoDB instance and one Terra namespace**, they are isolated from each other: `Run-All-Tests` uses databases `-0` to `-3`, and `Long-Running-Integration` uses `-4` to `-6` (`TEST_DB_OFFSET=4`); the long job has its own firewall rule name and artifact name; and the namespace-wide orphaned-workspace cleanup is restricted (see below).
> - **Prerequisite:** the test user on the CI MongoDB instance needs `readWrite` + `dbAdmin` on per-worker databases `-0` through `-6`.
> - **Orphaned workspace cleanup:** it runs **once, at the start of `Run-All-Tests`** (after the base database purge), never at the end and never in `Long-Running-Integration`. It finds orphans by looking for workspaces with no `Study` in the current database, which cannot see studies in other runs' per-worker databases, so grouped runs pass `min_age` (`ORPHAN_MIN_AGE_HOURS`, default 3) to `StudyCleanupTools.delete_all_orphaned_workspaces` and only delete workspaces created at least that long ago. In-flight workspaces from the sibling job or from other workflow runs are far younger. Workspaces without a parseable creation date are never deleted when `min_age` is set. Ungrouped runs (no `TEST_GROUP`) behave as before.
> - Not done: items 2 to 4 below (relaxing the concurrency lock, runner sizing, building the image once).

1. **Split into jobs that run concurrently** *(done: see the note above)*: (a) `yarn ui-test` (JS), (b) Rails unit/model/controller tests (parallel processes), (c) Rails external integration tests (study creation, FireCloud, etc.; slow, real services). Gate merges on all.
2. **Revisit `concurrency: group: Run-All-Tests`.** It exists because all runs share one Mongo DB and Terra namespace. With a per-run DB name (e.g. `<test_db>-${{ github.run_id }}-${{ worker }}`) the group could be relaxed or per-PR (`cancel-in-progress: true` for superseded pushes). Workspace names already carry random suffixes. **This could be a larger saving than test parallelism itself** if CI queues are long; it needs a decision on shared-resource safety (Terra quotas, Mongo capacity).
3. **Runner sizing.** More cores/RAM (larger GitHub runner or self-hosted) to match worker count.
4. **Docker image build** and `assets:precompile` are done once, before forking. Keep it that way; workers must not each compile assets.
5. **Artifacts:** upload per-worker logs and merged coverage.
6. **Env.** Pass `TEST_WORKERS` through `bin/load_env_secrets.sh` into the container (currently it builds a fixed docker command).

---

## 8. Proposed rollout

0. **Measure**: record per-file and per-test timings from a recent CI run (the `TestInstrumentor` output already has timings). Identify the long poles and the fraction that is pure external waiting.
1. **Spike (1-2 days):** two workers, a local Mongo, a subset of model tests. Validate: per-worker DB switch after fork, index creation, DJ worker per DB, teardown. Decide on hook strategy (§5.4.1).
2. **Infra:** Mongo user permissions for `<test_db>-*`; confirm Batch/Terra quotas.
3. **Implement** the changes in §5 behind `TEST_WORKERS` (default `1` = today's behavior).
4. **CI trial:** run parallel in a non-required workflow alongside the existing serial one for a week; compare failures.
5. **Cut over**, then split jobs and revisit the concurrency lock (§7).
6. **Follow-ups:** convert heavy `before(:all)` fixtures; consider WebMock/DI for stubs if threads are ever of interest.

---

## 9. Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Hidden test-order dependencies surface | High | `TEST_WORKERS=1` fallback; fix tests incrementally |
| Mongo permissions not granted for new DBs | Medium | Verify in spike before other work |
| Delayed::Job/ingest writes to wrong DB | Medium | Env-var-driven DB name for every process; add the per-worker DJ smoke test |
| Terra/Batch rate limits or quotas | Medium | Start with 2-4 workers; put external tests in own job |
| Memory pressure on runner | Medium | Cap `memory_store`, size runner, limit workers |
| Orphaned DBs/workspaces after crashed runs | Medium | Workers drop their own database at startup; orphaned workspaces are cleaned at the start of `Run-All-Tests`, only if older than `ORPHAN_MIN_AGE_HOURS` (§7), so recent orphans wait for a later run |
| `before(:all)` duplicated across workers inflates time | Medium | Class-level distribution (§5.4.1a) |

---

## 10. Open questions for reviewers

1. Who administers the test MongoDB instance, and can we grant the test user rights on a numbered set of DBs (or a pattern)?
2. What are our Terra/Batch quotas for concurrent workspace creates and Batch jobs from CI?
3. Is it acceptable to run `study_creation_test` and the other real-service tests in a separate (possibly less frequent or path-filtered) job?
4. Are we willing to drop the CI-wide concurrency lock once DBs are per-run?
5. What runner size is available, and what is the CI minutes budget?
6. Do we prefer distributing by test class (fewer duplicated `before(:all)`) or by test method (better balance, duplicated fixtures)?

---

## Appendix: files touched (expected)

- `test/test_helper.rb`: `parallelize`, `parallelize_setup` / `parallelize_teardown`, instrumentor prefix, SimpleCov naming
- `config/mongoid.yml`: database name from env var (test only)
- `config/environments/test.rb`: smaller `memory_store`, per-worker log path
- `bin/run_tests.sh`: cleanup ordering, remove global purge, per-worker DJ lifecycle (or move into Ruby), `TEST_WORKERS`, coverage collate
- `bin/delayed_job` / small helper: per-worker pid, identifier and log
- `bin/load_env_secrets.sh`: pass `TEST_WORKERS`
- `.github/workflows/run-all-tests.yml`: job split, log artifacts, concurrency
- `test/factories/*.rb`: worker id in generated names
- Possibly `test/**/*_test.rb`: tests with order or global-state dependencies discovered during burn-in

---

## 11. Measured results (first implementation, local machine, 4 workers)

Full Rails suite: 769 tests, 114 classes. Serial baseline reported from CI: **35 to 55 minutes** (includes work that the local runs did not: `yarn ui-test`, asset precompile).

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
- Timing output: each worker prints a `TIMING [wN] ...` line at teardown, and the parent prints enqueue and finish times (`grep TIMING`).

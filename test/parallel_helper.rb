# Support for running the test suite in parallel processes, with one MongoDB database (and one Delayed::Job
# process) per worker.  See docs/parallel_ci_proposal.md
#
# Parallelization is opt-in via TEST_WORKERS (default 1, i.e. the original serial behavior):
#
#   TEST_WORKERS=4 bin/rails test
#
# Environment variables:
#   TEST_WORKERS             number of worker processes (1 = serial)
#   MONGO_DATABASE_BASE_NAME base database name, workers use "<base>-<worker id>" (default: single_cell_portal_test)
#   TEST_CACHE_SIZE_MB       per-process memory_store cap (see config/environments/test.rb)
#
# NOTE: this file must be loaded after config/environment, as it needs Rails and Mongoid

require 'active_support/testing/parallelization'
require 'active_support/testing/parallelize_executor'

module ParallelHelper
  BASE_DB_NAME = ENV.fetch('MONGO_DATABASE_BASE_NAME', 'single_cell_portal_test').freeze
  DJ_SMOKE_TEST_TIMEOUT = 60 # seconds

  module_function

  def worker_count
    ENV.fetch('TEST_WORKERS', '1').to_i
  end

  def parallel?
    worker_count > 1
  end

  # true once the executor has actually decided to run tests in worker processes (see ClassParallelizeExecutor).
  # Rails can still fall back to a single process, e.g. when there are no tests to run
  def parallelized?
    @parallelized == true
  end

  def parallelized=(value)
    @parallelized = value
  end

  # id of the current worker process, or nil when running serially (or in the parent process)
  def worker_id
    ActiveSupport::TestCase.parallel_worker_id
  end

  # Offset added to the worker id when naming databases, so that several test runs (e.g. concurrent CI jobs) can share
  # one MongoDB instance without using the same databases: a job with 4 workers uses -0..-3, and another job with
  # TEST_DB_OFFSET=4 uses -4 and up.  Each worker drops its database at startup, so runs must never overlap.
  def db_offset
    ENV.fetch('TEST_DB_OFFSET', '0').to_i
  end

  def database_name(worker = worker_id)
    worker.nil? ? BASE_DB_NAME : "#{BASE_DB_NAME}-#{worker + db_offset}"
  end

  # short token to make generated names unique across workers, e.g. "w2-"
  def name_token
    worker_id.nil? ? '' : "w#{worker_id}-"
  end

  def dj_identifier(worker)
    "w#{worker}"
  end

  # point Mongoid at the worker's database.  Must be called in the forked process, after the parent's
  # connections have been discarded
  def configure_database!(worker)
    db_name = database_name(worker)
    ENV['MONGO_DATABASE_NAME'] = db_name # inherited by the Delayed::Job process we spawn
    Mongoid.disconnect_clients
    Mongoid::Config.clients['default']['database'] = db_name
    Mongoid::Clients.clear
    actual = Mongoid.default_client.database.name
    raise "Worker #{worker} failed to switch databases: expected #{db_name}, got #{actual}" unless actual == db_name

    # always start from a clean database, in case a previous run crashed.  Only this worker's own database is dropped,
    # as other test runs may be using other databases on the same MongoDB instance at the same time
    Mongoid.default_client.database.drop
    Mongoid::Clients.clear
    Rails.application.eager_load! # models must be loaded for index creation
    Mongoid::Tasks::Database.create_indexes
  end

  def drop_database!
    Mongoid.default_client.database.drop
  rescue StandardError => e
    warn "Unable to drop #{Mongoid.default_client.database.name}: #{e.message}"
  end

  def dj_command(action, worker, *extra)
    ['bin/delayed_job', action, 'test', "--identifier=#{dj_identifier(worker)}", *extra]
  end

  # Delayed::Job runs in a separate process (never in-process) so that stubs in the test process cannot leak into jobs,
  # and so it reads MONGO_DATABASE_NAME to find the worker's database.  Both queues (default & cache) are served,
  # as no --queues filter is passed.
  def start_delayed_job!(worker)
    env = { 'MONGO_DATABASE_NAME' => database_name(worker), 'DELAYED_JOB_LOG_SUFFIX' => dj_identifier(worker),
            'RAILS_ENV' => 'test' }
    ok = system(env, *dj_command('start', worker), chdir: Rails.root.to_s)
    raise "Worker #{worker} failed to start Delayed::Job" unless ok
  end

  def stop_delayed_job!(worker)
    system({ 'RAILS_ENV' => 'test' }, *dj_command('stop', worker), chdir: Rails.root.to_s)
  end

  # enqueue a trivial job and make sure the worker's Delayed::Job process picks it up.  Catches database/worker
  # mismatches up front, rather than as confusing timeouts in individual tests
  def verify_delayed_job!(worker)
    job = Delayed::Job.enqueue(SmokeTestJob.new, run_at: Time.zone.now)
    deadline = Time.zone.now + DJ_SMOKE_TEST_TIMEOUT
    sleep 1 while Delayed::Job.where(id: job.id).exists? && Time.zone.now < deadline
    return unless Delayed::Job.where(id: job.id).exists?

    job.destroy
    raise "Delayed::Job for worker #{worker} did not process a test job in #{DJ_SMOKE_TEST_TIMEOUT}s " \
          "(database: #{database_name(worker)})"
  end

  class SmokeTestJob
    def perform; end
  end

  # lightweight timing of each worker (and the parent), printed to stdout as "TIMING" lines so it's easy to grep out of
  # a run.  State is per-process, since each worker is forked
  module Timing
    module_function

    def now
      Process.clock_gettime(Process::CLOCK_MONOTONIC)
    end

    def state
      @state ||= { setup_steps: {}, classes: [] }
    end

    def mark(key)
      state[key] = now
    end

    def step(name)
      t = now
      result = yield
      state[:setup_steps][name] = now - t
      result
    end

    def record_class(klass, methods, duration)
      state[:first_job_at] ||= now - duration
      state[:classes] << [klass.to_s, methods.size, duration]
    end

    def report(label)
      puts "TIMING #{label}"
      $stdout.flush
    end

    def worker_report(worker)
      lifetime = now - state[:fork_at]
      setup = state[:setup_done_at] - state[:fork_at]
      wait = (state[:first_job_at] || now) - state[:setup_done_at]
      busy = state[:classes].sum { |c| c[2] }
      idle_after = lifetime - setup - wait - busy
      steps = state[:setup_steps].map { |k, v| "#{k}=#{v.round(1)}s" }.join(' ')
      top = state[:classes].max_by(3) { |c| c[2] }.map { |c| "#{c[0]}(#{c[2].round(0)}s)" }.join(', ')
      report format('[w%<w>s] db=%<db>s lifetime=%<l>.0fs setup=%<s>.1fs (%<steps>s) waiting_for_first_job=%<wait>.1fs ' \
                    'busy=%<busy>.0fs (%<pct>.0f%%) idle_after_work/between=%<idle>.0fs classes=%<n>d top: %<top>s',
                    w: worker, db: ParallelHelper.database_name(worker), l: lifetime, s: setup, steps: steps, wait: wait, busy: busy,
                    pct: busy / lifetime * 100, idle: idle_after, n: state[:classes].size, top: top)
    end
  end

  # Executor that hands out whole test classes, rather than individual test methods.
  #
  # minitest-hooks implements before(:all)/after(:all) in Class.with_info_handler, which Rails calls once per
  # *method* when it distributes work to processes.  Distributing per class instead means before(:all) runs once
  # per class, as it does when running serially.  Work is buffered until all tests have been enqueued so that the
  # largest classes can be started first.
  class ClassParallelization < ActiveSupport::Testing::Parallelization
    class ClassWorker < ActiveSupport::Testing::Parallelization::Worker
      # job is [class, first method name, reporter, [all method names]]
      def perform_job(job)
        klass, _first, reporter, methods = job
        set_process_title(klass.to_s)
        started = Timing.now
        recorded = []
        klass.with_info_handler reporter do
          methods.each do |method_name|
            safe_record(reporter, Minitest.run_one_method(klass, method_name))
            recorded << method_name
          end
        end
        # if before(:all) fails or is skipped, minitest-hooks reports that failure itself but never runs the tests.
        # The server still considers those tests in flight, and (without a result for each) would crash at shutdown
        # in a way that also swallows the whole test summary, so report each of them as skipped
        (methods - recorded).each { |method_name| record_not_run(klass, method_name, reporter) }
        Timing.record_class(klass, methods, Timing.now - started)
      end

      private

      def record_not_run(klass, method_name, reporter)
        result = Minitest::Result.from(klass.new(method_name))
        result.failures << Minitest::Skip.new("not run: before(:all) of #{klass} failed or was skipped")
        safe_record(reporter, result)
      end
    end

    def initialize(worker_count)
      super
      @pending = {}
    end

    def start
      @started_at = Timing.now
      before_fork
      @worker_pool = @worker_count.times.map { |worker| ClassWorker.new(worker, @url).start }
    end

    def <<(work)
      klass, method_name, reporter = work
      (@pending[klass] ||= { reporter: reporter, methods: [] })[:methods] << method_name
    end

    def shutdown
      Timing.report format('[parent] workers forked; %<n>d classes (%<m>d tests) enqueued after %<t>.1fs',
                           n: @pending.size, m: @pending.values.sum { |i| i[:methods].size }, t: Timing.now - @started_at)
      # biggest classes first so that they don't dominate the tail of the run
      @pending.sort_by { |_klass, info| -info[:methods].size }.each do |klass, info|
        @queue_server << [klass, info[:methods].first, info[:reporter], info[:methods]]
      end
      @pending.clear
      super
      Timing.report format('[parent] all workers finished %.0fs after fork', Timing.now - @started_at)
    end
  end

  # Minitest enqueues each class's tests from inside Class.with_info_handler, which is where minitest-hooks runs
  # before(:all)/after(:all).  Left alone, the *parent* process would run every class's hooks serially (creating
  # studies and Terra workspaces) while all the workers sit idle, and then the workers would run them again.
  # The parent only needs to enqueue, so skip the hooks there; workers (which have a worker id) run them as normal.
  module SkipHooksInParent
    def with_info_handler(reporter, &block)
      return super unless ParallelHelper.parallelized? && ParallelHelper.worker_id.nil?

      yield
    end
  end

  class ClassParallelizeExecutor < ActiveSupport::Testing::ParallelizeExecutor
    private

    def build_parallel_executor
      ClassParallelization.new(size)
    end

    # remember that we are really running in parallel, so that SkipHooksInParent only applies then
    def parallelize
      ParallelHelper.parallelized = true
      super
    end
  end

  # install the executor & per-worker hooks.  Does nothing if TEST_WORKERS <= 1
  def install!
    return unless parallel?

    Minitest::Hooks::ClassMethods.prepend(SkipHooksInParent)
    ActiveSupport.parallelize_test_databases = false # Rails' built-in support is ActiveRecord only
    # TEST_WORKERS is an explicit request to parallelize, so ignore Rails' default threshold of 50 tests (which would
    # otherwise silently run small selections, like the long-running integration tests, in a single process)
    Minitest.parallel_executor = ClassParallelizeExecutor.new(size: worker_count, with: :processes, threshold: 0)

    # don't share the parent's MongoDB connections across fork
    ActiveSupport::TestCase.parallelize_before_fork do
      Mongoid.disconnect_clients
    end

    ActiveSupport::TestCase.parallelize_setup do |worker|
      Timing.mark(:fork_at)
      # Rails forks workers with Kernel#fork, which SimpleCov does not hook, so start coverage in the worker ourselves
      # (see test/simplecov_helper.rb)
      SimpleCov.at_fork.call(Process.pid) if defined?(SimpleCov) && SimpleCov.running
      Timing.step(:database) { configure_database!(worker) }
      Rails.logger = ActiveSupport::Logger.new(Rails.root.join('log', "test-#{worker}.log"))
      Timing.step(:delayed_job_start) { start_delayed_job!(worker) }
      Timing.step(:delayed_job_verify) { verify_delayed_job!(worker) }
      Timing.mark(:setup_done_at)
    end

    # also invoked (without a worker id) in the parent process on shutdown; only act in workers
    ActiveSupport::TestCase.parallelize_teardown do |worker|
      next if worker.nil?

      Timing.worker_report(worker)
      # with merging enabled, this stores the worker's coverage result so the parent can merge it at exit.  SimpleCov's
      # own exit handler does not reliably do this in a forked worker
      SimpleCov.result if defined?(SimpleCov) && SimpleCov.running
      stop_delayed_job!(worker)
      drop_database!
    end
  end
end

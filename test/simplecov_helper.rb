require 'simplecov'
require 'simplecov-lcov'
SimpleCov.formatter = SimpleCov::Formatter::LcovFormatter

# when running tests in parallel, each forked worker starts its own SimpleCov run and writes its own result, and the
# parent merges them.  SimpleCov only calls at_fork for Process.fork, but Rails' parallel test workers use Kernel#fork,
# so the hook is never called automatically: ParallelHelper calls it explicitly in each worker (test/parallel_helper.rb).
# Without that, worker coverage is silently lost and only the parent's (load-time) coverage is reported.
if ENV['TEST_WORKERS'].to_i > 1
  SimpleCov.use_merging true
  SimpleCov.merge_timeout 3600 # results older than this (default 10 minutes) are dropped, and workers can finish far apart
  SimpleCov.at_fork do |pid|
    SimpleCov.command_name "rails-test-#{pid}"
    SimpleCov.formatter = SimpleCov::Formatter::LcovFormatter
    SimpleCov.print_error_status = false
    SimpleCov.start 'rails'
  end
end
SimpleCov.start 'rails'

require 'simplecov'
require 'simplecov-lcov'
SimpleCov.formatter = SimpleCov::Formatter::LcovFormatter

# when running tests in parallel, each forked worker writes its own result and the results are merged
# see https://github.com/simplecov-ruby/simplecov#running-simplecov-against-spawned-subprocesses
if ENV['TEST_WORKERS'].to_i > 1
  SimpleCov.use_merging true
  SimpleCov.enable_for_subprocesses true
  SimpleCov.at_fork do |pid|
    SimpleCov.command_name "rails-test-#{pid}"
    SimpleCov.formatter = SimpleCov::Formatter::LcovFormatter
    SimpleCov.print_error_status = false
    SimpleCov.start 'rails'
  end
end
SimpleCov.start 'rails'

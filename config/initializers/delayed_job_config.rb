Delayed::Worker.destroy_failed_jobs = true
Delayed::Worker.max_attempts = 1
Delayed::Worker.max_run_time = 24.hours
Delayed::Worker.read_ahead = 10
# parallel test workers each run their own Delayed::Job process, with a separate log (see test/parallel_helper.rb)
dj_log_suffix = ENV['DELAYED_JOB_LOG_SUFFIX'].present? ? ".#{ENV['DELAYED_JOB_LOG_SUFFIX']}" : ''
Delayed::Worker.logger = Logger.new(File.join(Rails.root, 'log', "delayed_job.#{Rails.env}#{dj_log_suffix}.log"))
Delayed::Worker.default_queue_name = :default

if Rails.env.test? || Rails.env.development? # save a little time in testing/dev
  Delayed::Worker.sleep_delay = 5 # seconds
end

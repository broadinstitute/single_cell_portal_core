#!/usr/bin/env bash

# script that is called when booting portal in test environment to run all unit tests and integration tests in the correct order as some
# tests change downstream behavior after they've run
#
# can take the following arguments:
#
# -t filepath   Run all tests in the specified file
# -R regex      Run all matching tests in the file specified with -t
# -l            Invoke rails_local_setup.rb to configure environment before running tests (if developing non-Dockerized)
# -w number     Run Rails tests in this many parallel processes, each with its own database & Delayed::Job worker
#               (default: $TEST_WORKERS, or 1 to run serially). See docs/parallel_ci_proposal.md
# -g group      Run only part of the Rails suite, so that CI can run two jobs concurrently (default: $TEST_GROUP, or all)
#               long      only the long-running integration tests listed in LONG_RUNNING_TESTS below (no JS tests)
#               standard  all Rails tests except those in LONG_RUNNING_TESTS (no JS tests)
#               js        only the JS tests (yarn ui-test); needs no database, Rails or Docker, only node & yarn
#               unset     all Rails tests and the JS tests, as a single run

LOCAL_SETUP="false"
while getopts "t:R:lw:g:" OPTION; do
case $OPTION in
  t)
    TEST_FILEPATH="$OPTARG"
    ;;
  R)
    MATCHING_TESTS="$OPTARG"
    ;;
  l)
    LOCAL_SETUP="true"
    ;;
  w)
    TEST_WORKERS="$OPTARG"
    ;;
  g)
    TEST_GROUP="$OPTARG"
    ;;
  esac
done
start=$(date +%s)
RETURN_CODE=0
export TEST_WORKERS="${TEST_WORKERS:-1}"
TEST_GROUP="${TEST_GROUP:-}"
if [[ "$TEST_GROUP" != "" && "$TEST_GROUP" != "long" && "$TEST_GROUP" != "standard" && "$TEST_GROUP" != "js" ]]; then
  echo "Unknown test group '$TEST_GROUP', must be 'long', 'standard' or 'js'" >&2
  exit 1
fi

# Long-running integration tests (mostly waiting on real Google Batch & Terra calls).  In CI these run in their own
# job, concurrently with everything else.  Keep this list in sync with .github/workflows/run-all-tests.yml
LONG_RUNNING_TESTS=(
  test/integration/external/study_validation_test.rb
  test/integration/external/study_creation_test.rb
  test/integration/external/fire_cloud_client_test.rb
)

# print the Rails test files to run for the current TEST_GROUP, one per line
function group_test_files {
  if [[ "$TEST_GROUP" == "long" ]]; then
    printf '%s\n' "${LONG_RUNNING_TESTS[@]}"
  else
    # same set of files that "bin/rails test" runs by default, minus the long-running tests
    find test -name '*_test.rb' -not -path 'test/system/*' | sort | grep -v -x -F "$(printf '%s\n' "${LONG_RUNNING_TESTS[@]}")"
  fi
}

THIS_DIR="$(cd "$(dirname "$BASH_SOURCE")"; pwd)"
BASE_DIR="$(dirname $THIS_DIR)"

export PASSENGER_APP_ENV=test
export RUBYOPT=--disable-frozen-string-literal

# Orphaned Terra workspaces (from earlier failed or cancelled runs) are found by looking for workspaces that do not
# belong to a study in the current database.  Parallel workers use their own databases, and other test runs may be going
# at the same time against the same Terra namespace, so their in-flight workspaces look orphaned too.  To avoid
# deleting those, grouped CI runs only delete workspaces older than this many hours (much longer than any test job).
ORPHAN_MIN_AGE_HOURS="${ORPHAN_MIN_AGE_HOURS:-3}"

# pass "final" when cleaning up after the run
function clean_up {
  echo "Cleaning up..."
  bundle exec bin/rails runner -e test "StudyCleanupTools.destroy_all_studies_and_workspaces" || { echo "FAILED to delete studies and workspaces" >&2; exit 1; } # destroy all studies/workspaces to clean up any files
  bundle exec rake RAILS_ENV=test db:purge
  # only do workspace cleanup in CI run as this would delete workspaces from a local instance
  # - no test group: as before, before the run (and after it too, when running serially)
  # - 'standard' group: once, at the start of the run (never after, and never in the 'long' group), and only for
  #   workspaces older than ORPHAN_MIN_AGE_HOURS so that it cannot touch the 'long' job's or another run's workspaces
  if [[ "$CI" = true ]]; then
    ORPHAN_ARGS=""
    RUN_ORPHAN_CLEANUP="false"
    if [[ "$TEST_GROUP" == "" ]]; then
      if [[ "$1" != "final" || "$TEST_WORKERS" -le 1 ]]; then RUN_ORPHAN_CLEANUP="true"; fi
    elif [[ "$TEST_GROUP" == "standard" && "$1" != "final" ]]; then
      RUN_ORPHAN_CLEANUP="true"
      ORPHAN_ARGS="min_age: ${ORPHAN_MIN_AGE_HOURS}.hours"
    fi
    if [[ "$RUN_ORPHAN_CLEANUP" == "true" ]]; then
      bundle exec bin/rails runner -e test "StudyCleanupTools.delete_all_orphaned_workspaces($ORPHAN_ARGS)" || { echo "FAILED to delete orphaned workspaces" >&2; exit 1; } # remove any orphaned workspaces from previous failures
    fi
  fi
  echo "...cleanup complete."
}

# JS tests only: none of the database, Delayed::Job, asset or Rails setup below is needed, so run them and stop
if [[ "$TEST_GROUP" == "js" ]]; then
  echo "Running JS tests only"
  set -o pipefail
  yarn ui-test 2>&1 | tee yarn_test.log
  RETURN_CODE=$?
  printf "*** Yarn test failures ***\n" > test_summary.txt
  grep "FAIL\|✕" yarn_test.log >> test_summary.txt
  if [[ "$CODECOV_TOKEN" != "" ]] && [[ "$CI" == "true" ]]; then
    echo "uploading JS coverage data to codecov"
    bash <(curl -s https://raw.githubusercontent.com/broadinstitute/codecov-bash-uploader/main/codecov-verified.bash)
  fi
  min=$((($(date +%s) - $start) / 60)); sec=$((($(date +%s) - $start) % 60))
  echo "Total elapsed time: $min minutes, $sec seconds"
  if [[ $RETURN_CODE -eq 0 ]]; then
    printf "\n### JS tests PASSED ###\n\n"
  else
    printf "\n### JS test FAILURES and ERRORS ###\n"
    sed 's/^[^\*]/  &/' test_summary.txt
  fi
  echo "Exiting with code: $RETURN_CODE"
  exit $RETURN_CODE
fi

TMP_PIDS_DIR="$BASE_DIR/tmp/pids"
rm ./log/test.log
if [[ ! -d "$TMP_PIDS_DIR" ]]
then
  echo "*** MAKING tmp/pids DIR ***"
  mkdir -p "$TMP_PIDS_DIR" || { echo "FAILED to create $TMP_PIDS_DIR" >&2; exit 1; }
  echo "*** COMPLETED ***"
fi

# export secrets for local testing, and ensure delayed_job is not running
# if not testing locally, remove any dangling pid files
if [[ $LOCAL_SETUP == "true" ]]; then
  echo "setting up environment for local testing"
  $BASE_DIR/rails_local_setup.rb -e $PASSENGER_APP_ENV
  . $BASE_DIR/config/secrets/.source_env.bash
  rm $BASE_DIR/config/secrets/.source_env.bash
  pids=$(ls $TMP_PIDS_DIR/delayed_job.*.pid | xargs cat)
  for pid in $pids
  do
    kill -9 $pid
  done
else
  rm -f "$TMP_PIDS_DIR/delayed_job.*.pid"
fi

clean_up

if [[ "$TEST_WORKERS" -gt 1 ]]; then
  # each test worker starts (and stops) its own Delayed::Job process against its own database, see test/parallel_helper.rb
  echo "*** Running Rails tests with $TEST_WORKERS parallel workers; each will manage its own DELAYED_JOB ***"
else
  echo "*** STARTING DELAYED_JOB for $PASSENGER_APP_ENV env ***"
  bin/delayed_job restart $PASSENGER_APP_ENV -n 6 || { echo "FAILED to start DELAYED_JOB" >&2; exit 1; } # WARNING: using "restart" with environment of test is a HACK that will prevent delayed_job from running in development mode, for example
fi

# If we're only running Ruby tests, then don't compile JavaScript
#
# Note: there are some Ruby integration tests that do require JS assets to be
# compiled.  Any test that issues a local HTTP request to a non-API endpoints
# (such as StudyCreationTest or TaxonsControllerTest) will cause webpack to
# autocompile assets if they are not already present. This change won't result
# in an error; this is just an FYI that static assets are needed for more
# than just `yarn ui-test`.
if [[ "$TEST_FILEPATH" == "" ]]; then
  echo "Precompiling assets, yarn and vite..."
  export NODE_OPTIONS="--max-old-space-size=4096 --unhandled-rejections=warn"
  if [[ "$CI" == true ]]; then
    git config --global --add safe.directory $(pwd)
  fi
  git checkout .
  RAILS_ENV=test NODE_ENV=test bin/rails assets:precompile
fi

echo "Generating indexes..."
bundle exec rake RAILS_ENV=test db:mongoid:create_indexes
echo "Indexes initialized"

echo "Running specified unit & integration tests..."

# we're piping test results to other commands, so setting pipefail will preserve the failing exit code even if it
# is not the last command in the pipe
set -o pipefail
# only run yarn ui-test if we haven't specified a single ruby test suite or test group to run (in CI, the JS tests
# run in their own job with TEST_GROUP=js)
if [[ "$TEST_FILEPATH" == "" && "$TEST_GROUP" == "" ]]; then
  # "2>&1 | tee yarn_test.log" puts the output of the tests both into stdout and the yarn_test.log file
  yarn ui-test 2>&1 | tee yarn_test.log
  RETURN_CODE=$? # immediately capture exit code to prevent this from getting clobbered
fi

# configure and invoke command for rails tests
if [[ "$MATCHING_TESTS" != "" ]] && [[ "$TEST_FILEPATH" != "" ]]; then
  RAILS_ENV=test bin/rails test TEST_FILEPATH -n $MATCHING_TESTS 2>&1 | tee rails_test.log
elif [[ "$TEST_FILEPATH" != "" ]]; then
  RAILS_ENV=test bin/rails test $TEST_FILEPATH 2>&1 | tee rails_test.log
elif [[ "$TEST_GROUP" != "" ]]; then
  echo "Running test group '$TEST_GROUP'"
  GROUP_FILES=$(group_test_files)
  echo "$GROUP_FILES"
  RAILS_ENV=test bin/rails test $GROUP_FILES 2>&1 | tee rails_test.log
else
  RAILS_ENV=test bin/rails test 2>&1 | tee rails_test.log
fi
code=$?

# consolidate and format test results into test_summary.txt
printf "*** Yarn test failures ***\n" > test_summary.txt
if [[ -f yarn_test.log ]]; then # not present if only Ruby tests were run
  grep "FAIL\|✕" yarn_test.log >> test_summary.txt
else
  printf "(JS tests were not run in this job)\n" >> test_summary.txt
fi
printf "\n" >> test_summary.txt
printf "*** Rails test failures ***\n" >> test_summary.txt
# find the lines after the Failure/Error text, which have the actual test names that failed.
# then strip out the Failure/Error lines, as well as the grep-inserted '--' lines
# then prefix them with '  ' so they are easier to distinguish
# we also grab the blank line before each Failure, so that the results are spaced out in the final output
grep -A2 -B1 ")\sFailure:\|)\sError:" rails_test.log | \
    grep -v ")\sFailure:\|)\sError:\|--" >> test_summary.txt

# the return code will be 1 if either the js or rails tests exited with 1
(( RETURN_CODE = RETURN_CODE || $code ))

if [[ "$CODECOV_TOKEN" != "" ]] && [[ "$CI" == "true" ]]; then
  echo "uploading all coverage data to codecov"
  bash <(curl -s https://raw.githubusercontent.com/broadinstitute/codecov-bash-uploader/main/codecov-verified.bash)
fi

clean_up final
end=$(date +%s)
difference=$(($end - $start))
min=$(($difference / 60))
sec=$(($difference % 60))
echo "Total elapsed time: $min minutes, $sec seconds"
if [[ $RETURN_CODE -eq 0 ]]; then
  printf "\n### All test suites PASSED ###\n\n"
else
  printf "\n### FAILURES and ERRORS ###\n"
  # output summary file to console, with indents around the non-header lines added for readability
  sed 's/^[^\*]/  &/' test_summary.txt
fi

echo "Exiting with code: $RETURN_CODE"
exit $RETURN_CODE

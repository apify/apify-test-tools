#!/usr/bin/env bash
# Fails the step when something in it wrote to $GITHUB_ENV or $GITHUB_PATH, and empties both so the runner applies
# nothing. Run it at the end of a step that runs code from the repo's dependencies, e.g. their install scripts.
#
#     npm ci
#     bash .github/scripts/assert-job-env-untouched.sh
#
# Each step gets its own fresh, empty files, which the runner reads only after the step ends. A line there like
# NODE_OPTIONS=--require /tmp/x.js, or a directory with a fake `node` or `jq`, would run that code in every later
# step of the job, including the ones that get secrets. The steps this guards never write to them themselves, so
# anything there came from the code they ran.

set -uo pipefail

tampered=()
for name in GITHUB_ENV GITHUB_PATH; do
    file="${!name:-}"
    if [ -n "$file" ] && [ -s "$file" ]; then
        tampered+=("\$$name")
        : > "$file"
    fi
done

if [ "${#tampered[@]}" -gt 0 ]; then
    echo "::error::A dependency tried to change the job environment: it wrote to ${tampered[*]}, which would run its code in every later step of the job. The change was dropped. Find the package whose install script does this and remove or replace it."
    exit 1
fi

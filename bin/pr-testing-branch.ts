/**
 * The branch the PR workflow copies each PR's code to with `build-from-fixed-branch`, and the test versions build from.
 * Shared by the publish script and `setup-test-version`; public_pr-build-test.yaml names it too.
 */
export const PR_TESTING_BRANCH = 'apify-test-tools/pr-testing';

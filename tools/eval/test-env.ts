/**
 * Environment pin for harness tests.
 *
 * Imported FIRST by the test file so the assignment runs before any other module
 * body. `process.env.X ??= ...` written inline in a test file does not do this:
 * ES imports are hoisted above it, so it only works while nothing in the graph
 * reads the variable at module scope — a guarantee that lives in the pipeline
 * session's file, not ours.
 */
// Deliberately the SAME value the CI workflows set. A golden case pins
// contributor_hash VALUES (ano-adv-04, so that dropping the salt from
// contributorHashHex cannot pass), and that case can only be scored if the
// salt is identical everywhere it runs.
process.env.ANON_SALT ??= "ci-dummy-salt-not-a-secret";
export const TEST_SALT = process.env.ANON_SALT;

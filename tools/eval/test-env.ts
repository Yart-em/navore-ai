/**
 * Environment pin for harness tests.
 *
 * Imported FIRST by the test file so the assignment runs before any other module
 * body. `process.env.X ??= ...` written inline in a test file does not do this:
 * ES imports are hoisted above it, so it only works while nothing in the graph
 * reads the variable at module scope — a guarantee that lives in the pipeline
 * session's file, not ours.
 */
process.env.ANON_SALT ??= "test-salt-eval-harness";
export const TEST_SALT = process.env.ANON_SALT;

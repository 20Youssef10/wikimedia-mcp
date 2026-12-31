import { defineConfig } from 'vitest/config';

// Several suites spawn a real `node --import tsx src/index.ts` server child
// (tests/helpers/raw-stdio.ts, RawStdioClient in `beforeAll`). With Vitest's
// default `maxWorkers = CPUs - 1` every test file gets its own worker, so a
// full run forks one child per file at once; on memory-constrained hosts
// (small CI runners, containers, ARM boards) that contention pushed cold
// starts past the default per-test timeout even though the same files pass in
// isolation. Concurrency is capped so only a handful of server children exist
// at once, and each test gets a ceiling that tolerates a GC or scheduling
// pause. Assertions are unchanged; only scheduling and the deadline differ
// from the defaults. Raise `maxWorkers` on larger hosts if you need to.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 45000,
    hookTimeout: 45000,
    pool: 'forks',
    maxWorkers: 4,
    minWorkers: 1,
  },
});

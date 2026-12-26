import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
  test: {
    // The first test of each file also pays for starting it in the shared Workers runtime, which on a
    // busy CI runner takes 2-4 s while every file loads in parallel (locally, a few ms). Vitest's 5 s
    // default made those tests fail at random; 20 s still catches a real hang.
    testTimeout: 20_000,
    poolOptions: {
      workers: {
        isolatedStorage: false,
        wrangler: { configPath: './wrangler.test.jsonc' },
      },
    },
  },
});

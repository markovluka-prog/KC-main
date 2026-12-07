import { defineConfig } from 'vitest/config';

/**
 * Арена поэтапного ИИ против старого beam-ИИ (scripts/stage-arena.ts). Играет
 * настоящие партии минутами, поэтому не входит в `pnpm test` — основной
 * конфиг исключает scripts/.
 */
export default defineConfig({
  test: {
    include: ['scripts/stage-arena.ts'],
    environment: 'node',
    // One long-running "test"; no parallelism and no timeout pressure.
    testTimeout: 60 * 60 * 1000,
    hookTimeout: 60 * 60 * 1000,
    pool: 'threads',
    poolOptions: { threads: { singleThread: true } },
  },
});

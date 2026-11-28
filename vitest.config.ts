import { defineConfig } from 'vitest/config'
import path from 'node:path'

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    // getSessionSecret() reads NODE_ENV at module load; tests assert behavior
    // for specific envs, so isolate each test file's module registry.
    isolate: true,
    // Point DATABASE_URL / BACKUPS_DIR / UPLOADS_DIR at throwaway locations
    // before any test loads, so the suite can never touch the developer's
    // real dev DB or backups (see the file for why that happened).
    setupFiles: ['./tests/helpers/isolated-paths.ts'],
  },
})

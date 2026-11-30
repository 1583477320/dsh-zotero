import { defineConfig } from 'vitest/config'

/** Unit tests live next to their modules under `src/`. */
export default defineConfig({
  test: {
    include: ['src/**/*.spec.ts'],
  },
})

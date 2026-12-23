import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Makes every call to a real scheduled task or to the process of a real shift fail.
    setupFiles: ["test/setup.ts"],
    // Many tests start git and fake programs, which can take longer than the default 5 seconds on a busy machine.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "lcov"],
      thresholds: { statements: 80, branches: 80, functions: 80, lines: 80 },
    },
  },
});

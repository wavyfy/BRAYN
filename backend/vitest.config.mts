import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.spec.ts"],
    // Fail-closed: tests may reach PostgreSQL only on loopback (never a .env dev/production database).
    setupFiles: ["src/test-support/vitest.setup.ts"],
  },
});

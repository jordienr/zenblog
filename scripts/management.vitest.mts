import { defineConfig } from "vitest/config";
import { resolve } from "node:path";
export default defineConfig({
  resolve: {
    alias: { "@": resolve("apps/web/src"), lib: resolve("apps/web/lib") },
  },
  test: { include: ["scripts/management.integration.ts"], testTimeout: 10000 },
});

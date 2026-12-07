import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// Same .env file the CLI reads. CI sets DATABASE_URL directly.
if (existsSync(".env")) process.loadEnvFile(".env");

export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
});

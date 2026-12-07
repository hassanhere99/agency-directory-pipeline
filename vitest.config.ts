import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

// Same .env file the CLI reads. CI sets DATABASE_URL directly.
if (existsSync(".env")) process.loadEnvFile(".env");
// Chromium's sandbox cannot start as root. Anyone else runs the browser tests with it on.
if (process.getuid?.() === 0) process.env.CRAWL_BROWSER_SANDBOX ??= "off";

export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
});

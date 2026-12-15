import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["plugins/*/test/**/*.test.ts", "tests/**/*.test.ts"] } });

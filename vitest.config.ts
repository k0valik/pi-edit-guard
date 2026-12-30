import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const isolatedConfigSetup = fileURLToPath(
  new URL("./tests/setup-isolated-config.ts", import.meta.url),
);

export default defineConfig({
  test: {
    projects: [
      {
        name: "pi-extension-template",
        test: {
          include: ["tests/**/*.test.ts"],
          setupFiles: [isolatedConfigSetup],
        },
      },
      {
        name: "pi-base",
        test: {
          include: ["packages/pi-base/src/**/*.test.ts", "packages/pi-base/tests/**/*.test.ts"],
          setupFiles: [isolatedConfigSetup],
        },
      },
    ],
    silent: true,
    testTimeout: 15000,
  },
});

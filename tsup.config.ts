import { defineConfig } from "tsup";

export default defineConfig({
  // The scan worker is its own file: src/registry/scan-runner.ts loads dist/scan-worker.js.
  entry:     { bin: "src/bin.ts", "scan-worker": "src/registry/scan-worker.ts" },
  format:    ["esm"],
  target:    "node22",
  platform:  "node",
  clean:     true,
  sourcemap: true,
  banner:    { js: "#!/usr/bin/env node" },

  // Keep provider SDKs external: they ship native/runtime artifacts.
  external: ["@anthropic-ai/claude-agent-sdk", "@github/copilot-sdk", "react-devtools-core"],
});

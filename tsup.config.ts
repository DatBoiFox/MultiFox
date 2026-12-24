import { defineConfig } from "tsup";

export default defineConfig({
  entry:     ["src/bin.ts"],
  format:    ["esm"],
  target:    "node22",
  platform:  "node",
  clean:     true,
  sourcemap: true,
  banner:    { js: "#!/usr/bin/env node" },

  // Keep provider SDKs external: they ship native/runtime artifacts.
  external: ["@anthropic-ai/claude-agent-sdk", "@github/copilot-sdk", "react-devtools-core"],
});

import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/cli.ts"],
  format: ["esm"],
  platform: "node",
  target: "node20",
  clean: true,
  splitting: false,
  banner: {
    js: "#!/usr/bin/env node",
  },
  noExternal: ["@xbox-mcp/core", "@xbox-mcp/providers", "@xbox-mcp/sandbox-quickjs"],
});

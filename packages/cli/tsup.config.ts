import { copyFileSync } from "node:fs";
import { resolve } from "node:path";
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
  noExternal: [
    "@xbox-codemode/core",
    "@xbox-codemode/providers",
    "@xbox-codemode/sandbox-quickjs",
  ],
  onSuccess: async () => {
    copyFileSync(resolve(process.cwd(), "../../README.md"), resolve(process.cwd(), "README.md"));
    copyFileSync(resolve(process.cwd(), "../../LICENSE"), resolve(process.cwd(), "LICENSE"));
  },
});

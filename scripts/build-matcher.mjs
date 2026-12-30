import { build } from "vite-plus"

// Bundle only the Worker's pattern compiler. No app, credentials or network calls.
await build({
  configFile: false,
  publicDir: false,
  envDir: false,
  build: {
    outDir: "docs/assets",
    emptyOutDir: false,
    target: "es2022",
    minify: "oxc",
    rolldownOptions: {
      input: "src/pattern.ts",
      preserveEntrySignatures: "strict",
      output: { entryFileNames: "matcher.js" },
    },
  },
})

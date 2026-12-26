import { build } from "vite-plus"

// Ship a lazy, self-hosted browser module. Preview and deployment need no build.
await build({
  configFile: false,
  publicDir: false,
  envDir: false,
  build: {
    outDir: "public/vendor",
    emptyOutDir: false,
    target: "es2022",
    minify: "oxc",
    rolldownOptions: {
      input: "scripts/ai-ui.js",
      preserveEntrySignatures: "strict",
      output: {
        entryFileNames: "ai-ui.js",
      },
    },
  },
})

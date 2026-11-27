import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build, defineConfig, type Plugin } from "vite";

function emitManifestPlugin(): Plugin {
  return {
    name: "emit-mv3-manifest",
    generateBundle() {
      const manifestPath = resolve(__dirname, "manifest.json");
      const manifestSource = readFileSync(manifestPath, "utf8");
      this.emitFile({
        type: "asset",
        fileName: "manifest.json",
        source: manifestSource,
      });
    },
  };
}

function buildContentScriptsPlugin(): Plugin {
  const contentEntries = [
    {
      entry: resolve(__dirname, "src/content/main-intercept.ts"),
      fileName: "content/main-intercept.js",
      globalName: "__ssnMainIntercept",
    },
    {
      entry: resolve(__dirname, "src/content/isolated-bridge.ts"),
      fileName: "content/isolated-bridge.js",
      globalName: "__ssnIsolatedBridge",
    },
  ] as const;

  let ran = false;

  return {
    name: "build-mv3-content-scripts-iife",
    async closeBundle() {
      // Content scripts in MV3 manifest.json are classic scripts, not ES modules;
      // bundle each as a self-contained IIFE with zero top-level import/export syntax.
      if (ran) {
        return;
      }
      ran = true;
      for (const target of contentEntries) {
        await build({
          configFile: false,
          publicDir: false,
          build: {
            outDir: resolve(__dirname, "dist"),
            emptyOutDir: false,
            target: "es2022",
            lib: {
              entry: target.entry,
              formats: ["iife"],
              name: target.globalName,
            },
            rollupOptions: {
              output: {
                entryFileNames: target.fileName,
                extend: true,
              },
            },
          },
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [emitManifestPlugin(), buildContentScriptsPlugin()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      input: {
        "background/service-worker": resolve(__dirname, "src/background/service-worker.ts"),
        popup: resolve(__dirname, "src/ui/popup/popup.html"),
        options: resolve(__dirname, "src/ui/options/options.html"),
        offscreen: resolve(__dirname, "src/offscreen/offscreen.html"),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === "background/service-worker") {
            return `${chunkInfo.name}.js`;
          }
          return "assets/[name]-[hash].js";
        },
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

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

export default defineConfig({
  plugins: [emitManifestPlugin()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      input: {
        "background/service-worker": resolve(__dirname, "src/background/service-worker.ts"),
        "content/main-intercept": resolve(__dirname, "src/content/main-intercept.ts"),
        "content/isolated-bridge": resolve(__dirname, "src/content/isolated-bridge.ts"),
        popup: resolve(__dirname, "src/ui/popup/popup.html"),
        options: resolve(__dirname, "src/ui/options/options.html"),
        offscreen: resolve(__dirname, "src/offscreen/offscreen.html"),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (
            chunkInfo.name === "background/service-worker" ||
            chunkInfo.name === "content/main-intercept" ||
            chunkInfo.name === "content/isolated-bridge"
          ) {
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

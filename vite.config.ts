import { defineConfig, type Plugin } from "vite";
import { readFile } from "node:fs/promises";

// ag-psd throws on an enum value it does not know (a newer Photoshop's gradient style…), which fails the whole file.
// Its enums get their default value instead; done both when Vite pre-bundles it (dev) and when it builds.
const isAgHelpers = (id: string) => /\/ag-psd\/dist(-es)?\/helpers\.js$/.test(id.replace(/\\/g, "/").split("?")[0]);
const tolerant = (code: string) => code.replace("throw new Error(`Unrecognized value for enum: '${val}'`);", "return def;");
const agPsdTolerant: Plugin = {
  name: "ag-psd-tolerant-enums",
  transform(code, id) {
    return isAgHelpers(id) ? tolerant(code) : null;
  },
};

export default defineConfig({
  clearScreen: false,
  plugins: [agPsdTolerant],
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**", "**/.psd-samples/**"] } },
  optimizeDeps: {
    // the Photoshop reader's deep imports, bundled up front (found later they would reload the page)
    include: ["ag-psd", "ag-psd/dist/psdReader", "ag-psd/dist/descriptor"],
    esbuildOptions: {
      plugins: [
        {
          name: "ag-psd-tolerant-enums",
          setup(b) {
            b.onLoad({ filter: /helpers\.js$/ }, async (a) => (isAgHelpers(a.path) ? { contents: tolerant(await readFile(a.path, "utf8")), loader: "js" } : undefined));
          },
        },
      ],
    },
  },
  // three pages: the app, the Player's desktop widget and the Assistant's (small windows of their own)
  build: { target: "es2022", sourcemap: false, rollupOptions: { input: { main: "index.html", widget: "widget.html", assistantWidget: "assistant-widget.html", assistantOverlay: "assistant-overlay.html", calendarQuick: "calendar-quick.html", calendarWidget: "calendar-widget.html" } } },
});

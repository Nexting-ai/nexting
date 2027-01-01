import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";
const root = fileURLToPath(new URL(".", import.meta.url));
await build({
  absWorkingDir: root,
  entryPoints: ["native/session.js"],
  outfile: process.argv[2],
  bundle: true,
  format: "iife",
  target: "safari17",
  platform: "browser",
  // Same build setting as the app's Info.plist key (empty: no hosted relay).
  define: {
    __NAC_HOSTED_HOST__: JSON.stringify(process.env.NAC_HOSTED_HOST ?? ""),
    __NAC_TASKS__: JSON.stringify(process.env.COMMUNITY_MOBILE === "1"),
  },
  plugins: [
    {
      name: "native-platform",
      setup(b) {
        b.onResolve({ filter: /^node:/ }, (args) => ({
          path: args.path,
          external: true,
          sideEffects: false,
        }));
        b.onResolve(
          { filter: /^\.\/(crypto-platform|storage)\.js$/ },
          (args) => ({
            path: path.join(
              root,
              "native",
              args.path.includes("storage") ? "storage.js" : "crypto.js",
            ),
          }),
        );
      },
    },
  ],
});

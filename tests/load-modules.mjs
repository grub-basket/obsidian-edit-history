import { createRequire } from "node:module";
import esbuild from "esbuild";

/**
 * @return everything exported by the given files in src, and JSZip
 */
export async function loadModules(...names) {
    const bundle = await esbuild.build({
        stdin: {
            contents: names.map(name => `export * from "./src/${name}";`).join("\n") + `\nexport { default as JSZip } from "jszip";`,
            resolveDir: process.cwd(),
            loader: "ts",
        },
        bundle: true, write: false, format: "cjs", platform: "node",
    });
    const mod = { exports: {} };
    new Function("module", "exports", "require", bundle.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
    return mod.exports;
}

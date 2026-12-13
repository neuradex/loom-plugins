// Bundles the `yaml` package (the version loom-memory uses) into one ES module the Orca plugin's
// worker imports: Orca loads plugin files as written and refuses node_modules symlinks.
import { build } from "esbuild";
import { copyFile, readFile } from "node:fs/promises";
const { version } = JSON.parse(await readFile("node_modules/yaml/package.json", "utf8"));
await build({
	stdin: { contents: 'export { parse, parseDocument } from "yaml";', resolveDir: process.cwd(), loader: "js" },
	bundle: true, format: "esm", platform: "node", target: "node20", minify: true, legalComments: "eof",
	outfile: "plugins/orca-loom/vendor/yaml.js", logLevel: "warning",
	banner: { js: `// yaml ${version} (ISC, see LICENSE-yaml), bundled by scripts/build-orca-loom-vendor.mjs. Do not edit.\nimport { createRequire } from 'node:module'; const require = createRequire(import.meta.url);` },
});
await copyFile("node_modules/yaml/LICENSE", "plugins/orca-loom/vendor/LICENSE-yaml");
console.log("Wrote plugins/orca-loom/vendor/yaml.js");

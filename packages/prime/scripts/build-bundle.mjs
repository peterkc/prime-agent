import { chmodSync, copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const codingAgentDist = fileURLToPath(new URL("../../coding-agent/dist/", import.meta.url));
const aiDist = fileURLToPath(new URL("../../ai/dist/", import.meta.url));
const executables = ["cli", "daemon/supervisor", "daemon/worker"];
const entries = [...executables, "daemon/input", "daemon/storage", "daemon/cotal"];
const entryPoints = Object.fromEntries(entries.map((entry) => [`${entry}-runtime`, join(dist, `${entry}.js`)]));
const executablePaths = new Set(executables.map((entry) => join(dist, `${entry}.js`)));

for (const file of readdirSync(dist)) {
	if (file.startsWith("bundle-") && file.endsWith(".js")) rmSync(join(dist, file));
}
const { metafile } = await build({
	absWorkingDir: dist,
	entryPoints,
	outdir: dist,
	// Keep module-relative Prime assets at the same depth as tsc output (e.g. ../runtime/).
	chunkNames: "bundle-[name]-[hash]",
	bundle: true,
	splitting: true,
	platform: "node",
	format: "esm",
	target: "node22.19",
	tsconfigRaw: { compilerOptions: {} },
	define: { PI_BUNDLED_NODE: "true", "process.env.PI_PACKAGE_DIR": "globalThis.__primePiPackageDir" },
	// Fixture patches and the runtime must use the same installed prototypes.
	external: ["@cotal-ai/*", "@nats-io/*", "@silvia-odwyer/photon-node", "jiti"],
	banner: {
		js: 'import { createRequire as __primeCreateRequire } from "node:module"; const require = __primeCreateRequire(import.meta.url);',
	},
	legalComments: "none",
	minifySyntax: true,
	minifyWhitespace: true,
	metafile: true,
	plugins: [
		{
			name: "prime-executable-facades",
			setup(builder) {
				builder.onLoad({ filter: /(?:cli|supervisor|worker)\.js$/ }, ({ path }) => {
					if (!executablePaths.has(path)) return;
					// The public facade owns import.meta.main; keep each entry's existing body.
					const source = readFileSync(path, "utf8");
					const contents = source.replace(/^if \(import\.meta\.main\) \{/m, "export async function runAsMain() {");
					if (contents === source) throw new Error(`Missing executable guard in ${path}`);
					return { contents, resolveDir: dirname(path) };
				});
			},
		},
		{
			// As in the coding-agent Node bundle, Babel is not needed until an extension is loaded.
			name: "lazy-jiti-transform",
			setup(builder) {
				builder.onResolve({ filter: /^jiti\/static$/ }, () => ({ namespace: "lazy-jiti", path: "jiti/static" }));
				builder.onLoad({ filter: /.*/, namespace: "lazy-jiti" }, () => ({
					contents: 'export function createJiti(...args) { return require("jiti").createJiti(...args); }',
					loader: "js",
				}));
			},
		},
		{
			name: "https-proxy-agent-named-export",
			setup(builder) {
				builder.onResolve({ filter: /^https-proxy-agent$/ }, ({ kind, path }) =>
					kind === "dynamic-import" ? { namespace: "https-proxy-agent-named-export", path } : undefined,
				);
				builder.onLoad({ filter: /.*/, namespace: "https-proxy-agent-named-export" }, () => ({
					contents: 'export { HttpsProxyAgent } from "https-proxy-agent";',
					loader: "js",
					resolveDir: dist,
				}));
			},
		},
	],
});

const outputs = Object.entries(metafile.outputs);
function findContainingOutput(source) {
	return outputs.find(([, output]) => Object.keys(output.inputs).some((input) => resolve(dist, input) === source))?.[0];
}

// These modules resolve paths relative to import.meta.url, so keep their tsc directories.
for (const entry of [...executables, "kernel-setup"]) {
	const source = join(dist, `${entry}.js`);
	const output = findContainingOutput(source);
	if (!output || dirname(resolve(dist, output)) !== dirname(source)) {
		throw new Error(`Expected ${entry}.js to bundle in ${dirname(source)}; found ${output ?? "no output"}`);
	}
}

// These self-contained files are already built (and checked) by the coding-agent
// build. Put them beside the chunks whose variable import or worker URL needs them.
for (const [source, names] of [
	[join(aiDist, "api/bedrock-converse-stream.lazy.js"), ["bedrock-converse-stream"]],
	[
		join(aiDist, "auth/oauth/load.js"),
		[...readFileSync(join(aiDist, "auth/oauth/load.js"), "utf8").matchAll(/importOAuthModule\("\.\/([^"/]+)\.ts"\)/g)].map(
			([, name]) => name,
		),
	],
	[join(codingAgentDist, "utils/image-resize.js"), ["image-resize-worker"]],
	[join(codingAgentDist, "config.js"), ["codemode-worker"]],
]) {
	const containing = findContainingOutput(source);
	if (!containing || !names.length) throw new Error(`Missing lazy bundle entries for ${source}`);
	for (const name of names) {
		copyFileSync(join(codingAgentDist, "bundle/chunks", `${name}.js`), join(dist, dirname(containing), `${name}.js`));
	}
}

// Keep setup outside the bundle so define cannot rewrite its read of the caller override.
writeFileSync(join(dist, "bundle-setup.js"), `import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

globalThis.__primePiPackageDir = process.env.PI_PACKAGE_DIR;
if (!globalThis.__primePiPackageDir) {
	let dir = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
	while (dirname(dir) !== dir && !existsSync(join(dir, "package.json"))) dir = dirname(dir);
	const parent = dirname(dir);
	globalThis.__primePiPackageDir = basename(dir) === "dist" && existsSync(join(parent, "package.json")) ? parent : dir;
}
`);
for (const entry of entries) {
	const name = entry.split("/").at(-1);
	const setup = entry.includes("/") ? "../bundle-setup.js" : "./bundle-setup.js";
	const runtime = `./${name}-runtime.js`;
	const prelude = `${entry === "cli" ? "#!/usr/bin/env node\n" : ""}import "${setup}";\n`;
	const body = executables.includes(entry)
		? `import { enableCompileCache } from "node:module";
enableCompileCache();
const runtime = await import("${runtime}");
export const { ${metafile.outputs[`${entry}-runtime.js`].exports.filter((name) => name !== "runAsMain").join(", ")} } = runtime;
if (import.meta.main) await runtime.runAsMain();
`
		: `export * from "${runtime}";\n`;
	writeFileSync(join(dist, `${entry}.js`), prelude + body);
}
chmodSync(join(dist, "cli.js"), 0o755);

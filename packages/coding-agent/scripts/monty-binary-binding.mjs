import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const montyPlatform = "darwin-arm64";

export function writeMontyBinaryBinding(path, platform) {
	const wrapper = platform === montyPlatform ? 'require("@pydantic/monty/node")' : "null";
	writeFileSync(path, `export function loadBundledMonty() { return ${wrapper}; }\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const [target, outfile, buildId] = process.argv.slice(2);
	const plugins = [];
	if (target === montyPlatform) {
		const wrapperDist = dirname(createRequire(import.meta.url).resolve("@pydantic/monty/node"));
		const binding = resolve("dist/utils/monty-native-addon.js");
		writeFileSync(binding, `export const {
	MontyException, JsMontyException, NativeMountDir, NativePool, NativeSession,
	_defaultMaxCheckoutsPerWorker, _flushTelemetry, _installTelemetry, _montyVersion, _setTelemetryMetricsEnabled
} = require("@pydantic/monty-darwin-arm64/monty.darwin-arm64.node");
`);
		plugins.push({
			name: "monty-darwin-arm64",
			setup(build) {
				build.onResolve({ filter: /^\.\.\/native-addon\.js$/ }, ({ importer }) => {
					if (dirname(importer) === wrapperDist) return { path: binding };
				});
			},
		});
	}
	await Bun.build({
		entrypoints: ["./dist/bun/cli.js"],
		target: "bun",
		format: "esm",
		compile: {
			target: `bun-${target}`,
			outfile,
			autoloadDotenv: false,
			autoloadBunfig: false,
		},
		minify: {
			whitespace: true,
			syntax: true,
			identifiers: true,
			keepNames: true,
		},
		bytecode: true,
		external: ["koffi"],
		plugins,
		define: { __PI_BUILD_ID__: JSON.stringify(buildId) },
	});
}

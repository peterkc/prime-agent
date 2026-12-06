import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateBundledCatalogDir } from "./catalog-assets.mjs";
import { montyPlatform } from "./monty-binary-binding.mjs";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(packageDir, "../..");
// Full composite license from the pinned @pydantic/monty 1.7.0 package.
const MONTY_LICENSE_SHA256 = "c11b12ac4d52e01d8446a52d2b3b1ca5fe3b36fc0edb643a8bbf6e1d7e377281";
const excluded = new Set([
	"node_modules",
	".venv",
	"__pycache__",
	".pytest_cache",
	".ruff_cache",
	".mypy_cache",
	".git",
	".DS_Store",
]);

const commonAssets = [
	"package.json",
	"install.sh",
	"README.md",
	"CHANGELOG.md",
	"LICENSE",
	"prime-agent-runtime",
	"skills",
	"theme",
	"assets",
	"export-html",
	"docs",
	"examples",
	"photon_rs_bg.wasm",
	"models.bundled.json",
	"mcp-services.bundled.json",
];

export function binaryAssets(platform) {
	return platform === montyPlatform ? [...commonAssets, "monty/monty", "monty/LICENSE"] : commonAssets;
}

function checkMontyDirectory(directory, platform) {
	const stat = lstatSync(join(directory, "monty"), { throwIfNoEntry: false });
	if (stat && (platform !== montyPlatform || !stat.isDirectory()))
		throw new Error(`Unexpected Monty asset: ${directory}/monty`);
}

function includeBinaryAsset(source) {
	return !source
		.split(/[\\/]/)
		.some((part) => excluded.has(part) || part.endsWith(".pyc") || part.endsWith(".egg-info"));
}

export function copyBinaryAssets(destination, platform) {
	checkMontyDirectory(destination, platform);
	mkdirSync(destination, { recursive: true });
	const monty = join(root, "node_modules/@pydantic/monty-darwin-arm64");
	const sources = {
		"monty/monty": join(monty, "monty"),
		"monty/LICENSE": join(monty, "LICENSE"),
		"package.json": join(packageDir, "package.json"),
		"install.sh": join(root, "install.sh"),
		"README.md": join(packageDir, "README.md"),
		"CHANGELOG.md": join(packageDir, "CHANGELOG.md"),
		LICENSE: join(root, "LICENSE"),
		"prime-agent-runtime": join(root, "prime-agent-runtime"),
		skills: join(packageDir, "skills"),
		theme: join(packageDir, "src/modes/interactive/theme"),
		assets: join(packageDir, "src/modes/interactive/assets"),
		"export-html": join(packageDir, "src/core/export-html"),
		docs: join(packageDir, "docs"),
		examples: join(packageDir, "examples"),
		"photon_rs_bg.wasm": join(root, "node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm"),
		"models.bundled.json": join(packageDir, "dist/models.bundled.json"),
		"mcp-services.bundled.json": join(packageDir, "dist/mcp-services.bundled.json"),
	};
	for (const name of binaryAssets(platform)) {
		const source = sources[name];
		const target = join(destination, name);
		rmSync(target, { recursive: true, force: true });
		cpSync(source, target, {
			recursive: true,
			filter: (path) => {
				if (!includeBinaryAsset(relative(source, path))) return false;
				if (lstatSync(path).isSymbolicLink()) throw new Error(`Unexpected symlink in binary assets: ${path}`);
				if (name === "theme") return path === source || path.endsWith(".json");
				if (name === "export-html") return !path.endsWith(".ts");
				return true;
			},
		});
	}
}

export function validateBinaryAssets(directory, platform) {
	checkMontyDirectory(directory, platform);
	if (platform === montyPlatform) {
		const worker = lstatSync(join(directory, "monty/monty"));
		if (!worker.isFile() || !(worker.mode & 0o111)) throw new Error("Expected an executable Monty worker: monty/monty");
		const license = join(directory, "monty/LICENSE");
		if (
			!lstatSync(license).isFile() ||
			createHash("sha256").update(readFileSync(license)).digest("hex") !== MONTY_LICENSE_SHA256
		) {
			throw new Error("Invalid Monty license: monty/LICENSE");
		}
	}
	for (const name of binaryAssets(platform)) lstatSync(join(directory, name));
	validateBundledCatalogDir(directory);
	for (const name of [
		"prime-agent-runtime/pyproject.toml",
		"prime-agent-runtime/src/rlm/repl.py",
		"theme/prime.json",
		"theme/dark.json",
		"theme/light.json",
		"export-html/template.html",
		"export-html/template.css",
		"export-html/template.js",
		"export-html/vendor/marked.min.js",
		"export-html/vendor/highlight.min.js",
	]) {
		if (!lstatSync(join(directory, name)).isFile()) throw new Error(`Missing binary asset: ${name}`);
	}
	function visit(path) {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink() || !includeBinaryAsset(relative(directory, path))) {
			throw new Error(`Unexpected binary asset: ${path}`);
		}
		if (stat.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
	}
	visit(directory);
}

/**
 * Fork build version: the package version's release part plus the commit, for example
 * `0.9.8+fork.683337fd4`. A build from uncommitted code ends in `.dirty`.
 */
export function forkBinaryVersion(packageVersion, commit, dirty) {
	const release = packageVersion.split("+")[0];
	return `${release}+fork.${commit}${dirty ? ".dirty" : ""}`;
}

export function setBinaryVersion(directory, version) {
	const path = join(directory, "package.json");
	const metadata = JSON.parse(readFileSync(path, "utf8"));
	metadata.version = version;
	writeFileSync(path, `${JSON.stringify(metadata, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	copyBinaryAssets(resolve(process.argv[2] ?? join(packageDir, "dist")));
}

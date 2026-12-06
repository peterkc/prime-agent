import { execFileSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const pkg = resolve(__dirname, "..");
const target = "linux-x64";
let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "monty-assets-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function script(module: string, call: string, ...args: string[]) {
	return execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import * as m from './scripts/${module}.mjs'; m.${call}(...process.argv.slice(1));`,
			...args,
		],
		{ cwd: pkg, encoding: "utf8", stdio: "pipe" },
	);
}
function assemble() {
	execFileSync(
		process.execPath,
		[resolve(pkg, "../../scripts/assemble-release-archives.mjs"), join(root, "bin"), join(root, "out"), "1.2.3"],
		{ stdio: "pipe" },
	);
}
function stage(platform: string) {
	const dir = join(root, "bin", platform);
	script("copy-binary-assets", "copyBinaryAssets", dir, target);
	writeFileSync(join(dir, "prime-agent"), "fake binary", { mode: 0o755 });
	return dir;
}
it("copies, validates and archives an unsupported target with no Monty binding or sidecars", () => {
	const dir = stage(target);
	const binding = join(root, "binding.js");
	script("monty-binary-binding", "writeMontyBinaryBinding", binding, target);
	expect(readFileSync(binding, "utf8")).toMatch(/^export function loadBundledMonty\(\) \{\s*return null;\s*\}\s*$/);
	assemble();
	const listing = execFileSync("tar", ["-tzf", join(root, "out", "prime-agent-1.2.3-linux-x64.tar.gz")], {
		encoding: "utf8",
	});
	expect(listing.split("\n")).toContain("prime-agent");
	expect(listing).not.toMatch(/^monty(?:\/|$)/m);
	mkdirSync(join(dir, "monty"));
	expect(() => script("copy-binary-assets", "validateBinaryAssets", dir, target)).toThrow(/Unexpected Monty/);
	expect(() => script("copy-binary-assets", "copyBinaryAssets", dir, target)).toThrow(/Unexpected Monty/);
});

it.each(["missing worker", "missing license", "non-executable worker", "truncated license", "symlinked worker"])(
	"rejects %s before Darwin arm64 archive assembly",
	(fault) => {
		const dir = stage("darwin-arm64");
		mkdirSync(join(dir, "monty"));
		const worker = join(dir, "monty/monty");
		const license = join(dir, "monty/LICENSE");
		if (fault === "symlinked worker") symlinkSync(join(dir, "prime-agent"), worker);
		else if (fault !== "missing worker") writeFileSync(worker, "worker", { mode: 0o755 });
		if (fault === "non-executable worker") chmodSync(worker, 0o644);
		if (fault === "truncated license") writeFileSync(license, "MIT");
		else if (fault !== "missing license")
			copyFileSync(resolve(pkg, "../../node_modules/@pydantic/monty/LICENSE"), license);
		expect(assemble).toThrow(/monty\/(monty|LICENSE)/);
		expect(existsSync(join(root, "out", "prime-agent-1.2.3-darwin-arm64.tar.gz"))).toBe(false);
	},
);

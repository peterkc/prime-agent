import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { basename, delimiter, dirname, join, resolve } from "path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyAgentDirArg } from "../src/cli/agent-dir-arg.ts";
import * as config from "../src/config.ts";
import {
	detectInstallChange,
	detectInstallMethod,
	findNodePackageDir,
	getConfiguredSelfUpdateArgv,
	getSelfUpdateCommand,
	getSelfUpdateUnavailableInstruction,
	getUpdateInstruction,
	makeConfiguredSelfUpdateCommand,
} from "../src/config.ts";
import { discoverAndLoadExtensions } from "../src/core/extensions/loader.ts";
import { resolveProjectTrusted } from "../src/core/project-trust.ts";
import { loadPromptTemplates } from "../src/core/prompt-templates.ts";
import { loadSkills } from "../src/core/skills.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { loadMcpConfig } from "../src/extensions/mcp/config.ts";
import * as publicApi from "../src/index.ts";
import { withCliResolvedLocations } from "../src/locations.ts";

const execPathDescriptor = Object.getOwnPropertyDescriptor(process, "execPath");
const originalPath = process.env.PATH;
const originalPiPackageDir = process.env.PI_PACKAGE_DIR;
const originalArgv1 = process.argv[1];
let tempDir: string | undefined;

function setExecPath(value: string): void {
	Object.defineProperty(process, "execPath", {
		value,
		configurable: true,
	});
}

afterEach(() => {
	if (execPathDescriptor) {
		Object.defineProperty(process, "execPath", execPathDescriptor);
	}
	if (originalPath === undefined) {
		delete process.env.PATH;
	} else {
		process.env.PATH = originalPath;
	}
	if (originalPiPackageDir === undefined) {
		delete process.env.PI_PACKAGE_DIR;
	} else {
		process.env.PI_PACKAGE_DIR = originalPiPackageDir;
	}
	if (originalArgv1 === undefined) {
		process.argv.splice(1, 1);
	} else {
		process.argv[1] = originalArgv1;
	}
	if (tempDir) {
		chmodSync(tempDir, 0o700);
		rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}
});

function createNpmPrefixInstall(template = "pi-prefix-"): { prefix: string; packageDir: string } {
	const prefix = mkdtempSync(join(tmpdir(), template));
	const root = join(prefix, "lib", "node_modules");
	const scopeDir = join(root, "@earendil-works");
	const packageDir = join(scopeDir, "pi-coding-agent");
	mkdirSync(packageDir, { recursive: true });
	tempDir = prefix;
	process.env.PI_PACKAGE_DIR = packageDir;
	setExecPath(join(packageDir, "dist", "cli.js"));
	return { prefix, packageDir };
}

function createPnpmGlobalInstall(): { root: string; packageDir: string } {
	const temp = mkdtempSync(join(tmpdir(), "pi-pnpm-"));
	const binDir = join(temp, "bin");
	const root = join(temp, "pnpm", "global", "5", "node_modules");
	const packageDir = join(root, "@mariozechner", "pi-coding-agent");
	mkdirSync(packageDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(binDir, process.platform === "win32" ? "pnpm.cmd" : "pnpm"), createFakePnpmScript(root));
	chmodSync(join(binDir, process.platform === "win32" ? "pnpm.cmd" : "pnpm"), 0o755);
	tempDir = temp;
	process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
	process.env.PI_PACKAGE_DIR = packageDir;
	setExecPath(
		join(
			root,
			".pnpm",
			"@mariozechner+pi-coding-agent@0.0.0",
			"node_modules",
			"@mariozechner",
			"pi-coding-agent",
			"dist",
			"cli.js",
		),
	);
	return { root, packageDir };
}

function createYarnGlobalInstall(): { globalDir: string; packageDir: string } {
	const temp = mkdtempSync(join(tmpdir(), "pi-yarn-"));
	const binDir = join(temp, "bin");
	const globalDir = join(temp, "yarn", "global");
	const packageDir = join(globalDir, "node_modules", "@mariozechner", "pi-coding-agent");
	mkdirSync(packageDir, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(binDir, process.platform === "win32" ? "yarn.cmd" : "yarn"), createFakeYarnScript(globalDir));
	chmodSync(join(binDir, process.platform === "win32" ? "yarn.cmd" : "yarn"), 0o755);
	tempDir = temp;
	process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
	process.env.PI_PACKAGE_DIR = packageDir;
	setExecPath(join(globalDir, ".yarn", "@mariozechner", "pi-coding-agent", "dist", "cli.js"));
	return { globalDir, packageDir };
}

function createBunGlobalInstall(): { packageDir: string } {
	const temp = mkdtempSync(join(tmpdir(), "pi-bun-"));
	const prefix = join(temp, ".bun");
	const bunBin = join(prefix, "bin");
	const root = join(prefix, "install", "global", "node_modules");
	const scopeDir = join(root, "@earendil-works");
	const packageDir = join(scopeDir, "pi-coding-agent");
	mkdirSync(packageDir, { recursive: true });
	mkdirSync(bunBin, { recursive: true });
	writeFileSync(join(bunBin, process.platform === "win32" ? "bun.cmd" : "bun"), createFakeBunScript(bunBin));
	chmodSync(join(bunBin, process.platform === "win32" ? "bun.cmd" : "bun"), 0o755);
	tempDir = temp;
	process.env.PATH = `${bunBin}${delimiter}${originalPath ?? ""}`;
	process.env.PI_PACKAGE_DIR = packageDir;
	setExecPath(join(packageDir, "dist", "cli.js"));
	return { packageDir };
}

function createFakePnpmScript(root: string): string {
	if (process.platform === "win32") {
		return `@echo off\r\nif "%1"=="root" if "%2"=="-g" echo ${root}\r\n`;
	}
	const escapedRoot = root.replaceAll("'", "'\\''");
	return `#!/bin/sh\nif [ "$1" = "root" ] && [ "$2" = "-g" ]; then\n\tprintf '%s\\n' '${escapedRoot}'\n\texit 0\nfi\nexit 1\n`;
}

function createFakeYarnScript(globalDir: string): string {
	if (process.platform === "win32") {
		return `@echo off\r\nif "%1"=="global" if "%2"=="dir" echo ${globalDir}\r\n`;
	}
	const escapedGlobalDir = globalDir.replaceAll("'", "'\\''");
	return `#!/bin/sh\nif [ "$1" = "global" ] && [ "$2" = "dir" ]; then\n\tprintf '%s\\n' '${escapedGlobalDir}'\n\texit 0\nfi\nexit 1\n`;
}

function createFakeBunScript(bunBin: string): string {
	if (process.platform === "win32") {
		return `@echo off\r\nif "%1"=="pm" if "%2"=="bin" if "%3"=="-g" echo ${bunBin}\r\n`;
	}
	const escapedBunBin = bunBin.replaceAll("'", "'\\''");
	return `#!/bin/sh\nif [ "$1" = "pm" ] && [ "$2" = "bin" ] && [ "$3" = "-g" ]; then\n\tprintf '%s\\n' '${escapedBunBin}'\n\texit 0\nfi\nexit 1\n`;
}

describe("findNodePackageDir", () => {
	test("skips binary metadata copied into dist", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-package-dir-"));
		const distDir = join(tempDir, "dist");
		const bundleDir = join(distDir, "bundle");
		mkdirSync(bundleDir, { recursive: true });
		writeFileSync(join(tempDir, "package.json"), "{}");
		writeFileSync(join(distDir, "package.json"), "{}");

		expect(findNodePackageDir(bundleDir)).toBe(tempDir);
	});
});

describe("detectInstallMethod", () => {
	test("detects pnpm from Windows .pnpm install paths", () => {
		setExecPath(
			"C:\\Users\\Admin\\Documents\\pnpm-repository\\global\\5\\.pnpm\\@earendil-works+pi-coding-agent@0.67.68\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js",
		);

		expect(detectInstallMethod()).toBe("pnpm");
		expect(getUpdateInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Run: pnpm install -g --ignore-scripts --config.minimumReleaseAge=0 @earendil-works/pi-coding-agent",
		);
	});

	test("does not self-update unknown wrapper installs", () => {
		setExecPath("/usr/local/bin/node");

		expect(detectInstallMethod()).toBe("unknown");
		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toBeUndefined();
		expect(getUpdateInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Update @earendil-works/pi-coding-agent using the package manager, wrapper, or source checkout that provides this installation.",
		);
	});

	// Issue #7756
	test("does not name pnpm for unmanaged installs under PNPM_HOME", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-pnpm-home-"));
		const packageDir = join(
			tempDir,
			".local",
			"share",
			"pnpm",
			"global-nub",
			"5",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
		);
		mkdirSync(packageDir, { recursive: true });
		process.env.PI_PACKAGE_DIR = packageDir;
		process.env.PATH = "";
		process.argv[1] = join(packageDir, "dist", "cli.js");
		setExecPath(join(packageDir, "dist", "cli.js"));

		expect(detectInstallMethod()).toBe("pnpm");
		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toBeUndefined();
		expect(getSelfUpdateUnavailableInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Update @earendil-works/pi-coding-agent using the package manager, wrapper, or source checkout that provides this installation.",
		);
	});

	test("self-updates npm installs from custom prefixes", () => {
		const { prefix } = createNpmPrefixInstall();

		const command = getSelfUpdateCommand("@earendil-works/pi-coding-agent");

		expect(detectInstallMethod()).toBe("npm");
		expect(command).toEqual({
			command: "npm",
			args: [
				"--prefix",
				prefix,
				"install",
				"-g",
				"--ignore-scripts",
				"--min-release-age=0",
				"@earendil-works/pi-coding-agent",
			],
			display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @earendil-works/pi-coding-agent`,
		});
	});

	test("self-updates exact npm versions without uninstalling the current package", () => {
		const { prefix } = createNpmPrefixInstall();

		const command = getSelfUpdateCommand("@earendil-works/pi-coding-agent", undefined, {
			packageName: "@earendil-works/pi-coding-agent",
			installSpec: "@earendil-works/pi-coding-agent@1.2.3",
		});

		expect(command).toEqual({
			command: "npm",
			args: [
				"--prefix",
				prefix,
				"install",
				"-g",
				"--ignore-scripts",
				"--min-release-age=0",
				"@earendil-works/pi-coding-agent@1.2.3",
			],
			display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @earendil-works/pi-coding-agent@1.2.3`,
		});
	});

	test("self-updates renamed packages from the current install prefix", () => {
		const { prefix } = createNpmPrefixInstall();

		const command = getSelfUpdateCommand("@mariozechner/pi-coding-agent", undefined, "@new-scope/pi");

		expect(command).toEqual({
			command: "npm",
			args: ["--prefix", prefix, "install", "-g", "--ignore-scripts", "--min-release-age=0", "@new-scope/pi"],
			display: `npm --prefix ${prefix} uninstall -g @mariozechner/pi-coding-agent && npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @new-scope/pi`,
			steps: [
				{
					command: "npm",
					args: ["--prefix", prefix, "uninstall", "-g", "@mariozechner/pi-coding-agent"],
					display: `npm --prefix ${prefix} uninstall -g @mariozechner/pi-coding-agent`,
				},
				{
					command: "npm",
					args: ["--prefix", prefix, "install", "-g", "--ignore-scripts", "--min-release-age=0", "@new-scope/pi"],
					display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @new-scope/pi`,
				},
			],
		});
	});

	test("self-update respects configured npmCommand", () => {
		const { prefix } = createNpmPrefixInstall();

		const command = getSelfUpdateCommand("@earendil-works/pi-coding-agent", ["npm", "--prefix", prefix]);

		expect(command).toEqual({
			command: "npm",
			args: [
				"--prefix",
				prefix,
				"install",
				"-g",
				"--ignore-scripts",
				"--min-release-age=0",
				"@earendil-works/pi-coding-agent",
			],
			display: `npm --prefix ${prefix} install -g --ignore-scripts --min-release-age=0 @earendil-works/pi-coding-agent`,
		});
	});

	test("self-update treats empty npmCommand as unset", () => {
		const { prefix } = createNpmPrefixInstall();

		const command = getSelfUpdateCommand("@earendil-works/pi-coding-agent", []);

		expect(command?.args).toEqual([
			"--prefix",
			prefix,
			"install",
			"-g",
			"--ignore-scripts",
			"--min-release-age=0",
			"@earendil-works/pi-coding-agent",
		]);
	});

	test("quotes npm self-update display paths", () => {
		const { prefix } = createNpmPrefixInstall("pi prefix ");

		const command = getSelfUpdateCommand("@earendil-works/pi-coding-agent");

		expect(command?.display).toBe(
			`npm --prefix "${prefix}" install -g --ignore-scripts --min-release-age=0 @earendil-works/pi-coding-agent`,
		);
	});

	test("does not infer Windows npm custom prefixes from package paths", () => {
		const packageDir = "C:\\Users\\Admin\\npm prefix\\node_modules\\@earendil-works\\pi-coding-agent";
		process.env.PI_PACKAGE_DIR = packageDir;
		setExecPath(`${packageDir}\\dist\\cli.js`);

		expect(detectInstallMethod()).toBe("npm");
		expect(getUpdateInstruction("@earendil-works/pi-coding-agent")).toBe(
			"Run: npm install -g --ignore-scripts --min-release-age=0 @earendil-works/pi-coding-agent",
		);
	});

	test("self-updates bun global installs from bun pm bin", () => {
		createBunGlobalInstall();

		const command = getSelfUpdateCommand("@earendil-works/pi-coding-agent");

		expect(detectInstallMethod()).toBe("bun");
		expect(command).toEqual({
			command: "bun",
			args: ["install", "-g", "--ignore-scripts", "--minimum-release-age=0", "@earendil-works/pi-coding-agent"],
			display: "bun install -g --ignore-scripts --minimum-release-age=0 @earendil-works/pi-coding-agent",
		});
	});

	test("self-updates renamed pnpm global installs by removing the old package first", () => {
		createPnpmGlobalInstall();

		const command = getSelfUpdateCommand("@mariozechner/pi-coding-agent", undefined, "@new-scope/pi");

		expect(detectInstallMethod()).toBe("pnpm");
		expect(command).toEqual({
			command: "pnpm",
			args: ["install", "-g", "--ignore-scripts", "--config.minimumReleaseAge=0", "@new-scope/pi"],
			display:
				"pnpm remove -g @mariozechner/pi-coding-agent && pnpm install -g --ignore-scripts --config.minimumReleaseAge=0 @new-scope/pi",
			steps: [
				{
					command: "pnpm",
					args: ["remove", "-g", "@mariozechner/pi-coding-agent"],
					display: "pnpm remove -g @mariozechner/pi-coding-agent",
				},
				{
					command: "pnpm",
					args: ["install", "-g", "--ignore-scripts", "--config.minimumReleaseAge=0", "@new-scope/pi"],
					display: "pnpm install -g --ignore-scripts --config.minimumReleaseAge=0 @new-scope/pi",
				},
			],
		});
	});

	test("self-updates pnpm v11 global installs resolved through the store", () => {
		const temp = mkdtempSync(join(tmpdir(), "pi-pnpm11-"));
		const binDir = join(temp, "bin");
		const root = join(temp, "Library", "pnpm", "global", "v11");
		const packageName = "@earendil-works/pi-coding-agent";
		const globalPackageDir = join(root, "11e9a", "node_modules", "@earendil-works", "pi-coding-agent");
		const storePackageDir = join(
			temp,
			"Library",
			"pnpm",
			"store",
			"v11",
			"links",
			"@earendil-works",
			"pi-coding-agent",
			"0.75.0",
			"hash",
			"node_modules",
			"@earendil-works",
			"pi-coding-agent",
		);
		mkdirSync(globalPackageDir, { recursive: true });
		mkdirSync(storePackageDir, { recursive: true });
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(globalPackageDir, "package.json"), "{}");
		writeFileSync(join(binDir, process.platform === "win32" ? "pnpm.cmd" : "pnpm"), createFakePnpmScript(root));
		chmodSync(join(binDir, process.platform === "win32" ? "pnpm.cmd" : "pnpm"), 0o755);
		tempDir = temp;
		process.env.PATH = `${binDir}${delimiter}${originalPath ?? ""}`;
		process.env.PI_PACKAGE_DIR = storePackageDir;
		process.argv[1] = join(globalPackageDir, "dist", "cli.js");
		setExecPath(join(storePackageDir, "dist", "cli.js"));

		const command = getSelfUpdateCommand(packageName);

		expect(detectInstallMethod()).toBe("pnpm");
		expect(command).toEqual({
			command: "pnpm",
			args: ["install", "-g", "--ignore-scripts", "--config.minimumReleaseAge=0", packageName],
			display: `pnpm install -g --ignore-scripts --config.minimumReleaseAge=0 ${packageName}`,
		});
	});

	test("self-updates renamed yarn global installs by removing the old package first", () => {
		createYarnGlobalInstall();

		const command = getSelfUpdateCommand("@mariozechner/pi-coding-agent", undefined, "@new-scope/pi");

		expect(detectInstallMethod()).toBe("yarn");
		expect(command).toEqual({
			command: "yarn",
			args: ["global", "add", "--ignore-scripts", "@new-scope/pi"],
			display: "yarn global remove @mariozechner/pi-coding-agent && yarn global add --ignore-scripts @new-scope/pi",
			steps: [
				{
					command: "yarn",
					args: ["global", "remove", "@mariozechner/pi-coding-agent"],
					display: "yarn global remove @mariozechner/pi-coding-agent",
				},
				{
					command: "yarn",
					args: ["global", "add", "--ignore-scripts", "@new-scope/pi"],
					display: "yarn global add --ignore-scripts @new-scope/pi",
				},
			],
		});
	});

	test("self-updates renamed bun global installs by removing the old package first", () => {
		createBunGlobalInstall();

		const command = getSelfUpdateCommand("@mariozechner/pi-coding-agent", undefined, "@new-scope/pi");

		expect(detectInstallMethod()).toBe("bun");
		expect(command).toEqual({
			command: "bun",
			args: ["install", "-g", "--ignore-scripts", "--minimum-release-age=0", "@new-scope/pi"],
			display:
				"bun uninstall -g @mariozechner/pi-coding-agent && bun install -g --ignore-scripts --minimum-release-age=0 @new-scope/pi",
			steps: [
				{
					command: "bun",
					args: ["uninstall", "-g", "@mariozechner/pi-coding-agent"],
					display: "bun uninstall -g @mariozechner/pi-coding-agent",
				},
				{
					command: "bun",
					args: ["install", "-g", "--ignore-scripts", "--minimum-release-age=0", "@new-scope/pi"],
					display: "bun install -g --ignore-scripts --minimum-release-age=0 @new-scope/pi",
				},
			],
		});
	});

	test("does not self-update when npm install path is not writable", () => {
		const { packageDir } = createNpmPrefixInstall();
		chmodSync(packageDir, 0o500);

		expect(getSelfUpdateCommand("@earendil-works/pi-coding-agent")).toBeUndefined();
		expect(getSelfUpdateUnavailableInstruction("@earendil-works/pi-coding-agent")).toContain(
			"the install path is not writable",
		);
	});
});

describe("detectInstallChange", () => {
	// Regression test for #10439: a deleted pnpm install must not fall back to a package.json further up.
	test("reports a removed install instead of reading a package.json further up", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-install-change-"));
		const installDir = join(tempDir, "global", "hash");
		mkdirSync(installDir, { recursive: true });
		writeFileSync(join(tempDir, "package.json"), JSON.stringify({ version: "0.0.1" }));
		rmSync(installDir, { recursive: true, force: true });
		expect(detectInstallChange(join(installDir, "package.json"))).toEqual({ kind: "removed" });
	});
});

describe("configured self-update command", () => {
	const originalSelfUpdateCommand = process.env.PI_SELF_UPDATE_COMMAND;

	afterEach(() => {
		if (originalSelfUpdateCommand === undefined) {
			delete process.env.PI_SELF_UPDATE_COMMAND;
		} else {
			process.env.PI_SELF_UPDATE_COMMAND = originalSelfUpdateCommand;
		}
	});

	test("prefers PI_SELF_UPDATE_COMMAND over the setting and splits it on whitespace", () => {
		process.env.PI_SELF_UPDATE_COMMAND = "  nub   upgrade {installSpec} ";

		expect(getConfiguredSelfUpdateArgv(["mise", "upgrade"])).toEqual(["nub", "upgrade", "{installSpec}"]);
	});

	test("uses the setting when PI_SELF_UPDATE_COMMAND is unset or blank", () => {
		process.env.PI_SELF_UPDATE_COMMAND = " ";

		expect(getConfiguredSelfUpdateArgv(["mise", "upgrade", "npm:{packageName}"])).toEqual([
			"mise",
			"upgrade",
			"npm:{packageName}",
		]);
		expect(getConfiguredSelfUpdateArgv([])).toBeUndefined();
		expect(getConfiguredSelfUpdateArgv(undefined)).toBeUndefined();
	});

	test("fills placeholders in every argument", () => {
		const command = makeConfiguredSelfUpdateCommand(
			["wrapper", "install", "{installSpec}", "--name={packageName}", "--version", "{version}", "{unknown}"],
			{ packageName: "@earendil-works/pi-coding-agent", version: "1.2.3" },
		);

		expect(command).toEqual({
			command: "wrapper",
			args: [
				"install",
				"@earendil-works/pi-coding-agent@1.2.3",
				"--name=@earendil-works/pi-coding-agent",
				"--version",
				"1.2.3",
				"{unknown}",
			],
			display:
				"wrapper install @earendil-works/pi-coding-agent@1.2.3 --name=@earendil-works/pi-coding-agent --version 1.2.3 {unknown}",
		});
	});
});

describe("pi-agent identity", () => {
	let identityDir: string;

	beforeEach(() => {
		identityDir = mkdtempSync(join(tmpdir(), "prime-identity-"));
		tempDir = identityDir;
	});

	test("exports the pi-agent identity and exact environment names", () => {
		expect({
			APP_NAME: publicApi.APP_NAME,
			ENV_PREFIX: publicApi.ENV_PREFIX,
			ENV_AGENT_DIR: publicApi.ENV_AGENT_DIR,
		}).toEqual({
			APP_NAME: "pi-agent",
			ENV_PREFIX: "PI_AGENT",
			ENV_AGENT_DIR: "PI_AGENT_CODING_AGENT_DIR",
		});
		expect(config.CONFIG_DIR_NAME).toBe(".prime/agent");
		expect(config.ENV_SESSION_DIR).toBe("PI_AGENT_CODING_AGENT_SESSION_DIR");
	});

	test.each([
		["unset overrides", undefined, undefined, ".pi-agent/agent"],
		["Prime override", "~/custom-agent", undefined, "custom-agent"],
		["legacy override ignored", undefined, "~/legacy-agent", ".pi-agent/agent"],
		["Prime override wins", "~/custom-agent", "~/legacy-agent", "custom-agent"],
	] as const)("resolves the agent folder with %s", (_name, prime, legacy, expected) => {
		vi.stubEnv("HOME", identityDir);
		vi.stubEnv("PI_AGENT_HOME", undefined);
		vi.stubEnv("PI_AGENT_CODING_AGENT_DIR", prime);
		vi.stubEnv("PRIME_AGENT_CODING_AGENT_DIR", legacy);
		expect(config.getAgentDir()).toBe(join(homedir(), expected));
		vi.stubEnv("PI_AGENT_CODING_AGENT_DIR", undefined);
		vi.stubEnv("PRIME_AGENT_CODING_AGENT_DIR", undefined);
		expect(config.getAgentDir()).toBe(join(homedir(), ".pi-agent", "agent"));
	});

	test.each(["", " "])("refuses a blank agent folder instead of selecting the default (%j)", (value) => {
		vi.stubEnv("HOME", identityDir);
		vi.stubEnv("PI_AGENT_CODING_AGENT_DIR", value);
		expect(() => config.getAgentDir()).toThrow("PI_AGENT_CODING_AGENT_DIR must name a directory");
		expect(existsSync(join(identityDir, ".prime"))).toBe(false);
	});

	test.each([
		["prime---agent", "PRIME_AGENT"],
		["__prime..agent__", "PRIME_AGENT"],
		["--", "PI"],
	])("normalizes the environment prefix for %s", (name, expected) => {
		const packageDir = identityDir;
		writeFileSync(join(packageDir, "package.json"), JSON.stringify({ piConfig: { name } }));
		const script = join(packageDir, "prefix.mts");
		const configUrl = pathToFileURL(resolve(__dirname, "../src/config.ts")).href;
		writeFileSync(
			script,
			`import * as config from ${JSON.stringify(configUrl)};
console.log(JSON.stringify([config.ENV_PREFIX, config.ENV_AGENT_DIR, config.ENV_SESSION_DIR]));
`,
		);
		const result = spawnSync(process.execPath, [script], {
			env: { ...process.env, PI_PACKAGE_DIR: packageDir },
			encoding: "utf8",
			timeout: 10000,
		});
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual([
			expected,
			`${expected}_CODING_AGENT_DIR`,
			`${expected}_CODING_AGENT_SESSION_DIR`,
		]);
	});

	test("--agent-dir sets PI_AGENT_CODING_AGENT_DIR and leaves PRIME_AGENT_CODING_AGENT_DIR untouched", () => {
		const agentDir = join(identityDir, "cli-agent");
		const legacyAgentDir = join(identityDir, "legacy-agent");
		vi.stubEnv("PI_AGENT_CODING_AGENT_DIR", join(identityDir, "env-agent"));
		vi.stubEnv("PRIME_AGENT_CODING_AGENT_DIR", legacyAgentDir);

		applyAgentDirArg(["--agent-dir", agentDir]);

		expect(process.env.PI_AGENT_CODING_AGENT_DIR).toBe(agentDir);
		expect(process.env.PRIME_AGENT_CODING_AGENT_DIR).toBe(legacyAgentDir);
	});

	test("reads project settings from .prime/agent", () => {
		const projectDir = identityDir;
		const settingsDir = join(projectDir, ".prime", "agent");
		mkdirSync(settingsDir, { recursive: true });
		writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ theme: "light" }));
		const settings = publicApi.SettingsManager.create(projectDir, join(projectDir, "user-agent"));
		expect(settings.getTheme()).toBe("light");
		expect(settings.getProjectSettings()).toMatchObject({ theme: "light" });
	});

	test("creates a session file under PI_AGENT_CODING_AGENT_SESSION_DIR", () => {
		const projectDir = identityDir;
		const sourceDir = join(projectDir, "source-sessions");
		const sessionDir = join(projectDir, "override-sessions");
		const agentDir = join(projectDir, "agent");
		const source = publicApi.SessionManager.create(projectDir, sourceDir);
		source.appendMessage({ role: "user", content: "saved input", timestamp: 0 });
		const cliPath = resolve(__dirname, "../src/cli.ts");
		const resolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
		const result = spawnSync(
			process.execPath,
			["--import", resolverUrl, cliPath, "--fork", source.getSessionFile()!, "--model", "missing-model", "-p", "hi"],
			{
				cwd: projectDir,
				env: {
					...process.env,
					PI_AGENT_CODING_AGENT_DIR: agentDir,
					PI_CODING_AGENT_DIR: agentDir,
					PI_AGENT_CODING_AGENT_SESSION_DIR: sessionDir,
					PI_OFFLINE: "1",
				},
				encoding: "utf8",
				timeout: 10000,
			},
		);
		expect(result.status, result.stderr).toBe(1);
		expect(result.stderr).toContain("missing-model");
		const files = readdirSync(sessionDir);
		expect(files).toHaveLength(1);
		const [sessionFile] = files;
		expect(sessionFile).toMatch(/\.jsonl$/);
		expect(readFileSync(join(sessionDir, sessionFile), "utf8")).toContain("saved input");
		expect(readdirSync(sourceDir)).toHaveLength(1);
	});
});

test("AC-22: project settings follow only the independently configured folder and trust decision", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-agent-project-"));
	tempDir = cwd;
	const project = join(cwd, "alternative");
	mkdirSync(project);
	writeFileSync(join(project, "settings.json"), '{"theme":"light","sessionDir":"marked"}');
	vi.stubEnv("PI_AGENT_PROJECT_DIR", "alternative");
	const agent = join(cwd, "global");
	const refused = publicApi.SettingsManager.create(cwd, agent, { projectTrusted: false });
	expect(refused.getProjectSettings()).toEqual({});
	expect(refused.getSessionDir()).toBeUndefined();
	const trusted = publicApi.SettingsManager.create(cwd, agent, { projectTrusted: true });
	expect(trusted.getProjectSettings()).toMatchObject({ theme: "light", sessionDir: "marked" });
});

describe("the location resolver", () => {
	const overrides = [
		["CODING_AGENT_DIR", "directory", (result: config.ResolvedLocations) => result.agent],
		["HOME", "directory", (result: config.ResolvedLocations) => result.product],
		["PROJECT_DIR", "directory", (result: config.ResolvedLocations) => result.project],
		["CODING_AGENT_SESSION_DIR", "directory", (result: config.ResolvedLocations) => result.sessionRoot],
		["SETTINGS_FILE", "output", (result: config.ResolvedLocations) => result.files.settings],
		["AUTH_FILE", "output", (result: config.ResolvedLocations) => result.files.auth],
		["MODELS_FILE", "input", (result: config.ResolvedLocations) => result.files.models],
		["MCP_CONFIG", "input", (result: config.ResolvedLocations) => result.files.mcp],
		["MESH_DIR", "directory", (result: config.ResolvedLocations) => result.files.mesh],
		["SKILLS_DIR", "directory", (result: config.ResolvedLocations) => result.files.skills],
		["EXTENSIONS_DIR", "directory", (result: config.ResolvedLocations) => result.files.extensions],
		["KERNEL_VENV", "directory", (result: config.ResolvedLocations) => result.kernelVenv],
		["KERNEL_PYTHON", "input", (result: config.ResolvedLocations) => result.kernelPython],
	] as const;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-location-"));
		vi.stubEnv("HOME", tempDir);
		for (const [suffix] of overrides) vi.stubEnv(`PI_AGENT_${suffix}`, undefined);
	});
	afterEach(() => vi.unstubAllEnvs());

	test.each(overrides)("selects a valid %s override and refuses the wrong kind", (suffix, kind, get) => {
		const path = join(tempDir!, "selected");
		const wrong = join(tempDir!, "wrong");
		const variable = `PI_AGENT_${suffix}`;
		if (kind === "directory") writeFileSync(wrong, "not a directory");
		else mkdirSync(wrong);
		if (kind === "input") writeFileSync(path, "fixture");
		vi.stubEnv(variable, path);
		expect(get(config.resolveLocations())).toMatchObject({ path, source: "environment" });
		if (kind !== "input") expect(existsSync(path)).toBe(false);
		vi.stubEnv(variable, wrong);
		expect(() => config.resolveLocations()).toThrow(variable);
		vi.stubEnv(variable, " ");
		expect(() => config.resolveLocations()).toThrow(variable);
		if (kind === "input") {
			vi.stubEnv(variable, join(tempDir!, "missing"));
			expect(() => config.resolveLocations()).toThrow(variable);
		}
	});

	test("moves the implicit user folder with the product home, below an explicit folder", () => {
		const product = join(tempDir!, "product");
		const flag = join(tempDir!, "flag-agent");
		vi.stubEnv("PI_AGENT_HOME", product);
		expect(config.getAgentDir()).toBe(join(product, "agent"));
		expect(config.resolveLocations().agent).toEqual({ path: join(product, "agent"), source: "default" });
		expect(config.resolveLocations().files.auth.path).toBe(join(product, "agent", "auth.json"));
		expect(config.resolveLocations({ agentDir: flag, agentSource: "flag" }).agent.path).toBe(flag);
		vi.stubEnv("PI_AGENT_CODING_AGENT_DIR", join(tempDir!, "env-agent"));
		expect(config.resolveLocations().agent.path).toBe(join(tempDir!, "env-agent"));
	});

	test("keeps shared and private defaults apart and ignores the other build", () => {
		for (const [suffix] of overrides) vi.stubEnv(`PRIME_AGENT_${suffix}`, join(tempDir!, "foreign"));
		vi.stubEnv("RLM_AGENT_DIR", join(tempDir!, "foreign"));
		const home = join(tempDir!, ".pi-agent");
		const agent = join(home, "agent");
		const result = config.resolveLocations();
		for (const [suffix, , get] of overrides) expect(get(result).source, suffix).toBe("default");
		expect(result).toMatchObject({
			agent: { path: agent },
			product: { path: home },
			project: { path: ".prime/agent" },
			daemonSocket: { path: join(home, "daemon", "sdk-v1.sock"), source: "default" },
			sessionArtifacts: join(agent, "session-artifacts"),
			harness: join(agent, "harness"),
			kernelJournals: join(home, "kernel-journals"),
			changelogVersions: join(home, "changelog-versions.json"),
			kernelVenv: { path: join(home, "kernel-venv") },
			sessionRoot: { path: join(home, "sessions"), layout: "per-project" },
			files: {
				settings: { path: join(agent, "settings.json") },
				auth: { path: join(agent, "auth.json") },
				models: { path: join(agent, "models.json") },
				mcp: { path: join(agent, "mcp.json") },
				mesh: { path: join(agent, "mesh") },
				skills: { path: join(agent, "skills") },
				extensions: { path: join(agent, "extensions") },
			},
		});
	});

	test("selects the daemon socket from the flag, then the environment, then the product home", () => {
		const variable = "PI_AGENT_DAEMON_SOCKET";
		vi.stubEnv(variable, undefined);
		const fallback = join(tempDir!, ".pi-agent", "daemon", "sdk-v1.sock");
		const fromEnv = join(tempDir!, "env.sock");
		const fromFlag = join(tempDir!, "flag.sock");
		const unselected = config.resolveLocations();
		expect(unselected.daemonSocket).toEqual({ path: fallback, source: "default" });
		expect(config.locationEnvironment(unselected)[variable]).toBeUndefined();
		expect(config.getDaemonSocket()).toBe(fallback);

		vi.stubEnv(variable, fromEnv);
		const environment = config.resolveLocations();
		expect(environment.daemonSocket).toEqual({ path: fromEnv, source: "environment" });
		expect(config.locationEnvironment(environment)[variable]).toBe(fromEnv);
		expect(config.getDaemonSocket()).toBe(fromEnv);

		const flagged = config.resolveLocations({ daemonSocketFlag: fromFlag });
		expect(flagged.daemonSocket).toEqual({ path: fromFlag, source: "flag" });
		expect(config.locationEnvironment(flagged)[variable]).toBe(fromFlag);
		expect(config.getDaemonSocket(fromFlag)).toBe(fromFlag);
		config.withResolvedLocations(flagged, () => {
			expect(config.getDaemonSocket()).toBe(fromFlag);
			expect(config.resolveLocations({ daemonSocketFlag: fromEnv }).daemonSocket.path).toBe(fromEnv);
		});

		vi.stubEnv(variable, " ");
		expect(() => config.resolveLocations()).toThrow(variable);
		expect(() => config.getDaemonSocket()).toThrow(variable);
		expect(() => config.getDaemonSocket("")).toThrow("--socket");
		expect(config.getDaemonSocket(fromFlag)).toBe(fromFlag);
	});

	test("keeps flag winners and explicit layout even at the default pathname", () => {
		const wrong = join(tempDir!, "file");
		writeFileSync(wrong, "wrong kind");
		vi.stubEnv("PI_AGENT_CODING_AGENT_DIR", wrong);
		vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", wrong);
		const agent = join(tempDir!, "flag-agent");
		const defaultDir = join(tempDir!, ".pi-agent", "sessions");
		const current = config.resolveLocations({ agentDir: agent, agentSource: "flag", sessionDirFlag: defaultDir });
		expect(current.agent).toEqual({ path: agent, source: "flag" });
		expect(current.sessionRoot).toEqual({ path: defaultDir, source: "flag", layout: "flat" });
		expect(config.locationEnvironment(current).PI_AGENT_CODING_AGENT_SESSION_DIR).toBe(defaultDir);
		vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", undefined);
		expect(
			config.locationEnvironment(config.resolveLocations({ agentDir: agent })).PI_AGENT_CODING_AGENT_SESSION_DIR,
		).toBeUndefined();
		expect(() => config.resolveLocations({ agentDir: agent, sessionDirFlag: wrong })).toThrow("--session-dir");
		config.withResolvedLocations(current, () => {
			expect(config.getAgentDir()).toBe(agent);
			expect(config.getSessionDirOverride()).toBe(defaultDir);
			expect(() => config.resolveLocations({ agentDir: agent, sessionDirFlag: "" })).toThrow(
				"--session-dir must name a directory",
			);
		});
	});

	test.each([
		["shared settings", undefined, undefined, undefined, "default"],
		["env wins", "override", "local", "chosen", "environment"],
		["project wins", undefined, "local", "chosen", "project settings"],
		["blank project", undefined, " ", "chosen", "selected settings"],
		["selected settings", undefined, undefined, "chosen", "selected settings"],
	] as const)("uses the correct session source for %s", (_label, env, project, selected, source) => {
		const cwd = join(tempDir!, "project");
		const shared = join(tempDir!, ".pi-agent", "agent");
		mkdirSync(shared, { recursive: true });
		writeFileSync(join(shared, "settings.json"), '{"sessionDir":"shared"}');
		if (selected !== undefined) {
			const file = join(tempDir!, "chosen.json");
			writeFileSync(file, JSON.stringify({ sessionDir: selected }));
			vi.stubEnv("PI_AGENT_SETTINGS_FILE", file);
		}
		if (env !== undefined) vi.stubEnv("PI_AGENT_CODING_AGENT_SESSION_DIR", join(cwd, env));
		const actual = config.resolveSessionLocation(config.resolveLocations(), cwd, project);
		expect(actual.source).toBe(source);
		if (source === "default") expect(actual.layout).toBe("per-project");
		else
			expect(actual).toMatchObject({
				layout: "flat",
				path: join(cwd, env ?? (source === "project settings" ? "local" : "chosen")),
			});
	});

	test.each(["returns", "throws"] as const)(
		"#471: executable locations are restored when the run %s",
		async (ending) => {
			const baseline = config.resolveLocations().sessionRoot;
			const selected = config.resolveLocations({ sessionDirFlag: join(tempDir!, "cli-sessions") });
			const release = Promise.withResolvers<void>();
			const running = withCliResolvedLocations(selected, async () => {
				await release.promise;
				if (ending === "throws") throw new Error("fixture failure");
			});
			try {
				expect(config.getSessionRoot()).toBe(selected.sessionRoot);
			} finally {
				release.resolve();
				if (ending === "throws") await expect(running).rejects.toThrow("fixture failure");
				else await running;
			}
			expect(config.getSessionRoot()).toEqual(baseline);
		},
	);

	test("#471: a nested SDK session uses its own locations while a CLI fallback is active", async () => {
		const cwd = join(tempDir!, "work");
		mkdirSync(cwd);
		const cli = config.resolveLocations({ sessionDirFlag: join(tempDir!, "cli-sessions") });
		const sdk = config.resolveLocations({ agentDir: join(tempDir!, "sdk-agent") });
		const expected = config.resolveSessionLocation(sdk, cwd);
		await withCliResolvedLocations(cli, async () => {
			const { session } = await publicApi.createAgentSession({ cwd, agentDir: sdk.agent.path });
			try {
				expect(session.sessionManager.getSessionDir()).toBe(expected.path);
				expect(config.getSessionRoot()).toBe(cli.sessionRoot);
			} finally {
				session.dispose();
			}
		});
	});

	test("refuses a winning settings directory that names a file", () => {
		const bad = join(tempDir!, "file");
		const file = join(tempDir!, "settings.json");
		writeFileSync(bad, "not a directory");
		writeFileSync(file, '{"sessionDir":"./file"}');
		vi.stubEnv("PI_AGENT_SETTINGS_FILE", file);
		const locations = config.resolveLocations();
		expect(() => config.resolveSessionLocation(locations, tempDir!)).toThrow("Selected settings sessionDir");
		expect(() => config.resolveSessionLocation(locations, tempDir!, "./file")).toThrow("Project sessionDir");
		expect(config.resolveSessionLocation(locations, tempDir!, "./usable").path).toBe(join(tempDir!, "usable"));
	});
});

describe("project lookup at HOME", () => {
	const kinds = ["skills", "prompts", "themes", "extensions", "package"] as const;
	let root: string;
	let home: string;

	// One sentinel of every native project resource, named after the folder that holds it.
	function seed(folder: string, mark: string): void {
		const write = (path: string, text: string) => {
			mkdirSync(dirname(join(folder, path)), { recursive: true });
			writeFileSync(join(folder, path), text);
		};
		const theme = JSON.parse(
			readFileSync(resolve(__dirname, "../src/modes/interactive/theme/dark.json"), "utf8"),
		) as object;
		write("settings.json", JSON.stringify({ quietStartup: true, theme: mark, packages: ["./pkg"] }));
		write("mcp.json", JSON.stringify({ mcpServers: { [mark]: { command: "node" } } }));
		write("SYSTEM.md", `${mark} system`);
		write("APPEND_SYSTEM.md", `${mark} append`);
		write(`themes/${mark}.json`, JSON.stringify({ ...theme, name: `${mark}-themes` }));
		write(`skills/${mark}-skills/SKILL.md`, `---\nname: ${mark}-skills\ndescription: fixture\n---\n`);
		write(`prompts/${mark}-prompts.md`, "fixture");
		write(`extensions/${mark}-extensions.ts`, "export default function () {}");
		write(`pkg/extensions/${mark}-package.ts`, "export default function () {}");
	}

	async function loaded(cwd: string) {
		const agentDir = config.getAgentDir();
		new ProjectTrustStore(agentDir).set(join(root, "elsewhere"), true);
		const trust = readFileSync(join(agentDir, "trust.json"), "utf8");
		const trusted = await resolveProjectTrusted({
			cwd,
			trustStore: new ProjectTrustStore(agentDir),
			defaultProjectTrust: "always",
			projectTrustContext: { cwd, mode: "print", hasUI: false, ui: {} as never },
		});
		expect(trusted).toBe(true);
		expect(readFileSync(join(agentDir, "trust.json"), "utf8")).toBe(trust);
		const settingsManager = publicApi.SettingsManager.create(cwd, agentDir);
		const loader = new publicApi.DefaultResourceLoader({ cwd, agentDir, settingsManager });
		await loader.reload();
		const names = [
			...loader.getSkills().skills.map((skill) => skill.name),
			...loader.getPrompts().prompts.map((prompt) => prompt.name),
			...loader.getThemes().themes.map((theme) => theme.name ?? ""),
			...loader.getExtensions().extensions.map((extension) => basename(extension.path, ".ts")),
			...loadSkills({ cwd, agentDir, skillPaths: [], includeDefaults: true }).skills.map((skill) => skill.name),
			...loadPromptTemplates({ cwd, agentDir, promptPaths: [], includeDefaults: true }).templates.map(
				(prompt) => prompt.name,
			),
			...(await discoverAndLoadExtensions([], cwd, agentDir)).extensions.map((extension) =>
				basename(extension.path, ".ts"),
			),
		];
		return {
			resources: [...new Set(names.filter((name) => /^(main|private|project)-/.test(name)))].sort(),
			theme: settingsManager.getTheme(),
			projectSettings: settingsManager.getProjectSettings(),
			system: loader.getSystemPrompt(),
			append: loader.getAppendSystemPrompt(),
			mcp: loadMcpConfig({ agentDir, cwd, projectTrusted: true }).servers.map((server) => server.name),
		};
	}

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "pi-home-project-")));
		tempDir = root;
		home = join(root, "home");
		seed(join(home, ".prime", "agent"), "main");
		vi.stubEnv("HOME", home);
		vi.stubEnv("PI_AGENT_HOME", undefined);
		vi.stubEnv("PI_AGENT_CODING_AGENT_DIR", undefined);
		vi.stubEnv("PI_AGENT_PROJECT_DIR", undefined);
		seed(join(home, ".pi-agent", "agent"), "private");
	});
	afterEach(() => vi.unstubAllEnvs());

	const resources = (mark: string) => kinds.map((kind) => `${mark}-${kind}`);

	test.each(["home", "alias"] as const)("loads only the user folder from %s", async (start) => {
		let cwd = home;
		if (start === "alias") {
			cwd = join(root, "home-alias");
			symlinkSync(home, cwd, "dir");
		}
		expect(await loaded(cwd)).toEqual({
			resources: resources("private").sort(),
			theme: "private",
			projectSettings: {},
			system: "private system",
			append: ["private append"],
			mcp: ["private"],
		});
	});

	// project/.prime links to HOME/.prime, so the default project folder is another build's user folder.
	function linkedProject(agent: "present" | "missing"): string {
		const other = join(home, ".prime", "agent");
		if (agent === "missing") rmSync(other, { recursive: true });
		const project = join(root, "project");
		mkdirSync(project);
		symlinkSync(join(home, ".prime"), join(project, ".prime"), "dir");
		return project;
	}

	const snapshot = () => (readdirSync(join(home, ".prime"), { recursive: true }) as string[]).sort();

	test.each(["present", "missing"] as const)("treats a link to HOME as no project folder (%s)", async (agent) => {
		const cwd = linkedProject(agent);
		const before = snapshot();
		expect(await loaded(cwd)).toEqual({
			resources: resources("private").sort(),
			theme: "private",
			projectSettings: {},
			system: "private system",
			append: ["private append"],
			mcp: ["private"],
		});
		expect(snapshot()).toEqual(before);
	});

	test.each(["present", "missing"] as const)("refuses local writes through a link to HOME (%s)", async (agent) => {
		const cwd = linkedProject(agent);
		const agentDir = config.getAgentDir();
		const settingsManager = publicApi.SettingsManager.create(cwd, agentDir);
		const packageManager = new publicApi.DefaultPackageManager({ cwd, agentDir, settingsManager });
		const settingsFile = join(home, ".prime", "agent", "settings.json");
		const bytes = agent === "present" ? readFileSync(settingsFile, "utf8") : undefined;
		const before = snapshot();
		expect(() => settingsManager.setProjectPackages(["./pkg"])).toThrow("another build's user folder");
		mkdirSync(join(cwd, "local-pkg"));
		await expect(packageManager.installAndPersist("./local-pkg", { local: true })).rejects.toThrow(
			"another build's user folder",
		);
		expect(snapshot()).toEqual(before);
		if (bytes !== undefined) expect(readFileSync(settingsFile, "utf8")).toBe(bytes);
	});

	test("loads a project whose .prime links to another folder", async () => {
		const cwd = join(root, "project");
		mkdirSync(cwd);
		seed(join(root, "elsewhere-prime", "agent"), "project");
		symlinkSync(join(root, "elsewhere-prime"), join(cwd, ".prime"), "dir");
		expect(await loaded(cwd)).toMatchObject({ theme: "project", system: "project system" });
	});

	test("treats a differently cased HOME as HOME", (context) => {
		// test-policy: allow conditional-or-disabled-test -- Case-only aliases do not exist on case-sensitive filesystems.
		if (!existsSync(home.toUpperCase())) context.skip();
		expect(config.getProjectConfigDir(home.toUpperCase())).toBeUndefined();
	});

	test.each(["project below home", "explicit folder"] as const)("loads the %s", async (selection) => {
		const cwd = selection === "explicit folder" ? home : join(home, "work");
		const folder = selection === "explicit folder" ? join(root, "chosen") : join(cwd, ".prime", "agent");
		if (selection === "explicit folder") vi.stubEnv("PI_AGENT_PROJECT_DIR", folder);
		seed(folder, "project");
		expect(await loaded(cwd)).toMatchObject({
			resources: [...resources("private"), ...resources("project")].sort(),
			theme: "project",
			system: "project system",
			append: ["project append"],
			mcp: ["private", "project"],
		});
	});
});

/**
 * Tests for git-based extension updates, specifically handling force-push scenarios.
 *
 * These tests verify that DefaultPackageManager.update() handles:
 * - Normal git updates (no force-push)
 * - Force-pushed remotes after a complete history rewrite
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { allowNetwork } from "./test-network-env.ts";

// Helper to run git commands in a directory
function git(args: string[], cwd: string): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf-8",
	});
	if (result.status !== 0) {
		throw new Error(`Command failed: git ${args.join(" ")}\n${result.stderr}`);
	}
	return result.stdout.trim();
}

function initGitRepo(repoDir: string): void {
	git(["init", "--initial-branch=main"], repoDir);
	git(["config", "--local", "user.email", "test@test.com"], repoDir);
	git(["config", "--local", "user.name", "Test"], repoDir);
}

// Helper to create a commit with a file
function createCommit(repoDir: string, filename: string, content: string, message: string): string {
	writeFileSync(join(repoDir, filename), content);
	git(["add", filename], repoDir);
	git(["commit", "-m", message], repoDir);
	return git(["rev-parse", "HEAD"], repoDir);
}

// Helper to get current commit hash
function getCurrentCommit(repoDir: string): string {
	return git(["rev-parse", "HEAD"], repoDir);
}

// Helper to get file content
function getFileContent(repoDir: string, filename: string): string {
	return readFileSync(join(repoDir, filename), "utf-8");
}

type GitSourceForTest = {
	type: "git";
	repo: string;
	host: string;
	path: string;
	pinned: boolean;
	ref?: string;
};

interface PackageManagerPathInternals {
	parseSource(source: string): GitSourceForTest;
	getGitInstallPath(source: GitSourceForTest, scope: "temporary"): string;
	runCommand(command: string, args: string[], options?: { cwd?: string }): Promise<void>;
	runCommandCapture(command: string, args: string[], options?: { cwd?: string }): Promise<string>;
}

describe("DefaultPackageManager git update", () => {
	let tempDir: string;
	let remoteDir: string; // Simulates the "remote" repository
	let agentDir: string; // The agent directory where extensions are installed
	let installedDir: string; // The installed extension directory
	let settingsManager: SettingsManager;
	let packageManager: DefaultPackageManager;

	// Git source that maps to our installed directory structure.
	// Must use "git:" prefix so parseSource() treats it as a git source
	// (bare "github.com/..." is not recognized as a git URL).
	const gitSource = "git:github.com/test/extension";

	beforeEach(() => {
		allowNetwork();
		tempDir = join(tmpdir(), `git-update-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		remoteDir = join(tempDir, "remote");
		agentDir = join(tempDir, "agent");

		// This matches the path structure: agentDir/git/<host>/<path>
		installedDir = join(agentDir, "git", "github.com", "test", "extension");

		mkdirSync(agentDir, { recursive: true });

		settingsManager = SettingsManager.inMemory();
		packageManager = new DefaultPackageManager({
			cwd: tempDir,
			agentDir,
			settingsManager,
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	/** Sets up a "remote" repository and clones it to the installed directory. */
	function setupRemoteAndInstall(): void {
		// Create "remote" repository
		mkdirSync(remoteDir, { recursive: true });
		initGitRepo(remoteDir);
		createCommit(remoteDir, "extension.ts", "// v1", "Initial commit");

		// Clone to installed directory (simulating what install() does)
		mkdirSync(join(agentDir, "git", "github.com", "test"), { recursive: true });
		git(["clone", remoteDir, installedDir], tempDir);
		git(["config", "--local", "user.email", "test@test.com"], installedDir);
		git(["config", "--local", "user.name", "Test"], installedDir);

		// Add to global packages so update() processes this source
		settingsManager.setPackages([gitSource]);
	}

	describe("normal updates (no force-push)", () => {
		it("should skip reset, clean, and install when already up to date", async () => {
			mkdirSync(remoteDir, { recursive: true });
			initGitRepo(remoteDir);
			writeFileSync(join(remoteDir, "package.json"), JSON.stringify({ name: "test-extension", version: "1.0.0" }));
			createCommit(remoteDir, "extension.ts", "// v1", "Initial commit");

			mkdirSync(join(agentDir, "git", "github.com", "test"), { recursive: true });
			git(["clone", remoteDir, installedDir], tempDir);
			settingsManager.setPackages([gitSource]);

			const executedCommands: string[] = [];
			const managerWithInternals = packageManager as unknown as {
				runCommand: (command: string, args: string[], options?: { cwd?: string }) => Promise<void>;
			};
			managerWithInternals.runCommand = async (command, args, options) => {
				executedCommands.push(`${command} ${args.join(" ")}`);
				if (command === "npm") {
					return;
				}
				const result = spawnSync(command, args, {
					cwd: options?.cwd,
					encoding: "utf-8",
				});
				if (result.status !== 0) {
					throw new Error(`Command failed: ${command} ${args.join(" ")}\n${result.stderr}`);
				}
			};

			const updated: string[] = [];
			packageManager.setProgressCallback((event) => {
				if (event.type === "result" && event.action === "update" && event.message) updated.push(event.message);
			});
			await packageManager.update();

			expect(updated).toEqual([]);
			expect(executedCommands).toContain(
				"git fetch --prune --no-tags origin +refs/heads/main:refs/remotes/origin/main",
			);
			expect(executedCommands).not.toContain("git fetch --prune origin");
			expect(executedCommands).not.toContain("git reset --hard @{upstream}");
			expect(executedCommands).not.toContain("git reset --hard origin/HEAD");
			expect(executedCommands).not.toContain("git clean -fdx");
			expect(executedCommands).not.toContain("npm install");
		});

		it("should update to latest commit when remote has new commits", async () => {
			setupRemoteAndInstall();
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v1");
			const oldCommit = getCurrentCommit(installedDir);

			// Add a new commit to remote
			const newCommit = createCommit(remoteDir, "extension.ts", "// v2", "Second commit");

			// Update via package manager (no args = uses settings)
			const updated: string[] = [];
			packageManager.setProgressCallback((event) => {
				if (event.type === "result" && event.action === "update" && event.message) updated.push(event.message);
			});
			await packageManager.update();

			// Verify update succeeded
			expect(updated).toEqual([`${gitSource} ${oldCommit.slice(0, 7)} -> ${newCommit.slice(0, 7)}`]);
			expect(getCurrentCommit(installedDir)).toBe(newCommit);
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v2");
		});
	});

	describe("git clean failures", () => {
		// https://github.com/earendil-works/pi/issues/11597
		it("should install dependencies and retry the clean later when git clean fails", async () => {
			setupRemoteAndInstall();
			const newCommit = createCommit(
				remoteDir,
				"package.json",
				JSON.stringify({ name: "test-extension", version: "1.0.0" }),
				"Add package.json",
			);

			const executedCommands: string[] = [];
			let failClean = true;
			const managerWithInternals = packageManager as unknown as {
				runCommand: (command: string, args: string[], options?: { cwd?: string }) => Promise<void>;
			};
			managerWithInternals.runCommand = async (command, args, options) => {
				const commandLine = `${command} ${args.join(" ")}`;
				executedCommands.push(commandLine);
				if (command === "npm") return;
				if (commandLine === "git clean -fdx" && failClean) {
					throw new Error("git clean -fdx failed with code 1");
				}
				const result = spawnSync(command, args, { cwd: options?.cwd, encoding: "utf-8" });
				if (result.status !== 0) {
					throw new Error(`Command failed: ${commandLine}\n${result.stderr}`);
				}
			};
			const progressMessages: string[] = [];
			packageManager.setProgressCallback((event) => {
				if (event.type === "progress" && event.message) progressMessages.push(event.message);
			});
			const markerPath = join(agentDir, "git", "github.com", "test", ".extension.pi-update-incomplete");

			await packageManager.update();

			expect(getCurrentCommit(installedDir)).toBe(newCommit);
			expect(executedCommands).toContain("git clean -fdx");
			expect(executedCommands.some((command) => command.startsWith("npm install"))).toBe(true);
			expect(progressMessages.some((message) => message.includes("Could not remove all untracked files"))).toBe(
				true,
			);
			expect(existsSync(markerPath)).toBe(true);

			failClean = false;
			executedCommands.length = 0;
			await packageManager.update();

			expect(executedCommands).toContain("git clean -fdx");
			expect(existsSync(markerPath)).toBe(false);
		});
	});

	describe("force-push scenarios", () => {
		it("should handle complete history rewrite", async () => {
			setupRemoteAndInstall();

			// Remote gets several commits
			createCommit(remoteDir, "extension.ts", "// v2", "v2");
			createCommit(remoteDir, "extension.ts", "// v3", "v3");

			await packageManager.update();
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v3");

			// Maintainer force-pushes completely different history
			git(["reset", "--hard", "HEAD~2"], remoteDir);
			createCommit(remoteDir, "extension.ts", "// rewrite-a", "Rewrite A");
			const finalCommit = createCommit(remoteDir, "extension.ts", "// rewrite-b", "Rewrite B");

			// Should handle this gracefully
			await packageManager.update();

			expect(getCurrentCommit(installedDir)).toBe(finalCommit);
			expect(getFileContent(installedDir, "extension.ts")).toBe("// rewrite-b");
		});
	});

	describe("pinned sources", () => {
		it("should checkout the configured pinned git ref during full and targeted updates", async () => {
			mkdirSync(remoteDir, { recursive: true });
			initGitRepo(remoteDir);
			const v1Commit = createCommit(remoteDir, "extension.ts", "// v1", "Initial commit");
			git(["tag", "v1"], remoteDir);
			const v2Commit = createCommit(remoteDir, "extension.ts", "// v2", "Second commit");
			git(["tag", "v2"], remoteDir);

			mkdirSync(join(agentDir, "git", "github.com", "test"), { recursive: true });
			git(["clone", remoteDir, installedDir], tempDir);
			git(["checkout", "v1"], installedDir);
			expect(getCurrentCommit(installedDir)).toBe(v1Commit);

			const pinnedSource = `${gitSource}@v2`;
			settingsManager.setPackages([pinnedSource]);

			await packageManager.update();

			expect(getCurrentCommit(installedDir)).toBe(v2Commit);
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v2");

			git(["checkout", "v1"], installedDir);

			await packageManager.update(pinnedSource);

			expect(getCurrentCommit(installedDir)).toBe(v2Commit);
			expect(getFileContent(installedDir, "extension.ts")).toBe("// v2");
		});
	});

	describe("temporary git sources", () => {
		it("fails to resolve a temporary source through a dangling root (#252)", async () => {
			const tempRoot = join(agentDir, "tmp", "extensions");
			const missing = join(tempDir, "missing-root");
			mkdirSync(dirname(tempRoot));
			symlinkSync(missing, tempRoot, process.platform === "win32" ? "junction" : "dir");
			const manager = packageManager as unknown as PackageManagerPathInternals;
			const command = vi.spyOn(manager, "runCommand").mockRejectedValue(new Error("Unexpected Git command"));
			const capture = vi.spyOn(manager, "runCommandCapture").mockRejectedValue(new Error("Unexpected Git probe"));

			await expect(packageManager.resolveExtensionSources([gitSource], { temporary: true })).rejects.toMatchObject({
				syscall: "mkdir",
				path: tempRoot,
			});

			expect(existsSync(missing)).toBe(false);
			expect(readdirSync(dirname(tempRoot))).toEqual(["extensions"]);
			expect(command).not.toHaveBeenCalled();
			expect(capture).not.toHaveBeenCalled();
		});

		it.each(["unpinned", "commit-pinned"] as const)(
			"refuses %s refresh through an escaping parent without invoking Git (#252)",
			async (pin) => {
				const source = pin === "unpinned" ? gitSource : `${gitSource}@${"a".repeat(40)}`;
				const manager = packageManager as unknown as PackageManagerPathInternals;
				const checkout = manager.getGitInstallPath(manager.parseSource(source), "temporary");
				const external = join(tempDir, "external");
				const sentinel = join(external, "extension", "extensions", "fixture.ts");
				mkdirSync(dirname(sentinel), { recursive: true });
				writeFileSync(sentinel, Buffer.from([0, 255, 10]));
				const before = readFileSync(sentinel);
				const externalEntries = readdirSync(external, { recursive: true });
				const parent = dirname(checkout);
				mkdirSync(dirname(parent), { recursive: true });
				symlinkSync(external, parent, process.platform === "win32" ? "junction" : "dir");
				const command = vi.spyOn(manager, "runCommand").mockRejectedValue(new Error("Unexpected Git command"));
				const capture = vi.spyOn(manager, "runCommandCapture").mockRejectedValue(new Error("Unexpected Git probe"));

				await expect(packageManager.resolveExtensionSources([source], { temporary: true })).rejects.toThrow(
					"outside package install root",
				);

				expect(command).not.toHaveBeenCalled();
				expect(capture).not.toHaveBeenCalled();
				expect(readdirSync(external, { recursive: true })).toEqual(externalEntries);
				expect(readFileSync(sentinel)).toEqual(before);
			},
		);

		it.each([
			"already pinned",
			"top-level check fails",
			"pinned head check fails",
			"fetch fails",
			"remote discovery fails",
			"reset fails",
			"install fails",
		] as const)("handles temporary refresh when %s (#252)", async (scenario) => {
			mkdirSync(remoteDir);
			initGitRepo(remoteDir);
			mkdirSync(join(remoteDir, "extensions"));
			if (scenario === "install fails") createCommit(remoteDir, "package.json", "{}", "Add manifest");
			const commit = createCommit(remoteDir, "extensions/fixture.ts", "// cached", "Initial commit");
			const pinned = scenario === "already pinned" || scenario === "pinned head check fails";
			const source = pinned ? `${gitSource}@${commit}` : gitSource;
			const manager = packageManager as unknown as PackageManagerPathInternals;
			const checkout = manager.getGitInstallPath(manager.parseSource(source), "temporary");
			mkdirSync(dirname(checkout), { recursive: true });
			git(["clone", remoteDir, checkout], tempDir);
			if (scenario === "remote discovery fails") {
				git(["checkout", "--detach"], checkout);
				git(["remote", "set-head", "origin", "-d"], checkout);
			}
			createCommit(remoteDir, "extensions/fixture.ts", "// newer", "Update");
			const failure = new Error("Fixture command failed");
			const failing = {
				"already pinned": undefined,
				"top-level check fails": undefined,
				"pinned head check fails": undefined,
				"fetch fails": "fetch",
				"remote discovery fails": "remote",
				"reset fails": "reset",
				"install fails": "install",
			}[scenario];
			const command = vi.spyOn(manager, "runCommand").mockImplementation(async (_command, args, options) => {
				if (args[0] === failing) throw failure;
				git(args, options?.cwd ?? tempDir);
			});
			const runCapture = manager.runCommandCapture.bind(manager);
			const capture = vi.spyOn(manager, "runCommandCapture").mockImplementation(async (cmd, args, options) => {
				if (scenario === "top-level check fails" && args.join(" ") === "rev-parse --show-toplevel") throw failure;
				if (scenario === "pinned head check fails" && args.join(" ") === "rev-parse HEAD") throw failure;
				return runCapture(cmd, args, options);
			});

			const result = await packageManager.resolveExtensionSources([source], { temporary: true });

			expect(result.extensions.map((extension) => extension.path)).toEqual([
				join(checkout, "extensions", "fixture.ts"),
			]);
			// The failing command was reached, and nothing ran after it.
			expect(command.mock.calls.at(-1)?.[1][0]).toBe(failing);
			if (pinned) expect(capture.mock.calls.map((call) => call[1].join(" "))).toContain("rev-parse HEAD");
			// A failed install comes after the reset, so only that checkout already holds the update.
			expect(getFileContent(checkout, "extensions/fixture.ts")).toBe(
				scenario === "install fails" ? "// newer" : "// cached",
			);
		});

		it("should refresh cached temporary git sources when resolving", async () => {
			const managerWithPaths = packageManager as unknown as PackageManagerPathInternals;
			const cachedDir = managerWithPaths.getGitInstallPath(managerWithPaths.parseSource(gitSource), "temporary");
			const extensionFile = join(cachedDir, "pi-extensions", "session-breakdown.ts");

			rmSync(cachedDir, { recursive: true, force: true });
			mkdirSync(join(cachedDir, "pi-extensions"), { recursive: true });
			writeFileSync(
				join(cachedDir, "package.json"),
				JSON.stringify({ pi: { extensions: ["./pi-extensions"] } }, null, 2),
			);
			writeFileSync(extensionFile, "// stale");

			const executedCommands: string[] = [];
			const managerWithInternals = packageManager as unknown as {
				runCommand: (command: string, args: string[], options?: { cwd?: string }) => Promise<void>;
				runCommandCapture: (command: string, args: string[], options?: { cwd?: string }) => Promise<string>;
			};
			managerWithInternals.runCommand = async (command, args) => {
				executedCommands.push(`${command} ${args.join(" ")}`);
				if (command === "git" && args[0] === "reset") {
					writeFileSync(extensionFile, "// fresh");
				}
			};
			managerWithInternals.runCommandCapture = async (_command, args) => {
				if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
					return cachedDir;
				}
				if (args[0] === "rev-parse" && args[1] === "HEAD") {
					return "local-head";
				}
				if (args[0] === "rev-parse" && args[1] === "@{upstream}") {
					return "remote-head";
				}
				if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
					return "origin/main";
				}
				return "";
			};

			await packageManager.resolveExtensionSources([gitSource], { temporary: true });

			expect(executedCommands).toContain(
				"git fetch --prune --no-tags origin +refs/heads/main:refs/remotes/origin/main",
			);
			expect(getFileContent(cachedDir, "pi-extensions/session-breakdown.ts")).toBe("// fresh");
		});
	});
});

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCronJobStore } from "../src/core/cron-jobs.js";
import { acquireSessionDeleteLeases, deleteSessionFile } from "../src/core/session-file-actions.js";
import { acquireSessionLease, SESSION_LEASES_ENABLED_ENV } from "../src/core/session-lease.js";
import { getDeletableSessionArtifactPath, getSessionArtifactPathForFile } from "../src/core/session-manager.js";

const hooks = vi.hoisted(() => ({ beforeRemove: undefined as undefined | (() => Promise<void>) }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof FsPromises>();
	return {
		...actual,
		rm: async (...args: Parameters<typeof actual.rm>) => {
			await hooks.beforeRemove?.();
			return actual.rm(...args);
		},
	};
});

let root = "";

describe("deleteSessionFile removes the session artifact directory", () => {
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "prime-agent-session-delete-"));
	});

	afterEach(() => {
		hooks.beforeRemove = undefined;
		vi.unstubAllEnvs();
		if (root) rmSync(root, { recursive: true, force: true });
		root = "";
	});

	it("permanently deletes <root>/session-artifacts/<id> alongside the session file", async () => {
		const sessionId = "session-xyz";
		const sessionsDir = join(root, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
		const sessionPath = join(sessionsDir, `${sessionId}.jsonl`);
		writeFileSync(sessionPath, '{"type":"session"}\n');

		const artifactDir = join(root, "session-artifacts", sessionId);
		mkdirSync(artifactDir, { recursive: true });
		writeFileSync(join(artifactDir, "kernel-state.dill"), "payload");
		writeFileSync(join(artifactDir, "kernel-state.json"), "{}");
		writeFileSync(join(artifactDir, "scheduled-jobs.json"), '{"jobs":[],"dispatches":[]}\n');

		const result = await deleteSessionFile(sessionPath);

		expect(result.ok).toBe(true);
		expect(existsSync(artifactDir)).toBe(false);
		expect(existsSync(sessionPath)).toBe(false);
	});

	it("runs the file-removed callback before deleting artifacts", async () => {
		const sessionId = "session-with-callback";
		const sessionsDir = join(root, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
		const sessionPath = join(sessionsDir, `${sessionId}.jsonl`);
		writeFileSync(sessionPath, '{"type":"session"}\n');

		const artifactDir = join(root, "session-artifacts", sessionId);
		mkdirSync(artifactDir, { recursive: true });
		writeFileSync(join(artifactDir, "kernel-state.dill"), "payload");
		let wasSessionRemovedBeforeCallback = false;
		let wereArtifactsPresentDuringCallback = false;

		const result = await deleteSessionFile(sessionPath, {
			afterFileRemoved: () => {
				wasSessionRemovedBeforeCallback = !existsSync(sessionPath);
				wereArtifactsPresentDuringCallback = existsSync(artifactDir);
			},
		});

		expect(result.ok).toBe(true);
		expect(wasSessionRemovedBeforeCallback).toBe(true);
		expect(wereArtifactsPresentDuringCallback).toBe(true);
		expect(existsSync(artifactDir)).toBe(false);
	});

	it.each([".jsonl", "..jsonl", "...jsonl"])(
		"deletes only the session file when it is named %s (#695)",
		async (name) => {
			vi.stubEnv("PATH", "");
			const agentDir = join(root, "agent");
			const sessionPath = join(agentDir, "sessions", name);
			const other = join(agentDir, "session-artifacts", "other", "child.jsonl");
			for (const file of [sessionPath, other]) {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, '{"type":"session"}\n');
			}

			const leases = acquireSessionDeleteLeases(sessionPath, agentDir);
			try {
				// The delete must not reserve the files of other sessions either.
				acquireSessionLease(other, agentDir, { [SESSION_LEASES_ENABLED_ENV]: "1" })?.release();
				expect(await deleteSessionFile(sessionPath)).toMatchObject({ ok: true });
			} finally {
				leases.release();
			}

			expect(existsSync(sessionPath)).toBe(false);
			expect(existsSync(other)).toBe(true);
		},
	);

	it.each(["other..jsonl", " .jsonl"])("keeps the artifact folder of %j on Windows only (#695)", (name) => {
		const sessionPath = join(root, "sessions", name);
		const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
		try {
			expect(getDeletableSessionArtifactPath(sessionPath)).toBeUndefined();
			platform.mockReturnValue("linux");
			expect(getDeletableSessionArtifactPath(sessionPath)).toBe(getSessionArtifactPathForFile(sessionPath));
		} finally {
			platform.mockRestore();
		}
	});

	it("succeeds when the session has no artifact directory", async () => {
		const sessionsDir = join(root, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
		const sessionPath = join(sessionsDir, "no-artifacts.jsonl");
		writeFileSync(sessionPath, "{}\n");

		const result = await deleteSessionFile(sessionPath);
		expect(result.ok).toBe(true);
	});

	it.each([
		["short", "session-533"],
		["long", "s".repeat(240)],
	])("peterkc/prime-agent#533: no scheduled-jobs lock enters a removed folder with a %s name", async (_length, id) => {
		const sessionPath = join(root, "sessions", `${id}.jsonl`);
		const artifactDir = join(root, "session-artifacts", id);
		for (const dir of [join(root, "sessions"), artifactDir]) mkdirSync(dir, { recursive: true });
		writeFileSync(sessionPath, "{}\n");
		const store = AgentCronJobStore.forSessionArtifacts();
		store.registerSessionArtifact(id, artifactDir);
		let present: boolean | undefined;
		hooks.beforeRemove = async () => {
			await store.clearHeartbeat("unknown");
			present = existsSync(artifactDir);
		};

		expect(await deleteSessionFile(sessionPath)).toMatchObject({ ok: true });
		expect(present).toBe(false);
		expect(readdirSync(join(root, "session-artifacts"))).toEqual([]);
	});
});

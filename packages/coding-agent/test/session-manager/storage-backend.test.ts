import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
	type FileEntry,
	type SessionHeader,
	type SessionListProgress,
	SessionManager,
} from "../../src/core/session-manager.ts";
import { FileStorageBackend, ROTATION_THRESHOLD, virtualStorage } from "../fixtures/host-storage-backend.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

function fixture(setup?: (manager: SessionManager) => void) {
	const root = mkdtempSync(join(tmpdir(), "storage-hook-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const backend = new FileStorageBackend();
	const directory = join(root, "sessions");
	const manager = SessionManager.create(root, directory, { storage: backend });
	manager.appendMessage(userMsg("old"));
	const assistant = manager.appendMessage(assistantMsg("x".repeat(ROTATION_THRESHOLD)));
	setup?.(manager);
	const kept = manager.appendMessage(userMsg("kept"));
	manager.appendMessage(assistantMsg("last reply"));
	const compaction = manager.appendCompaction("summary", kept, 1000);
	const path = manager.getSessionFile()!;
	backend.bind(path);
	return { root, directory, backend, manager, path, assistant, compaction };
}

function writeEntries(path: string, entries: readonly FileEntry[]): void {
	writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function usage(manager: SessionManager): number {
	const header = manager.getHeader() as SessionHeader & { rotation?: { usage: number } };
	return (
		(header.rotation?.usage ?? 0) +
		manager
			.getEntries()
			.reduce(
				(sum, entry) =>
					sum +
					(entry.type === "message" && entry.message.role === "assistant" ? entry.message.usage.totalTokens : 0),
				0,
			)
	);
}

describe("SessionManager host storage backend pi-n5ryg.4.12", () => {
	it.each(["default", "off-root", "explicit default pathname"] as const)(
		"pi-n5ryg.69.3: keeps the session directory layout when hosted storage uses %s",
		(mode) => {
			const cwd = mkdtempSync(join(tmpdir(), "storage-layout-"));
			onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
			vi.stubEnv("PI_AGENT_HOME", join(cwd, "product"));
			onTestFinished(() => {
				vi.unstubAllEnvs();
			});
			const { backend } = virtualStorage();
			const defaultDir = SessionManager.create(cwd, undefined, { storage: backend }).getSessionDir();
			const customDir =
				mode === "off-root" ? join(cwd, "custom") : mode === "explicit default pathname" ? defaultDir : undefined;
			const source = SessionManager.create(cwd, customDir, { storage: backend });
			source.appendMessage(userMsg("hosted transcript"));
			const path = source.getSessionFile()!;
			// Like the daemon, an off-root reopen supplies the transcript but not its directory.
			const reopened = SessionManager.open(
				path,
				mode === "explicit default pathname" ? customDir : undefined,
				undefined,
				backend,
			);
			const fork = SessionManager.forkFrom(path, cwd, customDir, { storage: backend });
			expect([reopened.getCustomSessionDir(), fork.getCustomSessionDir()]).toEqual([customDir, customDir]);
			expect(dirname(fork.getSessionFile()!)).toBe(customDir ?? defaultDir);
		},
	);

	it.each(["active", "paused", "cleared"])("retains ordered state before the kept boundary (%s)", (goalStatus) => {
		const f = fixture((manager) => {
			manager.appendThinkingLevelChange("off");
			manager.appendModelChange("faux", "changed-model");
			for (const customType of [
				"service_tier",
				"rlm_max_depth_state",
				"thread_goal_state",
				"ipython_sent_agent_message",
				"codemode-store",
				"questionnaire_retry_state",
				"provider_quota_park",
				"provider_quota_resume",
				"prime-agent.refinement",
				"unknown_future_state",
				"session_state",
				"agent_status",
				"git_state",
			]) {
				for (const action of ["set", "update", "delete"])
					manager.appendCustomEntry(customType, { action, goalStatus, consumed: 21 });
			}
			manager.appendCustomEntry("codemode-store", { set: { deleted: 1, preserved: 1 }, delete: [] });
			manager.appendCustomEntry("codemode-store", { set: { deleted: 2, preserved: 2 }, delete: [] });
			manager.appendCustomEntry("codemode-store", { set: {}, delete: ["deleted"] });
			for (const status of ["active", "cleared", "active"])
				manager.appendCustomEntry("questionnaire_retry_state", {
					version: 1,
					formKey: "fixture-form",
					status,
					answers: [{ id: "q", value: "saved" }],
				});
			manager.appendCustomEntry("provider_quota_park", { resumeAt: "2099-01-01T00:00:00Z", parkCount: 1 });
			manager.appendCustomEntry("provider_quota_resume", { outcome: "resumed" });
			manager.appendCustomEntry("rlm_max_depth_state", { maxDepth: 4 });
			manager.appendCustomEntry("thread_goal_state", {
				active: goalStatus === "active",
				status: goalStatus === "cleared" ? "idle" : goalStatus,
				tokensUsed: goalStatus === "cleared" ? 0 : 21,
			});
			manager.appendCustomMessageEntry("unknown_message", "retained state", false, { value: 2 });
			manager.appendSessionInfo("same name");
			const target = manager.getLeafId()!;
			manager.appendLabelChange(target, "mark");
			manager.appendLabelChange(target, undefined);
			const leaf = manager.getLeafId()!;
			manager.appendCustomEntry("rlm_max_depth_state", { maxDepth: 99 });
			manager.branch(leaf);
		});
		const ordered = f.manager.getEntries().filter((entry) => entry.type !== "message");
		const context = f.manager.buildSessionContext();
		const beforeUsage = usage(f.manager);
		expect(f.manager.rotateAfterCompaction(f.compaction)).toEqual({ status: "rotated", segment: 1 });
		const cold = SessionManager.open(f.path, undefined, undefined, f.backend);
		expect(cold.getEntries()).toEqual(f.manager.getEntries());
		expect(cold.getLeafId()).toBe(f.manager.getLeafId());
		expect(cold.buildSessionContext()).toEqual(context);
		for (const entry of ordered) expect({ ...cold.getEntry(entry.id), parentId: entry.parentId }).toEqual(entry);
		expect(usage(cold)).toBe(beforeUsage);
		expect(cold.getSessionName()).toBe("same name");
		const next = cold.appendCustomEntry("after", { action: "delta" });
		expect(next).toMatch(/^s1-/);
		expect(SessionManager.open(f.path, undefined, undefined, f.backend).getEntries()).toEqual(cold.getEntries());
		cold.appendMessage(userMsg("next turn"));
		cold.appendMessage(assistantMsg("x".repeat(ROTATION_THRESHOLD)));
		const kept = cold.appendMessage(userMsg("next kept"));
		cold.appendMessage(assistantMsg("next reply"));
		const compaction = cold.appendCompaction("second summary", kept, 2000);
		const beforeSecondUsage = usage(cold);
		expect(cold.rotateAfterCompaction(compaction)).toEqual({ status: "rotated", segment: 2 });
		expect(usage(cold)).toBe(beforeSecondUsage);
		expect(SessionManager.open(f.path, undefined, undefined, f.backend).getEntries()).toEqual(cold.getEntries());
	});

	it.each(["unbound", "equal", "below", "unknown", "nonshrinking", "negative-tokens", "negative-cost"])(
		"refuses unsafe or ineligible rotation (%s)",
		(condition) => {
			const f = fixture(
				condition === "nonshrinking"
					? (manager) => {
							for (let index = 0; index < 32; index++) manager.appendCustomEntry("ordered state", { index });
						}
					: undefined,
			);
			if (condition === "unbound") f.backend.release(f.path);
			const entries = f.backend.read(f.path)!;
			if (condition === "equal" || condition === "below" || condition === "nonshrinking") {
				const big = entries.find((entry) => entry.type === "message" && entry.id === f.assistant);
				if (big?.type !== "message" || big.message.role !== "assistant") throw new Error("missing assistant");
				big.message.content = [];
				if (condition === "nonshrinking") {
					f.manager.appendCustomEntry("huge_state", { value: "x".repeat(ROTATION_THRESHOLD) });
					const current = f.backend.read(f.path)!;
					const assistant = current.find((entry) => entry.type === "message" && entry.id === f.assistant);
					if (assistant?.type !== "message" || assistant.message.role !== "assistant")
						throw new Error("missing assistant");
					assistant.message.content = [];
					writeEntries(f.path, current);
				} else {
					const target = ROTATION_THRESHOLD - (condition === "below" ? 1 : 0);
					const padded = [{ ...entries[0], padding: "" }, ...entries.slice(1)];
					const small = `${padded.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
					const raw = small.replace(
						'"padding":""',
						`"padding":"${"x".repeat(target - Buffer.byteLength(small))}"`,
					);
					writeFileSync(f.path, raw);
					expect(Buffer.byteLength(readFileSync(f.path))).toBe(target);
				}
			}
			if (condition === "unknown")
				appendFileSync(
					f.path,
					`${JSON.stringify({ type: "future_top_level", id: "unknown", parentId: f.compaction, timestamp: "2026-11-02" })}\n`,
				);
			if (condition.startsWith("negative")) {
				const assistant = entries.find((entry) => entry.type === "message" && entry.id === f.assistant);
				if (assistant?.type !== "message" || assistant.message.role !== "assistant")
					throw new Error("missing assistant");
				if (condition === "negative-tokens") assistant.message.usage.input = -1;
				else assistant.message.usage.cost.total = -1;
				writeEntries(f.path, entries);
			}
			const manager = SessionManager.open(f.path, undefined, undefined, f.backend);
			const before = readFileSync(f.path);
			const result = manager.rotateAfterCompaction(f.compaction);
			const reasons: Record<string, string> = {
				unbound: "writer lease is not bound",
				equal: "below rotation threshold",
				below: "below rotation threshold",
				unknown: "unknown top-level entry",
				nonshrinking: "rotation would not shrink",
				"negative-tokens": "Error: negative or invalid usage",
				"negative-cost": "Error: negative or invalid usage",
			};
			expect(result).toEqual({ status: "skipped", reason: reasons[condition] });
			expect(readFileSync(f.path)).toEqual(before);
			expect(existsSync(join(f.directory, "archive"))).toBe(false);
		},
	);

	it.each(["archive-before", "archive-after", "active-before", "active-after", "identical"])(
		"recovers a real process interruption (%s)",
		(fault) => {
			const f = fixture();
			const original = readFileSync(f.path);
			const managerUrl = pathToFileURL(resolve("src/core/session-manager.ts")).href;
			const backendUrl = pathToFileURL(resolve("test/fixtures/host-storage-backend.ts")).href;
			const driver = `import {SessionManager} from ${JSON.stringify(managerUrl)}; import {FileStorageBackend} from ${JSON.stringify(backendUrl)};
const [path,point,id]=process.argv.slice(1); const backend=new FileStorageBackend(); backend.bind(path); backend.publicationFault=point==='identical'?'archive-after':point;
SessionManager.open(path,undefined,undefined,backend).rotateAfterCompaction(id); process.exit(87);`;
			const result = spawnSync(
				process.execPath,
				["--experimental-strip-types", "--input-type=module", "-e", driver, f.path, fault, f.compaction],
				{ encoding: "utf8", timeout: 15000 },
			);
			expect(result.error).toBeUndefined();
			expect(result.stderr).toBe("");
			expect(result.status).toBe(86);
			const cold = SessionManager.open(f.path, undefined, undefined, f.backend);
			f.backend.cleanup(f.path);
			const archive = join(f.directory, "archive", cold.getSessionId(), "0.jsonl");
			if (fault !== "active-after") {
				const id = fault === "identical" ? f.compaction : cold.appendCustomEntry("after fault", { saved: true });
				const authoritative = readFileSync(f.path);
				mkdirSync(dirname(archive), { recursive: true });
				const differing = Buffer.alloc(authoritative.length, 120);
				writeFileSync(archive, differing);
				expect(cold.rotateAfterCompaction(f.compaction)).toMatchObject({
					status: "failed",
					step: "archive publication",
					reason: expect.stringContaining("Existing archive segment differs"),
				});
				expect(readFileSync(archive)).toEqual(differing);
				expect(readFileSync(f.path)).toEqual(authoritative);
				writeFileSync(archive, original);
				expect(cold.rotateAfterCompaction(f.compaction).status).toBe("rotated");
				expect(readFileSync(archive)).toEqual(authoritative);
				expect(SessionManager.open(f.path, undefined, undefined, f.backend).getEntry(id)).toBeDefined();
			} else {
				expect(readFileSync(archive)).toEqual(original);
				const id = cold.appendCustomEntry("after commit", {});
				const bytes = readFileSync(f.path);
				expect(cold.rotateAfterCompaction(f.compaction).status).toBe("skipped");
				expect(readFileSync(f.path)).toEqual(bytes);
				expect(SessionManager.open(f.path, undefined, undefined, f.backend).getEntry(id)).toBeDefined();
			}
			for (const dir of [f.directory, dirname(archive)])
				expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		},
	);

	it("repairs the session file immediately after a torn append", () => {
		const f = fixture();
		const before = readFileSync(f.path);
		const entries = f.manager.getEntries();
		f.backend.appendFault = "torn";
		expect(() => f.manager.appendCustomMessageEntry("test.outcome", "details", false)).toThrow("append failed");
		expect(readFileSync(f.path)).toEqual(before);
		expect(f.manager.getEntries()).toEqual(entries);
	});

	it("preserves old history when rollback repair fails", () => {
		const f = fixture();
		const before = readFileSync(f.path);
		f.backend.appendFault = "torn-and-repair";
		expect(() => f.manager.appendCustomMessageEntry("test.outcome", "details", false)).toThrow(
			"append failed; repair failed",
		);
		expect(readFileSync(f.path).subarray(0, before.length)).toEqual(before);
		expect(readdirSync(f.directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it("repairs a torn tail on the next successful retry", () => {
		const f = fixture();
		const before = readFileSync(f.path);
		f.backend.appendFault = "torn-and-repair";
		expect(() => f.manager.appendCustomMessageEntry("test.outcome", "details", false)).toThrow();
		f.manager.flushStorage();
		expect(readFileSync(f.path)).toEqual(before);
	});

	it.each(["valid", "corrupt", "missing"])(
		"refuses %s archive files through every manager/metadata/lease admission",
		async (kind) => {
			const f = fixture();
			const archiveDir = join(f.directory, "archive", "019a3e10-1234-7123-8123-123456789abc");
			const archive = join(archiveDir, "0.jsonl");
			mkdirSync(archiveDir, { recursive: true });
			if (kind !== "missing")
				writeFileSync(
					archive,
					kind === "corrupt" ? '{"type":"session"' : `${JSON.stringify(f.manager.getHeader())}\n`,
				);
			const parentAlias = join(f.root, "parent-alias");
			const fileAlias = join(f.directory, "alias.jsonl");
			symlinkSync(archiveDir, parentAlias);
			symlinkSync(archive, fileAlias);
			const before = existsSync(archive) ? readFileSync(archive) : undefined;
			const listing = readdirSync(archiveDir);
			for (const path of [archive, relative(process.cwd(), archive), fileAlias, join(parentAlias, "0.jsonl")]) {
				expect(() => SessionManager.open(path, join(f.root, "must-not-create"), undefined, f.backend)).toThrow(
					/archive/,
				);
				expect(() => f.manager.setSessionFile(path)).toThrow(/archive/);
				expect(() => SessionManager.forkFrom(path, f.root, join(f.root, "forks"), { storage: f.backend })).toThrow(
					/archive/,
				);
				expect(() => f.backend.read(path)).toThrow(/archive/);
				expect(() => f.backend.bind(path)).toThrow(/archive/);
			}
			expect(() => SessionManager.create(f.root, archiveDir, { storage: f.backend })).toThrow(/archive/);
			expect(() => SessionManager.continueRecent(f.root, archiveDir, f.backend)).toThrow(/archive/);
			await expect(SessionManager.list(f.root, archiveDir, undefined, undefined, f.backend)).rejects.toThrow(
				/archive/,
			);
			await expect(SessionManager.listAll(archiveDir, undefined, undefined, f.backend)).rejects.toThrow(/archive/);
			expect(() => SessionManager.findById(f.root, "missing", archiveDir, f.backend)).toThrow(/archive/);
			expect(() =>
				SessionManager.forkFrom(f.path, f.root, join(archiveDir, "must-not-create"), { storage: f.backend }),
			).toThrow(/archive/);
			expect(existsSync(join(f.root, "must-not-create"))).toBe(false);
			expect(existsSync(join(f.root, "forks"))).toBe(false);
			expect(readdirSync(archiveDir)).toEqual(listing);
			if (before !== undefined) expect(readFileSync(archive)).toEqual(before);
			else expect(existsSync(archive)).toBe(false);
		},
	);

	it.each(["success", "repair failure"])("appends after a killed writer (%s)", (outcome) => {
		const f = fixture();
		const before = readFileSync(f.path);
		const managerUrl = pathToFileURL(resolve("src/core/session-manager.ts")).href;
		const backendUrl = pathToFileURL(resolve("test/fixtures/host-storage-backend.ts")).href;
		const driver = `import {SessionManager} from ${JSON.stringify(managerUrl)}; import {FileStorageBackend} from ${JSON.stringify(backendUrl)};
const backend = new FileStorageBackend(); backend.appendFault = "kill";
SessionManager.open(process.argv[1], undefined, undefined, backend).appendCustomEntry("interrupted");`;
		const child = spawnSync(process.execPath, ["--input-type=module", "-e", driver, f.path], { timeout: 15000 });
		expect(child.error).toBeUndefined();
		expect(child.signal).toBe("SIGKILL");
		const torn = readFileSync(f.path);
		expect(torn.length).toBeGreaterThan(before.length);
		expect(torn.subarray(0, before.length)).toEqual(before);
		const cold = SessionManager.open(f.path, undefined, undefined, f.backend);
		if (outcome === "repair failure") {
			f.backend.appendFault = "repair";
			expect(() => cold.appendCustomEntry("next")).toThrow("repair failed");
			expect(readFileSync(f.path)).toEqual(torn);
		} else {
			const id = cold.appendCustomEntry("next");
			expect(readFileSync(f.path)).toEqual(
				Buffer.concat([before, Buffer.from(`${JSON.stringify(cold.getEntry(id))}\n`)]),
			);
		}
	});

	it("persists the first custom-only entry before append returns", () => {
		const f = fixture();
		const path = join(f.directory, "host.jsonl");
		const { backend } = virtualStorage();
		backend.rewrite(path, [f.manager.getHeader()!], "create");
		const cold = SessionManager.open(path, undefined, undefined, backend);
		const id = cold.appendCustomEntry("first");
		expect(backend.read(path)?.slice(1)).toEqual([cold.getEntry(id)]);
	});

	it("allocates migrated v1 entry IDs through host storage", () => {
		const f = fixture();
		const { backend } = virtualStorage();
		const path = join(f.directory, "v1.jsonl");
		backend.rewrite(path, [{ ...f.manager.getHeader()!, version: 1 }, f.manager.getEntry(f.assistant)!], "create");
		const manager = SessionManager.open(path, undefined, undefined, backend);
		const entry = manager.getEntries()[0];
		expect(entry.id.startsWith(`host-${basename(path)}-`)).toBe(true);
		expect(backend.read(path)?.[1]).toEqual(entry);
	});

	it("resumes the newest record even when the host lists the older one first", () => {
		const f = fixture();
		const { backend } = virtualStorage();
		for (const [year, id] of [
			[2020, "older"],
			[2021, "newer"],
		] as const) {
			backend.rewrite(
				join(f.directory, `${id}.jsonl`),
				[{ ...f.manager.getHeader()!, id, timestamp: new Date(Date.UTC(year, 0)).toISOString() }],
				"create",
			);
		}
		expect(SessionManager.continueRecent(f.root, f.directory, backend).getSessionId()).toBe("newer");
	});

	it.each(["append", "branch label", "v1 migration"])("refuses a repeated host ID during %s", (operation) => {
		const f = fixture();
		const id = f.assistant;
		f.manager.appendLabelChange(id, "pinned");
		const before = readFileSync(f.path);
		f.backend.createEntryId = () => id;
		const legacy = join(f.directory, "legacy.jsonl");
		if (operation === "v1 migration") {
			writeEntries(legacy, [{ ...f.manager.getHeader()!, version: 1 }, ...f.manager.getEntries()]);
		}
		const legacyBefore = existsSync(legacy) ? readFileSync(legacy) : undefined;
		const paths = readdirSync(f.directory);
		expect(() => {
			if (operation === "append") f.manager.appendCustomEntry("duplicate");
			else if (operation === "branch label") f.manager.createBranchedSession(id);
			else f.manager.setSessionFile(legacy);
		}).toThrow(`Duplicate session entry ID: ${id}`);
		expect(f.manager.getSessionFile()).toBe(f.path);
		expect(readdirSync(f.directory)).toEqual(paths);
		expect(readFileSync(f.path)).toEqual(before);
		if (legacyBefore) expect(readFileSync(legacy)).toEqual(legacyBefore);
	});

	it("keeps the leaf and stored bytes when a branch summary receives a repeated host ID", () => {
		const f = fixture();
		const leaf = f.manager.getLeafId();
		const before = readFileSync(f.path);
		f.backend.createEntryId = () => f.assistant;
		expect(() => f.manager.branchWithSummary(f.assistant, "summary")).toThrow(
			`Duplicate session entry ID: ${f.assistant}`,
		);
		expect(f.manager.getLeafId()).toBe(leaf);
		expect(readFileSync(f.path)).toEqual(before);
	});

	it("uses the process cwd when a host header has no cwd", () => {
		const f = fixture();
		const { cwd: _cwd, ...header } = f.manager.getHeader()!;
		writeFileSync(f.path, `${JSON.stringify(header)}\n`);
		expect(SessionManager.open(f.path, undefined, undefined, f.backend).getCwd()).toBe(process.cwd());
	});

	it("reads a missing host record once without creating it", () => {
		const { backend, files } = virtualStorage();
		const read = vi.spyOn(backend, "read");
		SessionManager.open(join(tmpdir(), "missing.jsonl"), undefined, undefined, backend);
		expect(read).toHaveBeenCalledTimes(1);
		expect(files.size).toBe(0);
	});

	it("refuses to flush over a record created after open", () => {
		const f = fixture();
		const path = join(f.directory, "shared.jsonl");
		const manager = SessionManager.open(path, undefined, undefined, f.backend);
		f.backend.rewrite(path, [f.manager.getHeader()!], "create");
		const before = readFileSync(path);
		expect(() => manager.flushStorage()).toThrow("session already exists");
		expect(readFileSync(path)).toEqual(before);
	});

	it("refuses to branch over an existing host record", () => {
		const f = fixture();
		const other = { ...f.manager.getHeader()!, id: "other" };
		const rewrite = f.backend.rewrite.bind(f.backend);
		let destination = "";
		f.backend.rewrite = (path, entries, mode) => {
			destination = path;
			rewrite(path, [other], "create");
			rewrite(path, entries, mode);
		};
		expect(() => f.manager.createBranchedSession(f.assistant)).toThrow("session already exists");
		expect(f.backend.read(destination)).toEqual([other]);
		expect(f.manager.getSessionFile()).toBe(f.path);
	});

	it("keeps the virtual record when another create targets the same path", () => {
		const { backend } = virtualStorage();
		const header = SessionManager.inMemory().getHeader()!;
		backend.rewrite("same.jsonl", [header], "create");
		expect(() => backend.rewrite("same.jsonl", [{ ...header, id: "other" }], "create")).toThrow(
			"session already exists",
		);
		expect(backend.read("same.jsonl")).toEqual([header]);
	});

	it.each(["file", "virtual"])("lists messages from all persisted branches (%s)", (kind) => {
		const f = fixture();
		const backend = kind === "file" ? f.backend : virtualStorage().backend;
		const manager = SessionManager.inMemory(f.root);
		manager.appendMessage(assistantMsg("intro"));
		manager.appendMessage(userMsg("first user"));
		manager.appendSessionInfo("not a message");
		manager.resetLeaf();
		manager.appendMessage(userMsg("other branch"));
		backend.rewrite(f.path, [manager.getHeader()!, ...manager.getEntries()], "replace");
		expect(backend.list(f.directory)).toMatchObject([
			{
				messageCount: 3,
				firstMessage: "first user",
				allMessagesText: "intro first user other branch",
			},
		]);
	});

	it.each(["list", "listAll"])("reports host sessions newest first during %s progress", async (method) => {
		const f = fixture();
		const [info] = f.backend.list(f.directory);
		vi.spyOn(f.backend, "list").mockReturnValue([
			{ ...info, id: "older", modified: new Date(1) },
			{ ...info, id: "newer", modified: new Date(2) },
		]);
		const snapshots: string[][] = [];
		const progress: SessionListProgress = (_loaded, _total, sessions) => {
			if (sessions) snapshots.push(sessions.map((session) => session.id));
		};
		if (method === "list") await SessionManager.list(f.root, f.directory, progress, undefined, f.backend);
		else await SessionManager.listAll(f.directory, progress, undefined, f.backend);
		expect(snapshots).toEqual([["newer", "older"]]);
	});

	it("integrated session trace cannot bypass host persistence", async () => {
		const root = mkdtempSync(join(tmpdir(), "virtual-storage-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const directory = join(root, "must-remain-absent");
		const { backend, files } = virtualStorage();
		const manager = SessionManager.create(root, directory, { storage: backend });
		const first = manager.appendMessage(userMsg("host-only"));
		expect(first).toMatch(/^host-/);
		const path = manager.getSessionFile()!;
		const label = manager.appendLabelChange(first, "pinned");
		expect(label.startsWith(`host-${basename(path)}-`)).toBe(true);
		expect(files.get(path)).toContain("host-only");
		const cold = SessionManager.open(path, undefined, undefined, backend);
		expect(cold.getEntries()).toEqual(manager.getEntries());
		expect(
			(await SessionManager.list(root, directory, undefined, undefined, backend)).map((info) => info.id),
		).toEqual([manager.getSessionId()]);
		expect((await SessionManager.listAll(directory, undefined, undefined, backend)).map((info) => info.id)).toEqual([
			manager.getSessionId(),
		]);
		expect(SessionManager.findById(root, manager.getSessionId(), directory, backend)).toBe(path);
		expect(SessionManager.continueRecent(root, directory, backend).getEntries()).toEqual(manager.getEntries());
		const branch = cold.createBranchedSession(first)!;
		const copied = backend.read(branch)?.find((entry) => entry.type === "label");
		expect(copied).toMatchObject({ targetId: first, label: "pinned" });
		expect(copied?.id.startsWith(`host-${basename(branch)}-`)).toBe(true);
		expect(files.get(branch)).toContain("host-only");
		cold.flushStorage();
		const fork = SessionManager.forkFrom(path, root, directory, { storage: backend });
		expect(fork.getEntries()).toEqual(manager.getEntries());
		expect(cold.rotateAfterCompaction(first).status).toBe("rotated");
		expect(files.has(`${branch}.segment`)).toBe(true);
		const archived = cold.archive();
		expect(files.get(archived)).toContain("host-only");
		expect(cold.getEntries()).toEqual([]);
		const afterArchive = userMsg("after archive");
		cold.appendMessage(afterArchive);
		const reopened = SessionManager.open(cold.getSessionFile()!, undefined, undefined, backend);
		expect(reopened.buildSessionContext().messages).toEqual([afterArchive]);
		expect(existsSync(directory)).toBe(false);
		expect(
			(await SessionManager.list(root, directory, undefined, undefined, backend)).map((info) => info.id),
		).toContain(reopened.getSessionId());
	});
});

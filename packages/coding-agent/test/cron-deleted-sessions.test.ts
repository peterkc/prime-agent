import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentCronJobStore } from "../src/core/cron-jobs.js";
import { deleteSessionFile } from "../src/core/session-file-actions.js";
import type * as AtomicFile from "../src/utils/atomic-file.js";

const hooks = vi.hoisted(() => ({
	beforeRemove: undefined as undefined | (() => Promise<void>),
	beforePublish: undefined as undefined | ((path: string) => void),
}));
vi.mock("../src/utils/atomic-file.js", async (importOriginal) => {
	const actual = await importOriginal<typeof AtomicFile>();
	return {
		...actual,
		writeFileAtomicSync: (...args: Parameters<typeof actual.writeFileAtomicSync>) => {
			hooks.beforePublish?.(args[0]);
			actual.writeFileAtomicSync(...args);
		},
	};
});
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
let store: AgentCronJobStore;

function createSession(id: string) {
	const file = join(root, "sessions", `${id}.jsonl`);
	const folder = join(root, "session-artifacts", id);
	mkdirSync(join(root, "sessions"), { recursive: true });
	mkdirSync(folder, { recursive: true });
	writeFileSync(file, '{"type":"session"}\n');
	writeFileSync(join(folder, "kernel-state.json"), "{}");
	store.registerSessionArtifact(id, folder);
	const heartbeat = {
		activeSessionId: `active-${id}`,
		sessionId: id,
		sessionFile: file,
		cwd: root,
		scheduleText: "every 5m",
		prompt: "check",
	};
	return { file, folder, heartbeat };
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "prime-agent-cron-deleted-"));
	store = AgentCronJobStore.forSessionArtifacts();
});

afterEach(() => {
	hooks.beforeRemove = undefined;
	hooks.beforePublish = undefined;
	rmSync(root, { recursive: true, force: true });
});

it("peterkc/prime-agent#533 does not recreate a deleted session folder when no job changes", async () => {
	const deleted = createSession("deleted");
	const kept = createSession("kept");
	await store.createHeartbeat(deleted.heartbeat);
	const job = await store.createHeartbeat(kept.heartbeat);
	expect(await deleteSessionFile(deleted.file)).toMatchObject({ ok: true });

	await store.clearHeartbeat("unknown");
	await store.claimDue(new Date(0));
	expect(existsSync(deleted.folder)).toBe(false);
	expect(store.list().map(({ id }) => id)).toEqual([job.id]);
	expect(await store.clearHeartbeat("active-kept")).toMatchObject({ id: job.id, status: "cancelled" });
});

it("peterkc/prime-agent#533 a scheduled-jobs lock cannot enter a folder that is being removed", async () => {
	const session = createSession("deleted");
	let present: boolean | undefined;
	hooks.beforeRemove = async () => {
		await store.clearHeartbeat("unknown");
		present = existsSync(session.folder);
	};
	expect(await deleteSessionFile(session.file)).toMatchObject({ ok: true });
	expect(present).toBe(false);
	expect(readdirSync(join(root, "session-artifacts"))).toEqual([]);
});

it("peterkc/prime-agent#533 creates the folder for the first job of a session", async () => {
	const session = createSession("new");
	rmSync(session.folder, { recursive: true });
	const job = await store.createHeartbeat(session.heartbeat);
	expect(store.list()).toMatchObject([{ id: job.id }]);
	expect(existsSync(session.folder)).toBe(true);
});

/** The store asks for the time once before it takes the lock and once under the lock, each time after a read. */
function deleteAtTimeRead(folder: string, read: number, now = new Date()): Date {
	const toISOString = now.toISOString.bind(now);
	let reads = 0;
	now.toISOString = () => {
		if (++reads === read) rmSync(folder, { recursive: true, force: true });
		return toISOString();
	};
	return now;
}

it.each([
	{ moment: "before", read: 1 },
	{ moment: "under", read: 2 },
])("peterkc/prime-agent#533 does not recreate a folder deleted $moment the lock while its job changes", async (row) => {
	const session = createSession("deleted");
	await store.createHeartbeat(session.heartbeat);
	await store.clearHeartbeat("active-deleted", deleteAtTimeRead(session.folder, row.read));
	expect(existsSync(session.folder)).toBe(false);
	expect(store.list()).toEqual([]);
});

it("peterkc/prime-agent#533 does not start a due job of a session deleted under the lock", async () => {
	const deleted = createSession("deleted");
	const kept = createSession("kept");
	const past = new Date(Date.now() - 3_600_000);
	await store.createHeartbeat({ ...deleted.heartbeat, now: past });
	const job = await store.createHeartbeat({ ...kept.heartbeat, now: past });
	hooks.beforePublish = (path) => {
		if (path.startsWith(deleted.folder)) rmSync(deleted.folder, { recursive: true, force: true });
	};
	const dispatches = await store.claimDue();
	expect(dispatches.map(({ job: { id } }) => id)).toEqual([job.id]);
	expect(existsSync(deleted.folder)).toBe(false);
});

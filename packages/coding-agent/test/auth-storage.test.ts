import fs, {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CredentialStore, createModels, type Provider } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AuthStorage, FileAuthStorageBackend } from "../src/core/auth-storage.ts";

describe("AuthStorage", () => {
	const tempDir = join(tmpdir(), `pi-test-auth-storage-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const authJsonPath = join(tempDir, "auth.json");

	beforeEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});

	function writeAuthJson(data: Record<string, unknown>): void {
		writeFileSync(authJsonPath, JSON.stringify(data));
	}

	test("reads and resolves stored API-key credentials", async () => {
		const original = process.env.TEST_AUTH_STORAGE_KEY;
		process.env.TEST_AUTH_STORAGE_KEY = "environment-key";
		try {
			writeAuthJson({ anthropic: { type: "api_key", key: "$TEST_AUTH_STORAGE_KEY" } });
			const storage = AuthStorage.create(authJsonPath);
			expect(await storage.read("anthropic")).toEqual({ type: "api_key", key: "environment-key" });
		} finally {
			if (original === undefined) delete process.env.TEST_AUTH_STORAGE_KEY;
			else process.env.TEST_AUTH_STORAGE_KEY = original;
		}
	});

	test("resolves command-backed API-key credentials", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "!printf 'command-key'" } });
		const storage = AuthStorage.create(authJsonPath);
		expect(await storage.read("anthropic")).toEqual({ type: "api_key", key: "command-key" });
	});

	// Regression test for #12164: a failed command stays cached until the key is saved again.
	test("runs a command-backed key again after it is saved", async () => {
		const name = `PI_TEST_AUTH_STORAGE_COMMAND_${Date.now()}`;
		const credential = { type: "api_key" as const, key: `!printenv ${name}` };
		writeAuthJson({ anthropic: credential });
		const storage = AuthStorage.create(authJsonPath);
		try {
			expect(await storage.read("anthropic")).toEqual({ type: "api_key", key: undefined });
			process.env[name] = "command-key";
			expect(await storage.read("anthropic")).toEqual({ type: "api_key", key: undefined });

			await storage.modify("anthropic", async () => credential);
			expect(await storage.read("anthropic")).toEqual({ type: "api_key", key: "command-key" });
		} finally {
			delete process.env[name];
		}
	});

	test("returns OAuth credentials unchanged", async () => {
		const credential = {
			type: "oauth" as const,
			access: "access-token",
			refresh: "refresh-token",
			expires: Date.now() + 60_000,
		};
		const storage = AuthStorage.inMemory({ anthropic: credential });
		expect(await storage.read("anthropic")).toEqual(credential);
	});

	test("credential-scoped env takes precedence and remains inspectable", async () => {
		writeAuthJson({
			anthropic: {
				type: "api_key",
				key: "$SCOPED_KEY",
				env: { SCOPED_KEY: "scoped-value", REGION: "test-region" },
			},
		});
		const storage = AuthStorage.create(authJsonPath);
		expect(await storage.read("anthropic")).toMatchObject({
			key: "scoped-value",
			env: { SCOPED_KEY: "scoped-value", REGION: "test-region" },
		});
	});

	test("coalesces file reloads across concurrent readers and storage instances", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "old" } });
		const first = AuthStorage.create(authJsonPath);
		const second = AuthStorage.create(authJsonPath);
		const lockSpy = vi.spyOn(lockfile, "lock");

		writeAuthJson({
			anthropic: { type: "api_key", key: "new" },
			openai: { type: "api_key", key: "openai-key" },
		});

		const [anthropic, openai, credentials] = await Promise.all([
			first.read("anthropic", { signal: new AbortController().signal }),
			second.read("openai", { signal: new AbortController().signal }),
			first.list({ signal: new AbortController().signal }),
		]);
		expect(anthropic).toEqual({ type: "api_key", key: "new" });
		expect(openai).toEqual({ type: "api_key", key: "openai-key" });
		expect(credentials).toEqual([
			{ providerId: "anthropic", type: "api_key" },
			{ providerId: "openai", type: "api_key" },
		]);
		expect(lockSpy).toHaveBeenCalledTimes(1);

		await expect(second.read("anthropic")).resolves.toEqual({ type: "api_key", key: "new" });
		expect(lockSpy).toHaveBeenCalledTimes(1);

		const otherPath = join(tempDir, "other-auth.json");
		writeFileSync(otherPath, JSON.stringify({ other: { type: "api_key", key: "other-key" } }));
		const otherFirst = AuthStorage.create(otherPath);
		const otherSecond = AuthStorage.create(otherPath);
		await otherFirst.read("other");
		await otherSecond.read("other");
		await otherFirst.list();
		expect(lockSpy).toHaveBeenCalledTimes(1);

		const third = AuthStorage.create(authJsonPath);
		writeAuthJson({ anthropic: { type: "api_key", key: "newest" } });
		const [firstReload, thirdReload] = await Promise.all([first.read("anthropic"), third.read("anthropic")]);
		expect(firstReload).toEqual({ type: "api_key", key: "newest" });
		expect(thirdReload).toEqual({ type: "api_key", key: "newest" });
		expect(lockSpy).toHaveBeenCalledTimes(2);
	});

	test("keeps a coalesced reload alive while another credential reader is waiting", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "old" } });
		const storage = AuthStorage.create(authJsonPath);
		// Change the file size so the revision changes even with coarse file timestamps (#12190).
		writeAuthJson({ anthropic: { type: "api_key", key: "newer" } });
		let grantLock: (() => void) | undefined;
		const lockGranted = new Promise<void>((resolve) => {
			grantLock = resolve;
		});
		const release = vi.fn(async () => {});
		const lockSpy = vi.spyOn(lockfile, "lock").mockImplementation(async () => {
			await lockGranted;
			return release;
		});
		const firstController = new AbortController();
		const secondController = new AbortController();
		const first = storage.read("anthropic", { signal: firstController.signal });
		const second = storage.read("anthropic", { signal: secondController.signal });

		firstController.abort();
		await expect(first).rejects.toMatchObject({ name: "AbortError" });
		grantLock?.();
		await expect(second).resolves.toEqual({ type: "api_key", key: "newer" });
		expect(lockSpy).toHaveBeenCalledTimes(1);
		expect(release).toHaveBeenCalledTimes(1);
	});

	test.each([15_000, 31_000])("respects the shared 30-second auth lock contract at age %i ms", (age) => {
		writeAuthJson({});
		const lockPath = `${authJsonPath}.lock`;
		mkdirSync(lockPath);
		const renewedAt = new Date(Date.now() - age);
		fs.utimesSync(lockPath, renewedAt, renewedAt);
		const lockMtime = statSync(lockPath).mtimeMs;
		const lockSync = lockfile.lockSync;
		// Exercise the real stale-lock decision once, without waiting for the normal retries.
		vi.spyOn(lockfile, "lockSync").mockImplementationOnce((path, options) => {
			try {
				return lockSync(path, options);
			} catch (cause) {
				throw new Error("lock still held", { cause });
			}
		});
		const read = () => new FileAuthStorageBackend(authJsonPath).withLock((current) => ({ result: current }));
		if (age < 30_000) {
			expect(read).toThrow(expect.objectContaining({ cause: expect.objectContaining({ code: "ELOCKED" }) }));
			expect(statSync(lockPath).mtimeMs).toBe(lockMtime);
		} else {
			expect(read()).toBe("{}");
			expect(existsSync(lockPath)).toBe(false);
		}
	});

	test("keeps a login created between the missing-file check and auth initialization", () => {
		const login = { anthropic: { type: "api_key", key: "first-login" } };
		const exists = fs.existsSync;
		let created = false;
		vi.spyOn(fs, "existsSync").mockImplementation((file) => {
			if (file !== authJsonPath || created) return exists(file);
			created = true;
			writeAuthJson(login);
			return false;
		});
		syncBuiltinESMExports();
		const saved = new FileAuthStorageBackend(authJsonPath).withLock((current) => ({ result: current }));
		expect(saved).toBe(JSON.stringify(login));
		expect(readFileSync(authJsonPath, "utf8")).toBe(JSON.stringify(login));
	});

	test.each(["sync", "async"] as const)("publishes complete auth through a symlink (%s)", async (kind) => {
		const old = { anthropic: { type: "api_key", key: "before" } };
		const next = { anthropic: { type: "api_key", key: "after" } };
		writeAuthJson(old);
		const alias = join(tempDir, "alias.json");
		symlinkSync("auth.json", alias);
		const held = fs.openSync(alias, "r");
		try {
			if (kind === "sync") {
				new FileAuthStorageBackend(alias, "atomic").withLock(() => ({
					result: undefined,
					next: JSON.stringify(next),
				}));
			} else {
				await AuthStorage.create(alias).modify("anthropic", async () => ({ ...next.anthropic, type: "api_key" }));
			}
			expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
			expect(JSON.parse(readFileSync(authJsonPath, "utf8"))).toEqual(next);
			expect(JSON.parse(readFileSync(held, "utf8"))).toEqual(old);
		} finally {
			fs.closeSync(held);
		}
	});

	test.each(["sync", "async"] as const)("creates the missing target of a symlinked auth file (%s)", async (kind) => {
		const target = join(tempDir, "credentials.json");
		symlinkSync("credentials.json", authJsonPath);
		const login = { anthropic: { type: "api_key", key: "first-login" } };
		const backend = new FileAuthStorageBackend(authJsonPath, "atomic");
		const save = () => ({ result: undefined, next: JSON.stringify(login) });
		if (kind === "sync") backend.withLock(save);
		else await backend.withLockAsync(async () => save());
		expect(JSON.parse(readFileSync(target, "utf8"))).toEqual(login);
		expect(statSync(target).mode & 0o777).toBe(0o600);
		expect(fs.readlinkSync(authJsonPath)).toBe("credentials.json");
	});

	test("keeps a competing first login at the target of a symlinked auth file", () => {
		const target = join(tempDir, "credentials.json");
		symlinkSync("credentials.json", authJsonPath);
		const login = '{"anthropic":{"type":"api_key","key":"first-login"}}';
		const write = fs.writeFileSync;
		vi.spyOn(fs, "writeFileSync").mockImplementationOnce((...args) => {
			// The competing writer creates the target before our exclusive create.
			write(target, login, { flag: "wx", mode: 0o600 });
			write(...args);
		});
		syncBuiltinESMExports();
		const saved = new FileAuthStorageBackend(authJsonPath, "atomic").withLock((current) => ({ result: current }));
		expect(saved).toBe(login);
		expect(readFileSync(target, "utf8")).toBe(login);
		expect(fs.readlinkSync(authJsonPath)).toBe("credentials.json");
	});

	test("retains auth and cleans up the temp file when replacement fails", async () => {
		const old = { anthropic: { type: "api_key", key: "before" } };
		writeAuthJson(old);
		const filesBefore = fs.readdirSync(tempDir);
		const failure = new Error("auth replacement denied");
		vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
			throw failure;
		});
		syncBuiltinESMExports();
		const storage = AuthStorage.create(authJsonPath);
		await expect(storage.delete("anthropic")).rejects.toBe(failure);
		expect(readFileSync(authJsonPath, "utf8")).toBe(JSON.stringify(old));
		expect(fs.readdirSync(tempDir)).toEqual(filesBefore);
	});

	test.skipIf(process.platform === "win32")("creates new auth files with owner-only permissions", () => {
		AuthStorage.create(authJsonPath);

		expect(statSync(authJsonPath).mode & 0o777).toBe(0o600);
	});

	test.skipIf(process.platform === "win32")("preserves the mode of an existing auth file", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "old" } });
		chmodSync(authJsonPath, 0o660);
		const storage = AuthStorage.create(authJsonPath);

		await storage.modify("anthropic", async () => ({ type: "api_key", key: "new" }));

		expect(statSync(authJsonPath).mode & 0o777).toBe(0o660);
	});

	test("modify persists a credential while preserving unrelated external edits", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "old" } });
		const storage = AuthStorage.create(authJsonPath);
		writeAuthJson({
			anthropic: { type: "api_key", key: "old" },
			openai: { type: "api_key", key: "external" },
		});

		await storage.modify("anthropic", async () => ({ type: "api_key", key: "new" }));

		expect(JSON.parse(readFileSync(authJsonPath, "utf8"))).toEqual({
			anthropic: { type: "api_key", key: "new" },
			openai: { type: "api_key", key: "external" },
		});
	});

	test("modify with undefined leaves the current credential unchanged", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "stored" } });
		const storage = AuthStorage.create(authJsonPath);
		expect(await storage.modify("anthropic", async () => undefined)).toEqual({ type: "api_key", key: "stored" });
		expect(await storage.read("anthropic")).toEqual({ type: "api_key", key: "stored" });
	});

	test("serializes concurrent modifications", async () => {
		writeAuthJson({});
		const first = AuthStorage.create(authJsonPath);
		const second = AuthStorage.create(authJsonPath);
		await Promise.all([
			first.modify("anthropic", async () => ({ type: "api_key", key: "anthropic-key" })),
			second.modify("openai", async () => ({ type: "api_key", key: "openai-key" })),
		]);
		expect(JSON.parse(readFileSync(authJsonPath, "utf8"))).toEqual({
			anthropic: { type: "api_key", key: "anthropic-key" },
			openai: { type: "api_key", key: "openai-key" },
		});
	});

	test("delete removes one credential while preserving others", async () => {
		writeAuthJson({
			anthropic: { type: "api_key", key: "anthropic-key" },
			openai: { type: "api_key", key: "openai-key" },
		});
		const storage = AuthStorage.create(authJsonPath);
		writeAuthJson({
			anthropic: { type: "api_key", key: "anthropic-key" },
			openai: { type: "api_key", key: "openai-key" },
			google: { type: "api_key", key: "external-key" },
		});
		await storage.delete("anthropic");
		await expect(storage.list()).resolves.toEqual([
			{ providerId: "openai", type: "api_key" },
			{ providerId: "google", type: "api_key" },
		]);
		expect(await storage.read("anthropic")).toBeUndefined();
		expect(await storage.read("openai")).toEqual({ type: "api_key", key: "openai-key" });
		expect(await storage.read("google")).toEqual({ type: "api_key", key: "external-key" });
	});

	test("in-memory storage implements the same credential-store behavior", async () => {
		const storage = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "initial" } });
		expect(await storage.read("anthropic")).toEqual({ type: "api_key", key: "initial" });
		await storage.modify("anthropic", async () => ({ type: "api_key", key: "updated" }));
		expect(await storage.read("anthropic")).toEqual({ type: "api_key", key: "updated" });
		await storage.delete("anthropic");
		await expect(storage.list()).resolves.toEqual([]);
	});

	test("does not write after lock acquisition failure and recovers on retry", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "stored" } });
		const storage = AuthStorage.create(authJsonPath);
		const lockSpy = vi.spyOn(lockfile, "lock").mockRejectedValueOnce(new Error("lock unavailable"));

		await expect(storage.modify("openai", async () => ({ type: "api_key", key: "new" }))).rejects.toThrow(
			"lock unavailable",
		);
		expect(JSON.parse(readFileSync(authJsonPath, "utf8"))).toEqual({
			anthropic: { type: "api_key", key: "stored" },
		});

		lockSpy.mockRestore();
		await storage.modify("openai", async () => ({ type: "api_key", key: "new" }));
		expect(JSON.parse(readFileSync(authJsonPath, "utf8"))).toEqual({
			anthropic: { type: "api_key", key: "stored" },
			openai: { type: "api_key", key: "new" },
		});
	});

	test("retries a briefly contended file lock", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "stored" } });
		const backend = new FileAuthStorageBackend(authJsonPath);
		const release = vi.fn(async () => {});
		const lockSpy = vi
			.spyOn(lockfile, "lock")
			.mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "ELOCKED" }))
			.mockResolvedValueOnce(release);
		vi.spyOn(Math, "random").mockReturnValue(0);
		const update = vi.fn(async () => ({ result: undefined }));

		await backend.withLockAsync(update);

		expect(lockSpy).toHaveBeenCalledTimes(2);
		expect(update).toHaveBeenCalledTimes(1);
		expect(release).toHaveBeenCalledTimes(1);
	});

	describe("Windows EPERM on lock acquisition", () => {
		// #10801: a delete-pending lock directory on Windows makes mkdir fail with EPERM briefly.
		const eperm = () => Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		const originalPlatform = process.platform;
		const setPlatform = (platform: NodeJS.Platform) =>
			Object.defineProperty(process, "platform", { value: platform, configurable: true });

		afterEach(() => {
			setPlatform(originalPlatform);
		});

		test("retries transient EPERM on Windows (async)", async () => {
			setPlatform("win32");
			writeAuthJson({});
			const backend = new FileAuthStorageBackend(authJsonPath);
			const release = vi.fn(async () => {});
			const lockSpy = vi.spyOn(lockfile, "lock").mockRejectedValueOnce(eperm()).mockResolvedValueOnce(release);
			vi.spyOn(Math, "random").mockReturnValue(0);
			const update = vi.fn(async () => ({ result: undefined }));

			await backend.withLockAsync(update);

			expect(lockSpy).toHaveBeenCalledTimes(2);
			expect(update).toHaveBeenCalledTimes(1);
			expect(release).toHaveBeenCalledTimes(1);
		});

		test("surfaces persistent EPERM on Windows after a bounded number of retries (async)", async () => {
			setPlatform("win32");
			writeAuthJson({});
			const backend = new FileAuthStorageBackend(authJsonPath);
			const lockSpy = vi.spyOn(lockfile, "lock").mockImplementation(async () => {
				throw eperm();
			});
			vi.spyOn(Math, "random").mockReturnValue(0);
			const update = vi.fn(async () => ({ result: undefined }));

			await expect(backend.withLockAsync(update)).rejects.toMatchObject({ code: "EPERM" });

			expect(lockSpy).toHaveBeenCalledTimes(6);
			expect(update).not.toHaveBeenCalled();
		});

		test("does not retry EPERM on other platforms (async)", async () => {
			setPlatform("linux");
			writeAuthJson({});
			const backend = new FileAuthStorageBackend(authJsonPath);
			const lockSpy = vi.spyOn(lockfile, "lock").mockRejectedValueOnce(eperm());

			await expect(backend.withLockAsync(async () => ({ result: undefined }))).rejects.toMatchObject({
				code: "EPERM",
			});
			expect(lockSpy).toHaveBeenCalledTimes(1);
		});

		test("retries transient EPERM on Windows (sync)", () => {
			setPlatform("win32");
			writeAuthJson({});
			const backend = new FileAuthStorageBackend(authJsonPath);
			const release = vi.fn();
			const lockSpy = vi
				.spyOn(lockfile, "lockSync")
				.mockImplementationOnce(() => {
					throw eperm();
				})
				.mockReturnValueOnce(release);
			const update = vi.fn(() => ({ result: undefined }));

			backend.withLock(update);

			expect(lockSpy).toHaveBeenCalledTimes(2);
			expect(update).toHaveBeenCalledTimes(1);
			expect(release).toHaveBeenCalledTimes(1);
		});
	});

	test("surfaces a compromised file storage lock", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "stored" } });
		const backend = new FileAuthStorageBackend(authJsonPath);
		const update = vi.fn(async () => ({ result: undefined, next: JSON.stringify({}) }));
		const compromised = new Error("lock compromised");
		vi.spyOn(lockfile, "lock").mockImplementation(async (_file, options) => {
			options?.onCompromised?.(compromised);
			return async () => {};
		});

		await expect(backend.withLockAsync(update)).rejects.toThrow(compromised);
		expect(update).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(authJsonPath, "utf8"))).toEqual({
			anthropic: { type: "api_key", key: "stored" },
		});
	});

	test("does not publish staged auth after the lock is compromised", async () => {
		const old = { anthropic: { type: "api_key", key: "before" } };
		writeAuthJson(old);
		const filesBefore = fs.readdirSync(tempDir);
		const compromised = new Error("auth lock lost after the temp write");
		let loseLock: (() => void) | undefined;
		vi.spyOn(lockfile, "lock").mockImplementationOnce(async (_path, options) => {
			loseLock = () => options?.onCompromised?.(compromised);
			return async () => {};
		});
		const write = fs.writeFileSync;
		vi.spyOn(fs, "writeFileSync").mockImplementationOnce((...args) => {
			write(...args);
			loseLock?.();
		});
		syncBuiltinESMExports();
		await expect(AuthStorage.create(authJsonPath).delete("anthropic")).rejects.toBe(compromised);
		expect(readFileSync(authJsonPath, "utf8")).toBe(JSON.stringify(old));
		expect(fs.readdirSync(tempDir)).toEqual(filesBefore);
	});

	test("pre-aborted file operations do not create the backing file or run the mutation", async () => {
		const backend = new FileAuthStorageBackend(authJsonPath);
		const controller = new AbortController();
		controller.abort();
		const update = vi.fn(async () => ({ result: undefined, next: JSON.stringify({}) }));

		await expect(backend.withLockAsync(update, { signal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(update).not.toHaveBeenCalled();
		expect(existsSync(authJsonPath)).toBe(false);
	});

	// #11655: aliases of the same auth.json must share one lock.
	test("a symlinked auth.json path waits for the lock held on the real file", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "stored" } });
		const aliasPath = join(tempDir, "alias.json");
		symlinkSync(authJsonPath, aliasPath);
		const release = await lockfile.lock(authJsonPath, { realpath: false });
		const backend = new FileAuthStorageBackend(aliasPath);
		const update = vi.fn(async () => ({ result: undefined, next: JSON.stringify({}) }));
		const syncUpdate = vi.fn(() => ({ result: undefined, next: JSON.stringify({}) }));

		try {
			const controller = new AbortController();
			const pending = backend.withLockAsync(update, { signal: controller.signal });
			await new Promise((resolve) => setTimeout(resolve, 200));
			controller.abort();
			await expect(pending).rejects.toMatchObject({ name: "AbortError" });
			expect(() => backend.withLock(syncUpdate)).toThrow(expect.objectContaining({ code: "ELOCKED" }));
		} finally {
			await release();
		}
		expect(update).not.toHaveBeenCalled();
		expect(syncUpdate).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(authJsonPath, "utf8"))).toEqual({
			anthropic: { type: "api_key", key: "stored" },
		});
	});

	test("aborts while waiting for a held file lock without running the mutation later", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "stored" } });
		const release = await lockfile.lock(authJsonPath, { realpath: false });
		const backend = new FileAuthStorageBackend(authJsonPath);
		const controller = new AbortController();
		const update = vi.fn(async () => ({ result: undefined, next: JSON.stringify({}) }));
		const pending = backend.withLockAsync(update, { signal: controller.signal });

		await new Promise((resolve) => setTimeout(resolve, 10));
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(update).not.toHaveBeenCalled();

		await release();
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(update).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(authJsonPath, "utf8"))).toEqual({
			anthropic: { type: "api_key", key: "stored" },
		});
	});

	test("releases a file lock acquired concurrently with cancellation before mutation", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "stored" } });
		const backend = new FileAuthStorageBackend(authJsonPath);
		const controller = new AbortController();
		const release = vi.fn(async () => {});
		vi.spyOn(lockfile, "lock").mockImplementation(async () => {
			controller.abort();
			return release;
		});
		const update = vi.fn(async () => ({ result: undefined, next: JSON.stringify({}) }));

		await expect(backend.withLockAsync(update, { signal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(update).not.toHaveBeenCalled();
		expect(release).toHaveBeenCalledTimes(1);
	});

	test("holds the file lock until a cancelled active callback settles without committing it", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "stored" } });
		const backend = new FileAuthStorageBackend(authJsonPath);
		const controller = new AbortController();
		let markStarted: (() => void) | undefined;
		let finish: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const blocked = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const pending = backend.withLockAsync(
			async () => {
				markStarted?.();
				await blocked;
				return { result: undefined, next: JSON.stringify({ openai: { type: "api_key", key: "cancelled" } }) };
			},
			{ signal: controller.signal },
		);

		await started;
		controller.abort();
		const competingMutation = vi.fn(async () => ({
			result: undefined,
			next: JSON.stringify({ google: { type: "api_key", key: "committed" } }),
		}));
		const competing = backend.withLockAsync(competingMutation);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(competingMutation).not.toHaveBeenCalled();

		finish?.();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		await competing;
		expect(competingMutation).toHaveBeenCalledTimes(1);
		expect(JSON.parse(readFileSync(authJsonPath, "utf8"))).toEqual({
			google: { type: "api_key", key: "committed" },
		});
	});

	test("cancels a signalled credential read waiting for a held file lock", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "old" } });
		const storage = AuthStorage.create(authJsonPath);
		writeAuthJson({ anthropic: { type: "api_key", key: "new-value" } });
		const release = await lockfile.lock(authJsonPath, { realpath: false });
		const lockSpy = vi.spyOn(lockfile, "lock");
		const controller = new AbortController();
		const pending = storage.read("anthropic", { signal: controller.signal });

		await new Promise((resolve) => setTimeout(resolve, 10));
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		await release();
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(lockSpy).toHaveBeenCalledTimes(1);
		await expect(storage.read("anthropic")).resolves.toEqual({ type: "api_key", key: "new-value" });
	});

	test("serializes in-memory mutations across providers", async () => {
		const storage = AuthStorage.inMemory();
		let markStarted: (() => void) | undefined;
		let finish: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const blocked = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const first = storage.modify("anthropic", async () => {
			markStarted?.();
			await blocked;
			return { type: "api_key", key: "anthropic-key" };
		});
		await started;
		const secondMutation = vi.fn(async () => ({ type: "api_key" as const, key: "openai-key" }));
		const second = storage.modify("openai", secondMutation);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(secondMutation).not.toHaveBeenCalled();

		finish?.();
		await Promise.all([first, second]);
		expect(await storage.read("anthropic")).toEqual({ type: "api_key", key: "anthropic-key" });
		expect(await storage.read("openai")).toEqual({ type: "api_key", key: "openai-key" });
	});

	test("cancels a queued in-memory mutation without running it later", async () => {
		const storage = AuthStorage.inMemory();
		let markStarted: (() => void) | undefined;
		let finish: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const blocked = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const first = storage.modify("anthropic", async () => {
			markStarted?.();
			await blocked;
			return { type: "api_key", key: "anthropic-key" };
		});
		await started;
		const controller = new AbortController();
		const secondMutation = vi.fn(async () => ({ type: "api_key" as const, key: "openai-key" }));
		const second = storage.modify("openai", secondMutation, { signal: controller.signal });

		controller.abort();
		await expect(second).rejects.toMatchObject({ name: "AbortError" });
		expect(secondMutation).not.toHaveBeenCalled();
		finish?.();
		await first;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(secondMutation).not.toHaveBeenCalled();
		expect(await storage.read("openai")).toBeUndefined();
	});

	test("preserves the stored credential after cancelling an active refresh mutation", async () => {
		const previous = {
			type: "oauth" as const,
			access: "expired",
			refresh: "refresh-token",
			expires: 0,
		};
		const storage = AuthStorage.inMemory({ oauth: previous });
		const controller = new AbortController();
		let markStarted: (() => void) | undefined;
		let finish: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const blocked = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const pending = storage.modify(
			"oauth",
			async () => {
				markStarted?.();
				await blocked;
				return { ...previous, access: "refreshed", expires: Date.now() + 60_000 };
			},
			{ signal: controller.signal },
		);

		await started;
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		const competingMutation = vi.fn(async () => ({ type: "api_key" as const, key: "other" }));
		const competing = storage.modify("other", competingMutation);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(competingMutation).not.toHaveBeenCalled();

		finish?.();
		await competing;
		expect(competingMutation).toHaveBeenCalledTimes(1);
		expect(await storage.read("oauth")).toEqual(previous);
	});

	test("translates a credential-store refresh failure and allows a later retry", async () => {
		const providerId = "oauth-provider";
		const base = AuthStorage.inMemory({
			[providerId]: {
				type: "oauth",
				access: "expired-access",
				refresh: "refresh-token",
				expires: 0,
			},
		});
		let failNextModify = true;
		const credentials: CredentialStore = {
			read: (id) => base.read(id),
			list: () => base.list(),
			modify: (id, fn) => {
				if (failNextModify) {
					failNextModify = false;
					return Promise.reject(new Error("credential store unavailable"));
				}
				return base.modify(id, fn);
			},
			delete: (id) => base.delete(id),
		};
		const provider: Provider = {
			id: providerId,
			name: "OAuth Provider",
			auth: {
				oauth: {
					name: "OAuth",
					login: async () => {
						throw new Error("not used");
					},
					refresh: async (credential) => ({
						...credential,
						access: "refreshed-access",
						expires: Date.now() + 60_000,
					}),
					toAuth: async (credential) => ({ apiKey: credential.access }),
				},
			},
			getModels: () => [],
			stream: () => {
				throw new Error("not used");
			},
			streamSimple: () => {
				throw new Error("not used");
			},
		};
		const models = createModels({ credentials });
		models.setProvider(provider);

		await expect(models.getAuth(providerId)).rejects.toMatchObject({ code: "auth" });
		await expect(models.getAuth(providerId)).resolves.toMatchObject({ auth: { apiKey: "refreshed-access" } });
	});

	test("does not overwrite malformed auth files", async () => {
		writeAuthJson({ anthropic: { type: "api_key", key: "stored" } });
		const storage = AuthStorage.create(authJsonPath);
		writeFileSync(authJsonPath, "{invalid-json", "utf8");
		await expect(storage.modify("openai", async () => ({ type: "api_key", key: "new" }))).rejects.toThrow();
		expect(readFileSync(authJsonPath, "utf8")).toBe("{invalid-json");
	});
});

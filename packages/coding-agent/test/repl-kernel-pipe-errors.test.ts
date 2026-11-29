import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureKernelPython } from "../src/core/kernel/bootstrap.js";
import { ReplKernelManager } from "../src/core/kernel/index.js";
import { KERNEL_BOOTSTRAP_TIMEOUT_MS } from "./helpers/kernel-bootstrap-timeout.js";

describe("ReplKernelManager pipe errors (real runtime)", () => {
	let python: string;

	beforeAll(async () => {
		python = await ensureKernelPython();
	}, KERNEL_BOOTSTRAP_TIMEOUT_MS);

	let dir = "";
	let manager: ReplKernelManager | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "prime-agent-repl-pipe-"));
	});

	afterEach(async () => {
		await manager?.shutdown({ snapshot: true, drainHostRequests: true });
		manager = undefined;
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
			dir = "";
		}
	});

	it("absorbs kernel pipe write errors instead of crashing the host process", async () => {
		manager = new ReplKernelManager({ python, cwd: dir });
		const first = await manager.execute("x = 1");
		expect(first.status).toBe("ok");

		const child = (manager as unknown as { child?: ChildProcess }).child;
		expect(child?.stdin).toBeDefined();
		expect(child?.stdout).toBeDefined();
		expect(child?.stderr).toBeDefined();
		// A write racing the kernel's death lands as an 'error' event on the pipe;
		// without a listener Node would crash the worker (observed in production as
		// "write EPIPE"). Read-side pipes need the same guard.
		expect(() => child?.stdin?.emit("error", new Error("write EPIPE"))).not.toThrow();
		expect(() => child?.stdout?.emit("error", new Error("read ECONNRESET"))).not.toThrow();
		expect(() => child?.stderr?.emit("error", new Error("read ECONNRESET"))).not.toThrow();

		// The kernel is still healthy: further cells keep executing and shutdown
		// (afterEach) still completes.
		const second = await manager.execute("x + 1");
		expect(second.status).toBe("ok");
		expect(second.result).toBe("2");
	}, 30_000);
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AGENT_MESSAGE_DISPLAY_MIME,
	ATTACHMENT_DISPLAY_MIME,
	createDeferred,
	DIFF_DISPLAY_MIME,
	type HostRequestHandlers,
	ReplKernelManager,
} from "../src/core/kernel/index.js";
import { HOST_REQUEST_CANCELLED } from "../src/core/kernel/shared.js";
import { useKernelPython } from "./helpers/kernel-bootstrap-timeout.js";

describe("ReplKernelManager execute (real runtime)", () => {
	const python = useKernelPython();

	let dir = "";
	let manager: ReplKernelManager | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "prime-agent-repl-execute-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await manager?.shutdown({ snapshot: true, drainHostRequests: true });
		manager = undefined;
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
			dir = "";
		}
	});

	it("streams stdout/stderr, returns results, and persists state across cells", async () => {
		manager = new ReplKernelManager({ python: python(), cwd: dir });
		const chunks: { name: string; text: string }[] = [];
		const first = await manager.execute("import sys\nx = 21\nprint('to-out')\nsys.stderr.write('to-err\\n')", {
			onStream: (chunk, name) => chunks.push({ name, text: chunk }),
		});
		expect(first.status).toBe("ok");
		expect(first.stdout).toContain("to-out");
		expect(first.stderr).toContain("to-err");
		expect(chunks.some((c) => c.name === "stdout" && c.text.includes("to-out"))).toBe(true);

		const second = await manager.execute("x * 2");
		expect(second.status).toBe("ok");
		expect(second.result).toBe("42");
	}, 30_000);

	it("reports cell errors with a clean traceback", async () => {
		manager = new ReplKernelManager({ python: python(), cwd: dir });
		const r = await manager.execute("def boom():\n    raise ValueError('nope')\nboom()");
		expect(r.status).toBe("error");
		expect(r.error?.ename).toBe("ValueError");
		expect(r.error?.evalue).toBe("nope");
		expect(r.error?.traceback.join("")).toContain("raise ValueError('nope')");
	}, 30_000);

	it("parses emitted display payloads into diffs, attachments, and sent messages", async () => {
		manager = new ReplKernelManager({ python: python(), cwd: dir });
		const code = [
			"from rlm import emit",
			`emit({${JSON.stringify(DIFF_DISPLAY_MIME)}: {"path": "/tmp/f.py", "old_str": "a", "new_str": "b", "start_line": 3}})`,
			`emit({${JSON.stringify(ATTACHMENT_DISPLAY_MIME)}: {"mime_type": "image/png", "data": "aGVsbG8=", "path": "/tmp/i.png"}})`,
			`emit({${JSON.stringify(AGENT_MESSAGE_DISPLAY_MIME)}: {"id": "m1", "message": "hi", "deliveryStatus": "delivered", "receiverRole": "parent", "target": {"activeSessionId": "a", "sessionId": "s"}}})`,
		].join("\n");
		const r = await manager.execute(code);
		expect(r.status).toBe("ok");
		expect(r.diffs).toEqual([{ path: "/tmp/f.py", oldStr: "a", newStr: "b", startLine: 3 }]);
		expect(r.attachments).toEqual([{ mimeType: "image/png", data: "aGVsbG8=", path: "/tmp/i.png" }]);
		expect(r.sentAgentMessages).toEqual([
			{
				id: "m1",
				message: "hi",
				deliveryStatus: "delivered",
				receiverRole: "parent",
				target: { activeSessionId: "a", sessionId: "s" },
			},
		]);
	}, 30_000);

	it("round-trips host requests through hostHandlers, including error replies", async () => {
		const hostHandlers: HostRequestHandlers = {
			"test.echo": async (payload) => ({ echoed: payload.value, cell: payload.cellSourceCode }),
			"test.fail": async () => {
				throw new Error("handler exploded");
			},
		};
		manager = new ReplKernelManager({ python: python(), cwd: dir, hostHandlers });

		const ok = await manager.execute(
			"import rlm\nreply = await rlm.host_request('test.echo', {'value': 7})\nreply['echoed']",
		);
		expect(ok.status).toBe("ok");
		expect(ok.result).toBe("7");

		const cellSource = await manager.execute("reply['cell']");
		expect(cellSource.status).toBe("ok");
		expect(cellSource.result).toContain("test.echo");

		const failed = await manager.execute("import rlm\nawait rlm.host_request('test.fail')");
		expect(failed.status).toBe("error");
		expect(failed.error?.ename).toBe("RuntimeError");
		expect(failed.error?.evalue).toBe("handler exploded");

		const unknown = await manager.execute("import rlm\nawait rlm.host_request('test.unknown')");
		expect(unknown.status).toBe("error");
		expect(unknown.error?.evalue).toContain('host request type "test.unknown" is not available');

		const padded = `${"# pad\n".repeat(500)}import rlm\nreply = await rlm.host_request('test.echo', {'value': 9, 'cellSourceCode': 'FAKE'})\n[len(reply['cell']), reply['cell'].endswith(' [... cell source truncated at 2048 chars ...]'), reply['cell'] == 'FAKE']`;
		const capped = await manager.execute(padded);
		expect(capped.status).toBe("ok");
		expect(capped.result).toBe("[2094, True, False]");
	}, 30_000);

	it("logs non-abort host handler failures after per-request cancel without sending a late reply", async () => {
		const failStarted = createDeferred<void>();
		const releaseFail = createDeferred<void>();
		const abortStarted = createDeferred<void>();
		const failSettled = createDeferred<void>();
		const abortSettled = createDeferred<void>();
		let cancelReason: unknown;
		const hostHandlers: HostRequestHandlers = {
			"test.late-fail": async () => {
				failStarted.resolve();
				await releaseFail.promise;
				try {
					throw new Error("background handler exploded");
				} finally {
					failSettled.resolve();
				}
			},
			"test.fail-started": async () => {
				await failStarted.promise;
				return { marker: "fail-started" };
			},
			"test.abort-clean": async (_payload, cell, requestSignal) => {
				abortStarted.resolve();
				const signal = cell?.requestSignal;
				await new Promise<void>((resolve) => {
					if (signal?.aborted) return resolve();
					signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				try {
					cancelReason = requestSignal?.reason;
					throw signal?.reason ?? new DOMException("Host request cancelled", "AbortError");
				} finally {
					abortSettled.resolve();
				}
			},
			"test.abort-started": async () => {
				await abortStarted.promise;
				return { marker: "abort-started" };
			},
		};
		manager = new ReplKernelManager({ python: python(), cwd: dir, hostHandlers });
		const internals = manager as unknown as {
			kernelStderr: string;
			inFlightHostRequests: Set<Promise<void>>;
			writeLine: (request: Record<string, unknown>) => Promise<void>;
		};
		const hostReplies: Record<string, unknown>[] = [];
		const originalWriteLine = internals.writeLine.bind(manager);
		vi.spyOn(internals, "writeLine").mockImplementation((request) => {
			if (request.type === "host_reply") hostReplies.push(request);
			return originalWriteLine(request);
		});
		try {
			const result = await manager.execute(`
import asyncio
from rlm import host_request
fail_task = asyncio.create_task(host_request("test.late-fail"))
await host_request("test.fail-started")
fail_task.cancel()
try:
    await fail_task
except asyncio.CancelledError:
    pass
abort_task = asyncio.create_task(host_request("test.abort-clean"))
await host_request("test.abort-started")
abort_task.cancel()
try:
    await abort_task
except asyncio.CancelledError:
    pass
"done"
`);
			expect(result.status, result.error?.evalue).toBe("ok");
			expect(result.result).toBe("'done'");
			await abortSettled.promise;
			expect(cancelReason).toBe(HOST_REQUEST_CANCELLED);
			releaseFail.resolve();
			await failSettled.promise;
			await Promise.all(internals.inFlightHostRequests);
			expect(hostReplies.map((frame) => frame.data)).toEqual([
				{ status: "ok", result: { marker: "fail-started" } },
				{ status: "ok", result: { marker: "abort-started" } },
			]);
			const follow = await manager.execute("21 + 21");
			expect(follow.status).toBe("ok");
			expect(follow.result).toBe("42");
			expect(internals.kernelStderr).toContain("background handler exploded");
			expect(internals.kernelStderr).not.toContain("Host request cancelled");
		} finally {
			releaseFail.resolve();
		}
	});

	it("does not give a detached request ownership of a later cell", async () => {
		manager = new ReplKernelManager({
			python: python(),
			cwd: dir,
			hostHandlers: {
				"test.owner": async (_payload, cell) => ({ owns: !!cell }),
			},
		});
		const outer = await manager.execute(`
import asyncio
from rlm import host_request
release = asyncio.Event()
async def detached():
    await release.wait()
    return await host_request("test.owner")
background = asyncio.create_task(detached())
`);
		expect(outer.status).toBe("ok");
		const later = await manager.execute(`
release.set()
print((await background)["owns"], (await host_request("test.owner"))["owns"])
`);
		expect(later.status, later.error?.evalue).toBe("ok");
		expect(later.stdout.trim()).toBe("False True");
	});

	it.each(["cell finished", "interrupt", "shutdown"])("aborts a cell-owned host call when %s", async (end) => {
		const started = createDeferred<void>();
		let reason: unknown;
		const settle = createDeferred<void>();
		manager = new ReplKernelManager({
			python: python(),
			cwd: dir,
			hostHandlers: {
				"test.block": async (_payload, cell) => {
					if (!cell) throw new Error("missing owning cell");
					cell.signal.addEventListener(
						"abort",
						() => {
							reason = cell.signal.reason;
							settle.resolve();
						},
						{ once: true },
					);
					started.resolve();
					await settle.promise;
					return { aborted: cell.signal.aborted };
				},
				"test.finish": async () => {
					await started.promise;
					return {};
				},
			},
		});
		const call = 'from rlm import host_request\nawait host_request("test.block")';
		try {
			if (end === "cell finished") {
				const finished = await manager.execute(`
import asyncio
from rlm import host_request
pending = asyncio.create_task(host_request("test.block"))
await host_request("test.finish")
`);
				expect(finished.status).toBe("ok");
				expect(reason).toMatchObject({ name: "AbortError", message: "Kernel cell ended" });
				const result = await manager.execute('print((await pending)["aborted"])');
				expect(result.stdout.trim()).toBe("True");
			} else if (end === "interrupt") {
				const controller = new AbortController();
				const execution = manager.execute(call, { signal: controller.signal });
				await started.promise;
				controller.abort();
				await execution;
				expect(reason).toMatchObject({ name: "AbortError", message: "Kernel cell interrupted" });
			} else {
				const execution = manager.execute(call);
				const rejection = execution.catch(() => undefined);
				await started.promise;
				const shutdown = manager.shutdown({ drainHostRequests: true });
				const abortedBeforeDrain = reason !== undefined;
				if (!abortedBeforeDrain) settle.resolve();
				await shutdown;
				await rejection;
				expect(abortedBeforeDrain).toBe(true);
			}
			// Check immediately after shutdown/finish; do not accept an abort that didn't reach the tool.
			expect(reason).toMatchObject({ name: "AbortError" });
		} finally {
			settle.resolve();
		}
	});

	it("spawns through rlm.spawn over the unchanged rlm.run wire type, requires a child name, and refuses a direct rlm call", async () => {
		const requestTypes: string[] = [];
		const hostHandlers: HostRequestHandlers = {
			"rlm.run": async (payload) => {
				requestTypes.push("rlm.run");
				expect(payload.prompt).toBe("child work");
				return {
					rlm_child_id: "sub-a1b2c3d4",
					name: "worker",
					session_dir: dir,
					model: "anthropic/claude-opus-4-7",
				};
			},
		};
		manager = new ReplKernelManager({ python: python(), cwd: dir, hostHandlers });

		const spawned = await manager.execute(
			"import rlm\nhandle = await rlm.spawn('child work', name='worker')\nhandle.name",
		);
		expect(spawned.status).toBe("ok");
		expect(spawned.result).toBe("'worker'");
		expect(requestTypes).toEqual(["rlm.run"]);

		const nameless = await manager.execute("await rlm.spawn('child work')");
		expect(nameless.status).toBe("error");
		expect(nameless.error?.ename).toBe("TypeError");
		expect(nameless.error?.evalue).toContain("required keyword-only argument: 'name'");
		expect(requestTypes).toEqual(["rlm.run"]);

		const called = await manager.execute("await rlm('child work')");
		expect(called.status).toBe("error");
		expect(called.error?.ename).toBe("TypeError");
		expect(called.error?.evalue).toContain("await rlm.spawn(");
	}, 30_000);

	it("dispose sends the protocol shutdown so live bash children die with the kernel", async () => {
		manager = new ReplKernelManager({ python: python(), cwd: dir });
		const r = await manager.execute("from rlm import bash\nh = bash('sleep 600')\nh.pid");
		expect(r.status).toBe("ok");
		const pid = Number(r.result);
		expect(Number.isInteger(pid)).toBe(true);
		await manager.shutdown({ snapshot: true, drainHostRequests: true });
		let alive = true;
		for (let i = 0; i < 100; i++) {
			try {
				process.kill(pid, 0);
			} catch {
				alive = false;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		expect(alive).toBe(false);
	}, 30_000);

	it("surfaces unattributed background output separately from cell stdout", async () => {
		manager = new ReplKernelManager({ python: python(), cwd: dir });
		const first = await manager.execute(
			[
				"import threading, time",
				"def late():",
				"    time.sleep(0.5)",
				"    print('SECRET-thread', flush=True)",
				"threading.Thread(target=late, daemon=True).start()",
			].join("\n"),
		);
		expect(first.status).toBe("ok");

		const second = await manager.execute("import time\ntime.sleep(1.0)\nprint('own-output')");
		expect(second.status).toBe("ok");
		expect(second.stdout).toContain("own-output");
		expect(second.stdout).not.toContain("SECRET-thread");
		expect(second.backgroundOutput ?? "").toContain("SECRET-thread");
	}, 30_000);
});

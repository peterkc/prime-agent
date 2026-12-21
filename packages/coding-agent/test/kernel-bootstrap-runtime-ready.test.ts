import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { RUNTIME_READY_CHECK } from "../src/core/kernel/bootstrap.js";
import { useKernelPython } from "./helpers/kernel-bootstrap-timeout.js";

/**
 * The ready check is the gate that decides whether a cached kernel venv can be
 * reused or must be rebuilt. These regressions execute the exact shipped check
 * string against a real runtime: it must accept the current runtime, and it must
 * reject a runtime that predates the MCP discovery surface by simulating each
 * missing method in-process.
 */
describe("kernel bootstrap runtime ready check", () => {
	const python = useKernelPython();

	it("accepts the current runtime", () => {
		const result = spawnSync(python(), ["-c", RUNTIME_READY_CHECK], {
			encoding: "utf8",
			timeout: 30_000,
		});
		expect(result.stderr, result.stderr).toBe("");
		expect(result.status).toBe(0);
	});

	it("accepts an older override runtime without HOST_REQUEST_CANCEL", () => {
		const result = spawnSync(
			python(),
			[
				"-c",
				[
					"import os, rlm.repl as _repl",
					'if hasattr(_repl, "HOST_REQUEST_CANCEL"):',
					'    delattr(_repl, "HOST_REQUEST_CANCEL")',
					'assert not hasattr(_repl, "HOST_REQUEST_CANCEL")',
					'exec(os.environ["PRIME_AGENT_TEST_READY_CHECK"])',
				].join("\n"),
			],
			{
				encoding: "utf8",
				timeout: 30_000,
				env: { ...process.env, PRIME_AGENT_TEST_READY_CHECK: RUNTIME_READY_CHECK },
			},
		);
		expect(result.stderr, result.stderr).toBe("");
		expect(result.status).toBe(0);
	});

	it("rejects a runtime missing rlm.tools", () => {
		const result = spawnSync(
			python(),
			["-c", `import os, rlm; del rlm.tools; exec(os.environ["PRIME_AGENT_TEST_READY_CHECK"])`],
			{
				encoding: "utf8",
				timeout: 30_000,
				env: { ...process.env, PRIME_AGENT_TEST_READY_CHECK: RUNTIME_READY_CHECK },
			},
		);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("AssertionError");
	});

	it.each(["list", "call"])("rejects a runtime missing the actual tools.%s method", (method) => {
		const result = spawnSync(
			python(),
			[
				"-c",
				[
					"import os, rlm",
					`delattr(type(rlm.tools), ${JSON.stringify(method)})`,
					'exec(os.environ["PRIME_AGENT_TEST_READY_CHECK"])',
				].join("; "),
			],
			{
				encoding: "utf8",
				timeout: 30_000,
				env: { ...process.env, PRIME_AGENT_TEST_READY_CHECK: RUNTIME_READY_CHECK },
			},
		);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("AssertionError");
	});

	it("rejects a runtime missing any MCP discovery method", () => {
		for (const method of ["list_plugins", "search_plugins", "list_connections", "search_tools", "describe_tool"]) {
			// Simulate an old runtime: delete one discovery method from the
			// already-imported module, then execute the exact ready check.
			const source = [
				"import os, rlm.mcp as mcp",
				`delattr(mcp, ${JSON.stringify(method)})`,
				'exec(os.environ["PRIME_AGENT_TEST_READY_CHECK"])',
			].join("; ");
			const result = spawnSync(python(), ["-c", source], {
				encoding: "utf8",
				timeout: 30_000,
				env: { ...process.env, PRIME_AGENT_TEST_READY_CHECK: RUNTIME_READY_CHECK },
			});
			expect(result.status, `a runtime without ${method} must fail the ready check`).not.toBe(0);
			expect(result.stderr).toContain("MCP discovery");
		}
	});
});

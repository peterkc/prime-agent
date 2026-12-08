import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { afterAll, inject, vi } from "vitest";

if (!process.env.PRIME_AGENT_KERNEL_VENV && !process.env.PRIME_AGENT_KERNEL_PYTHON) {
	process.env.PRIME_AGENT_KERNEL_VENV = inject("kernelVenv");
}

// A run started from a daemon session inherits that session's daemon wiring and its real agent folder.
// Drop the wiring, and give each test file its own empty agent folder. The names are literal: importing
// src/config.js here would load source modules before a test file's vi.mock calls apply.
for (const name of Object.keys(process.env)) {
	if (name.startsWith("PRIME_AGENT_INTERNAL_") || name.startsWith("RLM_")) delete process.env[name];
}
delete process.env.PRIME_AGENT_SESSION_DIR;
delete process.env.PRIME_AGENT_CODING_AGENT_SESSION_DIR; // legacy name, still read by getSessionDir()
delete process.env.PRIME_AGENT_KERNEL_OWNER_PID;
// Some tests supply their own agentDir. Keep host claude executables out of discovery in every directory.
const pathDirs = (process.env.PATH ?? "")
	.split(delimiter)
	.filter((dir) => isAbsolute(dir) && !existsSync(join(dir, "claude")));
const uvBin = inject("kernelUvBin");
if (uvBin) pathDirs.unshift(uvBin);
process.env.PATH = pathDirs.join(delimiter);
const agentDir = mkdtempSync(join(tmpdir(), "prime-agent-test-home-"));
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
// Supervisors otherwise use the live registry under ~/.prime, even with a separate agent folder.
process.env.PRIME_AGENT_INTERNAL_DAEMON_SUPERVISOR_REGISTRY_DIR = join(agentDir, "supervisor-owners");
afterAll(() => vi.dynamicImportSettled().then(() => rmSync(agentDir, { recursive: true, force: true })));

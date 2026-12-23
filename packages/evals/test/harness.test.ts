import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	ENV_AGENT_DIR,
	getAgentDir,
	getAuthPath,
	getDocsPath,
	getExamplesPath,
	getReadmePath,
	resolveLocations,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { buildSystemPrompt } from "../../coding-agent/src/core/system-prompt.ts";
import { requireEvalAuthFile } from "../src/docker.ts";
import {
	applyIsolatedEnvironment,
	createPiDocumentationEvalHarness,
	DOCUMENTATION_EVAL_TOOLS,
	excludePiDocumentation,
	resolveDocumentationVariant,
	resolveHostCredentialFile,
	resolveModelSelection,
	verifySystemPrompt,
} from "../src/harness.ts";

describe("resolveModelSelection", () => {
	it("prefers an explicit harness model", () => {
		expect(
			resolveModelSelection(
				{ provider: "anthropic", id: "claude-opus-4-6" },
				{ PI_PROVIDER: "openai-codex", PI_MODEL: "gpt-5.6-sol" },
			),
		).toEqual({ provider: "anthropic", id: "claude-opus-4-6" });
	});

	it("uses trimmed environment defaults", () => {
		expect(resolveModelSelection(undefined, { PI_PROVIDER: " openai-codex ", PI_MODEL: " gpt-5.6-sol " })).toEqual({
			provider: "openai-codex",
			id: "gpt-5.6-sol",
		});
	});

	it.each([{}, { PI_PROVIDER: "openai-codex" }, { PI_MODEL: "gpt-5.6-sol" }])(
		"rejects incomplete model selection",
		(environment) => {
			expect(() => resolveModelSelection(undefined, environment)).toThrow("Select a harness model explicitly");
		},
	);
});

describe("isolateProcessEnvironment", () => {
	it("keeps every inherited location outside the eval resolver", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-eval-locations-"));
		const home = join(root, "home");
		const agent = join(home, "agent");
		const host = join(root, "outside");
		const hostFile = join(host, "marker.json");
		const fileKeys = ["SETTINGS_FILE", "AUTH_FILE", "MODELS_FILE", "MCP_CONFIG", "KERNEL_PYTHON", "DAEMON_SOCKET"];
		const directoryKeys = [
			"HOME",
			"CODING_AGENT_SESSION_DIR",
			"PROJECT_DIR",
			"MESH_DIR",
			"SKILLS_DIR",
			"EXTENSIONS_DIR",
			"KERNEL_VENV",
		];
		try {
			mkdirSync(host);
			writeFileSync(hostFile, "{}");
			for (const key of fileKeys) vi.stubEnv(`PI_AGENT_${key}`, hostFile);
			for (const key of directoryKeys) vi.stubEnv(`PI_AGENT_${key}`, host);
			vi.stubEnv(ENV_AGENT_DIR, host);
			vi.stubEnv("PI_AGENT_NETWORK", "off");
			const restore = applyIsolatedEnvironment(home, agent);
			try {
				const locations = resolveLocations();
				const product = join(home, ".pi-agent");
				expect(locations).toMatchObject({
					agent: { path: agent },
					product: { path: product },
					sessionRoot: { path: join(product, "sessions") },
					kernelVenv: { path: join(product, "kernel-venv") },
					kernelPython: { source: "default" },
					daemonSocket: { source: "default" },
					project: { source: "default" },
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
				for (const key of [...fileKeys, ...directoryKeys]) expect(process.env[`PI_AGENT_${key}`]).toBeUndefined();
				expect(process.env.PI_AGENT_NETWORK).toBe("off");
			} finally {
				restore();
			}
			for (const key of fileKeys) expect(process.env[`PI_AGENT_${key}`]).toBe(hostFile);
			for (const key of directoryKeys) expect(process.env[`PI_AGENT_${key}`]).toBe(host);
			expect(getAgentDir()).toBe(host);
			expect(readFileSync(hostFile, "utf8")).toBe("{}");
		} finally {
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("removes runner metadata and restores the process environment", () => {
		vi.stubEnv("PI_EVAL_VARIANT", "with_docs");
		vi.stubEnv("PI_EVAL_ARTIFACT_DIR", "/tmp/artifacts");
		const oldHome = process.env.HOME;
		try {
			const restore = applyIsolatedEnvironment("/tmp/eval-home", "/tmp/eval-agent");
			try {
				expect(homedir()).toBe("/tmp/eval-home");
				expect(process.env[ENV_AGENT_DIR]).toBe("/tmp/eval-agent");
				expect(process.env.PI_EVAL_VARIANT).toBeUndefined();
				expect(process.env.PI_EVAL_ARTIFACT_DIR).toBeUndefined();
			} finally {
				restore();
			}
			expect(process.env.HOME).toBe(oldHome);
			expect(process.env.PI_EVAL_VARIANT).toBe("with_docs");
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("host credential isolation", () => {
	it("checks the selected Docker eval auth file rather than the shared default", () => {
		const agent = mkdtempSync(join(tmpdir(), "pi-docker-eval-auth-"));
		const selected = join(agent, "chosen.json");
		try {
			vi.stubEnv(ENV_AGENT_DIR, agent);
			vi.stubEnv("PI_AGENT_AUTH_FILE", selected);
			writeFileSync(join(agent, "auth.json"), '{"fixture":"default"}');
			writeFileSync(selected, '{"fixture":"selected"}');
			expect(requireEvalAuthFile("fixture")).toBe(selected);
			rmSync(selected);
			expect(() => requireEvalAuthFile("fixture")).toThrow(`Eval authentication file does not exist: ${selected}`);
		} finally {
			vi.unstubAllEnvs();
			rmSync(agent, { recursive: true, force: true });
		}
	});

	it.each(["container copy", "host override"] as const)("handles the %s before the sandbox boundary", async (mode) => {
		const root = mkdtempSync(join(tmpdir(), "pi-eval-credentials-"));
		const home = join(root, "home");
		const source = join(root, "source");
		const temporary = join(root, "tmp");
		const bootstrap = join(temporary, "pi-eval-host-agent");
		const isolated = join(root, "session-agent");
		const synthetic = JSON.stringify({ synthetic: "not-a-real-credential" });
		const alternate = join(source, "alternate-auth.json");
		try {
			for (const directory of [home, source, temporary, bootstrap, isolated])
				mkdirSync(directory, { recursive: true });
			writeFileSync(join(source, "auth.json"), synthetic);
			writeFileSync(join(bootstrap, "auth.json"), synthetic);
			writeFileSync(alternate, synthetic);
			vi.stubEnv("HOME", home);
			vi.stubEnv("TMPDIR", temporary);
			vi.stubEnv(ENV_AGENT_DIR, mode === "container copy" ? bootstrap : source);
			vi.stubEnv("PI_AGENT_AUTH_FILE", mode === "host override" ? alternate : undefined);
			vi.stubEnv("PI_EVAL_CONTAINER", mode === "container copy" ? "1" : undefined);
			vi.stubEnv("PI_EVAL_SANDBOX_UID", "65532");
			vi.stubEnv("PI_EVAL_SANDBOX_GID", "65532");
			const credentials = resolveHostCredentialFile();
			expect(credentials.authPath).toBe(mode === "container copy" ? join(bootstrap, "auth.json") : alternate);
			expect(existsSync(credentials.authPath)).toBe(true);
			const restore = applyIsolatedEnvironment(home, isolated);
			try {
				expect(getAgentDir()).toBe(isolated);
				expect(getAuthPath()).toBe(join(isolated, "auth.json"));
				const child = spawnSync(
					process.execPath,
					[
						"--input-type=module",
						"-e",
						`
import { getAgentDir } from ${JSON.stringify(new URL("../../coding-agent/src/config.ts", import.meta.url).href)};
process.stdout.write(getAgentDir());
`,
					],
					{ env: process.env, encoding: "utf8" },
				);
				expect(child.status).toBe(0);
				expect(child.stdout).toBe(isolated);
				await credentials.removeBootstrapCopy();
				// This is the point where runPiCodingAgent can enter its tool sandbox.
				expect(existsSync(credentials.authPath)).toBe(mode === "host override");
				expect(readFileSync(join(source, "auth.json"), "utf8")).toBe(synthetic);
				expect(existsSync(join(isolated, "auth.json"))).toBe(false);
			} finally {
				restore();
			}
		} finally {
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each(["wrong folder", "missing sandbox IDs", "explicit auth override"])(
		"refuses container settings with %s before removing anything",
		(mode) => {
			const root = mkdtempSync(join(tmpdir(), "pi-eval-invalid-credentials-"));
			try {
				const bootstrap = join(root, "pi-eval-host-agent");
				mkdirSync(bootstrap);
				const authPath = join(bootstrap, "auth.json");
				writeFileSync(authPath, "synthetic source");
				vi.stubEnv("HOME", root);
				vi.stubEnv("TMPDIR", mode === "wrong folder" ? join(root, "other") : root);
				vi.stubEnv(ENV_AGENT_DIR, bootstrap);
				vi.stubEnv("PI_EVAL_CONTAINER", "1");
				vi.stubEnv("PI_EVAL_SANDBOX_UID", mode === "missing sandbox IDs" ? undefined : "65532");
				vi.stubEnv("PI_EVAL_SANDBOX_GID", mode === "missing sandbox IDs" ? undefined : "65532");
				vi.stubEnv(
					"PI_AGENT_AUTH_FILE",
					mode === "explicit auth override" ? join(root, "outside.json") : undefined,
				);
				expect(() => resolveHostCredentialFile()).toThrow("entrypoint bootstrap copy and sandbox IDs");
				expect(readFileSync(authPath, "utf8")).toBe("synthetic source");
			} finally {
				vi.unstubAllEnvs();
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
});

describe("documentation variant", () => {
	it.each(["without_docs", "with_docs"] as const)("accepts %s", (variant) => {
		expect(resolveDocumentationVariant(variant)).toBe(variant);
	});

	it.each([undefined, "", "other"])("rejects invalid variant %s", (variant) => {
		expect(() => resolveDocumentationVariant(variant)).toThrow("PI_EVAL_VARIANT");
	});

	it("strips only the documentation routing section from the default Pi prompt", () => {
		const prompt = buildSystemPrompt({
			cwd: "/workspace",
			selectedTools: [...DOCUMENTATION_EVAL_TOOLS],
		});
		expect(prompt).toContain("\n<docs>\nPi documentation (read only");
		expect(prompt).toContain("\n<rules>\n");
		expect(prompt).toContain("\n<cwd>\n/workspace\n</cwd>");
		expect(prompt).toContain("docs/models.md");

		const stripped = excludePiDocumentation(prompt);
		expect(stripped).toContain("\n<rules>\n");
		expect(stripped).toContain("\n<cwd>\n/workspace\n</cwd>");
		expect(stripped).not.toContain("<docs>");
		expect(stripped).not.toContain("Pi documentation");
		expect(stripped).not.toContain("docs/models.md");
		expect(stripped).not.toContain(getReadmePath());
		expect(stripped).not.toContain(getDocsPath());
		expect(stripped).not.toContain(getExamplesPath());
	});

	it("verifies the prompt that was sent", () => {
		const prompt = buildSystemPrompt({
			cwd: "/workspace",
			selectedTools: [...DOCUMENTATION_EVAL_TOOLS],
		});
		const stripped = excludePiDocumentation(prompt);

		expect(verifySystemPrompt(stripped, { name: "without_docs", expectedPiDocumentation: false })).toBe(stripped);
		expect(() => verifySystemPrompt(prompt, { name: "without_docs", expectedPiDocumentation: false })).toThrow(
			"does not match",
		);
	});

	it("fails closed when prompt markers are missing", () => {
		expect(() => excludePiDocumentation("Instructions")).toThrow("no Pi documentation section");
		expect(() => excludePiDocumentation("\n<docs>\nPi documentation\n</docs>")).toThrow(
			"no working-directory section",
		);
	});

	it("rejects documentation harnesses outside the container sandbox", () => {
		expect(() => createPiDocumentationEvalHarness()).toThrow("isolated container sandbox");
	});
});

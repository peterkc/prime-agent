import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, onTestFinished } from "vitest";
import { AgentSessionRuntime, createAgentSessionServices } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { virtualStorage } from "./fixtures/host-storage-backend.ts";
import { TestInputController } from "./suite/input-controller-host.ts";
import { userMsg } from "./utilities.ts";

async function host(explicit: boolean) {
	const cwd = mkdtempSync(join(tmpdir(), "sdk-hooks-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	const agentDir = join(cwd, "agent");
	mkdirSync(agentDir);
	const faux = registerFauxProvider();
	onTestFinished(() => faux.unregister());
	faux.setResponses([fauxAssistantMessage("received")]);
	const model = faux.getModel();
	const credentials = AuthStorage.inMemory();
	await credentials.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(agentDir, "models.json") });
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [model] });
	const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime });
	const { backend, files } = virtualStorage();
	const inputController = new TestInputController();
	const dir = explicit
		? join(cwd, "custom")
		: join(process.env.PI_AGENT_HOME!, "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
	const sessionManager = explicit ? SessionManager.create(cwd, dir, { storage: backend }) : undefined;
	const { session } = await createAgentSession({
		...services,
		sessionManager,
		model,
		storage: backend,
		inputController,
	});
	onTestFinished(() => session.dispose());
	return { cwd, dir, services, session, sessionManager, inputController, backend, files };
}

describe("SDK host hooks", () => {
	it.each([true, false])("admits and persists the first prompt with an explicit manager: %s", async (explicit) => {
		const { dir, session, sessionManager, inputController, backend } = await host(explicit);
		if (explicit) expect(session.sessionManager).toBe(sessionManager);
		expect(session.sessionManager.getSessionDir()).toBe(dir);
		expect(existsSync(dir)).toBe(false);
		await session.prompt("host prompt");
		expect(inputController.admissions).toMatchObject([{ type: "user", text: "host prompt" }]);
		const entries = backend.read(session.sessionFile!);
		expect(entries?.slice(1)).toEqual(session.sessionManager.getEntries());
		expect(entries).toContainEqual(
			expect.objectContaining({ type: "message", message: expect.objectContaining({ role: "user" }) }),
		);
		expect(existsSync(dir)).toBe(false);
	});

	it("refuses a manager bound to a different backend", async () => {
		const { sessionManager, services } = await host(true);
		await expect(
			createAgentSession({ ...services, sessionManager, storage: virtualStorage().backend }),
		).rejects.toThrow("supplied storage backend");
	});

	it.each(["new", "switch", "fork", "import"])("refuses %s without writing", async (op) => {
		const { cwd, dir, session, services, files } = await host(true);
		const runtime = new AgentSessionRuntime(session, services, async () => {
			throw new Error("unexpected replacement");
		});
		const id = session.sessionManager.appendMessage(userMsg("before"));
		const path = join(cwd, "source.jsonl");
		writeFileSync(path, `${JSON.stringify(session.sessionManager.getHeader())}\n`);
		const listing = readdirSync(cwd, { recursive: true }).sort();
		const original = readFileSync(path);
		const stored = new Map(files);
		const replacement =
			op === "new"
				? runtime.newSession()
				: op === "switch"
					? runtime.switchSession(path)
					: op === "fork"
						? runtime.fork(id, { position: "at" })
						: runtime.importFromJsonl(path);
		await expect(replacement).rejects.toThrow("Cannot replace a session using host storage");
		expect(readdirSync(cwd, { recursive: true }).sort()).toEqual(listing);
		expect(existsSync(dir)).toBe(false);
		expect(readFileSync(path)).toEqual(original);
		expect(files).toEqual(stored);
	});
});

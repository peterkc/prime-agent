import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	dmDurable,
	dmStream,
	mintCreds,
	newIdentity,
	type SpaceAuth,
	serverConfig,
	setupSpaceStreams,
	standaloneConnectOpts,
	stripSpaceAuth,
} from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";

const execute = promisify(execFile);
export const cliEntry = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

export async function runCli(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }) {
	const call = execute(process.execPath, [cliEntry, ...args], options);
	call.child.stdin?.end();
	return (await call).stdout;
}

export function writeLocalModel(
	agent: string,
	baseUrl: string,
	models: readonly { readonly id: string; readonly reasoning?: boolean }[],
	settings: { readonly agentMessageTransport?: "native"; readonly cacheWarming?: "off"; readonly apiKey?: string },
) {
	writeFileSync(
		join(agent, "models.json"),
		JSON.stringify({
			providers: { local: { baseUrl, api: "openai-completions", apiKey: settings.apiKey ?? "faux-key", models } },
		}),
	);
	writeFileSync(
		join(agent, "settings.json"),
		JSON.stringify({
			defaultProvider: "local",
			defaultModel: "echo",
			agentMessageTransport: settings.agentMessageTransport,
			retry: { enabled: false, provider: { maxRetries: 0 } },
			cacheWarming: settings.cacheWarming,
		}),
	);
}

export function writeMeshConfig(mesh: string, auth: SpaceAuth, server: string) {
	writeFileSync(join(mesh, "mesh.json"), JSON.stringify({ space: auth.space, server }));
	writeFileSync(join(mesh, "signer.json"), JSON.stringify(stripSpaceAuth(auth)), { mode: 0o600 });
}

// Emit the worker seam in the same scope as its caller's DaemonInput import.
export function observeCotalAdmission(notify: string) {
	return `const admit = DaemonInput.prototype.admitCotal;
  DaemonInput.prototype.admitCotal = function (...args) {
    const pending = admit.apply(this, args);
    ${notify}
    return pending;
  };`;
}

export async function reserveLoopback() {
	const server = createServer();
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string" || address.port === 0 || address.port === 4222)
			throw new Error("Test must use an isolated non-default loopback port");
		return address.port;
	} finally {
		if (server.listening)
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}

async function waitForBroker(process: ChildProcess) {
	if (!process.stderr) throw new Error("Broker log is required for readiness");
	const lines = createInterface({ input: process.stderr });
	try {
		for await (const line of lines) {
			if (line.includes("Server is ready")) return;
			if (line.includes("[FTL]")) throw new Error(line);
		}
		throw new Error("Broker exited before readiness");
	} finally {
		lines.close();
		process.stderr.resume();
	}
}

export async function startBroker(
	root: string,
	auth: SpaceAuth,
	port: number,
	cleanups: (() => void | Promise<void>)[],
) {
	// Resolve from the CLI that declares the optional platform broker.
	const cliPackage = createRequire(import.meta.resolve("@cotal-ai/cli"));
	const pkg = `@eplightning/nats-server-${process.platform}-${process.arch}`;
	const binary = join(
		dirname(cliPackage.resolve(pkg)),
		"bin",
		process.platform === "win32" ? "nats-server.exe" : "nats-server",
	);
	const config = join(root, "nats.conf");
	writeFileSync(
		config,
		serverConfig(auth, [auth], {
			host: "127.0.0.1",
			port,
			storeDir: join(root, "store"),
			transport: { kind: "plaintext" },
		}),
		{ mode: 0o600 },
	);
	const broker = spawn(binary, ["-c", config], { stdio: ["ignore", "ignore", "pipe"] });
	const exited = once(broker, "close");
	let stopping = false;
	const failed = Promise.withResolvers<never>();
	void once(broker, "exit").then(([code, signal]) => {
		if (!stopping) failed.reject(new Error(`Disposable broker exited: ${signal ?? `code ${code}`}`));
	}, failed.reject);
	void failed.promise.catch(() => {});
	async function stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
		stopping = true;
		if (broker.exitCode === null && broker.signalCode === null) broker.kill(signal);
		return exited;
	}
	cleanups.splice(1, 0, async () => {
		await stop();
	});
	const ready = performance.now();
	void exited.catch(() => {});
	await Promise.race([waitForBroker(broker), failed.promise]);
	console.info("disposable broker ready", { port, ms: Math.round(performance.now() - ready) });
	return { stop, failed: failed.promise };
}

export async function bootstrapBroker(server: string, auth: SpaceAuth) {
	await setupSpaceStreams({
		servers: server,
		space: auth.space,
		creds: await mintCreds(auth, newIdentity(), "provisioner"),
	});
}

export async function brokerInbox(server: string, auth: SpaceAuth, identity: string, lifecycleUid: string) {
	const creds = await mintCreds(auth, newIdentity(), "provisioner");
	const nc = await connect({ servers: server, ...standaloneConnectOpts({ creds, tls: false }) });
	try {
		const manager = await jetstreamManager(nc);
		return await manager.consumers.info(dmStream(auth.space), dmDurable("local", identity, lifecycleUid));
	} finally {
		await nc.close();
	}
}

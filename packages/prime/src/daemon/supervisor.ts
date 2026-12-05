import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import {
	type Command,
	DaemonError,
	type Descriptor,
	decodeCommand,
	failure,
	greeting,
	type Reply,
	socketPath,
	type WorkerCommand,
} from "./protocol.ts";
import { writeAtomic } from "./storage.ts";

class RootWorker {
	readonly child = fork(new URL("./worker.js", import.meta.url), [], {
		stdio: ["ignore", "ignore", "inherit", "ipc"],
		execArgv: [],
	});
	readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	readonly exited: Promise<void>;
	constructor(onExit: () => void) {
		this.child.on("message", (reply: Reply) => {
			const waiter = this.pending.get(reply.id);
			if (!waiter) return;
			this.pending.delete(reply.id);
			if (reply.success) waiter.resolve(reply.data);
			else waiter.reject(new DaemonError(reply.code, reply.error));
		});
		this.exited = new Promise((done) => {
			// After an explicit IPC disconnect Node can emit exit without close (there are no stdio pipes to drain).
			this.child.once("exit", () => {
				onExit();
				for (const waiter of this.pending.values())
					waiter.reject(new DaemonError("command_result_uncertain", "Worker exited after dispatch"));
				this.pending.clear();
				done();
			});
		});
		this.child.on("error", (error) => {
			for (const waiter of this.pending.values())
				waiter.reject(new DaemonError("command_result_uncertain", error.message));
			this.pending.clear();
		});
	}
	send(command: WorkerCommand): Promise<unknown> {
		if (!this.child.connected) throw new DaemonError("command_not_dispatched", "Worker is disconnected");
		return new Promise((resolve, reject) => {
			const id = randomUUID();
			this.pending.set(id, { resolve, reject });
			this.child.send({ id, command }, (error) => {
				if (error && this.pending.delete(id)) reject(new DaemonError("command_result_uncertain", error.message));
			});
		});
	}
	async close() {
		try {
			await this.send({ type: "close" });
		} finally {
			if (this.child.connected) this.child.disconnect();
			await this.exited;
		}
	}
}
interface Root {
	descriptor: Descriptor;
	worker?: RootWorker;
	opening?: Promise<RootWorker>;
	closing?: boolean;
	lastError?: string;
}
export async function supervise() {
	const path = socketPath(),
		dir = dirname(path),
		roster = join(dir, "roster.json");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error("Unsafe daemon socket directory");
	chmodSync(dir, 0o700);
	const release = await lockfile.lock(path, { realpath: false, retries: 0, stale: 5000, update: 1000 });
	const roots = new Map<string, Root>();
	const clients = new Set<Socket>();
	let stopping = false;
	const transportSetting: unknown = SettingsManager.create(process.cwd(), getAgentDir(), {
		projectTrusted: false,
	}).getGlobalSettings();
	const transport =
		transportSetting &&
		typeof transportSetting === "object" &&
		"agentMessageTransport" in transportSetting &&
		transportSetting.agentMessageTransport === "native"
			? "native"
			: "cotal";
	const persist = () => writeAtomic(roster, JSON.stringify(Array.from(roots.values(), (r) => r.descriptor)));
	const summary = (r: Root) => ({
		...r.descriptor,
		state: r.closing ? "stopping" : r.opening ? "starting" : r.worker ? "running" : "stopped",
		workerPid: r.worker?.child.pid,
		error: r.lastError,
	});
	function open(root: Root, create: boolean): Promise<RootWorker> {
		if (root.opening) return root.opening;
		if (root.worker) return Promise.resolve(root.worker);
		const worker = new RootWorker(() => {
			if (root.worker === worker) root.worker = undefined;
		});
		root.worker = worker;
		root.opening = (async () => {
			try {
				await worker.send({ type: "open", descriptor: root.descriptor, create, transport });
				root.lastError = undefined;
				return worker;
			} catch (error) {
				root.lastError = String(error);
				if (worker.child.connected) worker.child.disconnect();
				await worker.exited;
				throw error;
			} finally {
				root.opening = undefined;
			}
		})();
		return root.opening;
	}
	async function close(root: Root) {
		root.closing = true;
		try {
			const w = root.opening ? await root.opening : root.worker;
			if (w) await w.close();
		} finally {
			root.closing = false;
		}
	}
	async function dispatch(command: Command): Promise<unknown> {
		if (stopping) throw new DaemonError("command_not_dispatched", "Supervisor is shutting down");
		if (command.type === "list") return { pid: process.pid, sessions: Array.from(roots.values(), summary) };
		if (command.type === "shutdown") {
			stopping = true;
			await Promise.all(Array.from(roots.values(), close));
			return { stopped: true };
		}
		if (command.type === "create") {
			const id = randomUUID(),
				cwd = resolve(command.cwd);
			const path = command.sessionPath
				? resolve(cwd, command.sessionPath)
				: join(
						getAgentDir(),
						"sessions",
						`--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
						`${id}.jsonl`,
					);
			const root: Root = {
				descriptor: { activeSessionId: id, cwd, sessionPath: path, name: command.name, model: command.model },
			};
			roots.set(id, root);
			let worker: RootWorker;
			try {
				worker = await open(root, !command.sessionPath);
				persist();
			} catch (error) {
				roots.delete(id);
				if (root.worker) await close(root);
				throw error;
			}
			if (command.message) await worker.send({ type: "prompt", activeSessionId: id, message: command.message });
			return summary(root);
		}
		const root = roots.get(command.activeSessionId);
		if (!root || root.closing) throw new DaemonError("command_not_dispatched", "Session is not available");
		if (command.type === "kill") {
			await close(root);
			roots.delete(command.activeSessionId);
			persist();
			return { closed: true };
		}
		if (command.type === "restart") await close(root);
		const worker = await open(root, false);
		if (command.type === "restart") return summary(root);
		return worker.send(command.type === "prompt" ? command : { type: command.type });
	}
	let stop!: () => void;
	const stopped = new Promise<void>((resolve) => {
		stop = resolve;
	});
	const server = createServer((socket) => {
		clients.add(socket);
		socket.on("close", () => clients.delete(socket));
		socket.on("error", () => socket.destroy());
		socket.write(`${JSON.stringify(greeting)}\n`);
		const lines = createInterface({ input: socket, crlfDelay: Infinity });
		lines.on("line", async (line) => {
			let id = "invalid";
			let shutdown = false;
			let reply: Reply;
			try {
				const frame: unknown = JSON.parse(line);
				if (typeof frame === "object" && frame !== null && "id" in frame && typeof frame.id === "string")
					id = frame.id;
				const { command } = decodeCommand(frame);
				shutdown = command.type === "shutdown" && !stopping;
				const data = await dispatch(command);
				reply = { id, success: true, data };
			} catch (error) {
				reply = failure(id, error);
			}
			if (shutdown) {
				socket.end(`${JSON.stringify(reply)}\n`, stop);
				if (socket.destroyed) stop();
			} else if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
		});
	});
	try {
		if (existsSync(path)) {
			if (!lstatSync(path).isSocket()) throw new Error("Daemon path is not a socket");
			const probe = createConnection(path);
			try {
				await once(probe, "connect");
				throw new Error("Daemon socket already in use");
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "ECONNREFUSED")) throw error;
			} finally {
				probe.destroy();
			}
			unlinkSync(path);
		}
		if (existsSync(roster)) {
			const descriptors: Descriptor[] = JSON.parse(readFileSync(roster, "utf8"));
			for (const descriptor of descriptors) roots.set(descriptor.activeSessionId, { descriptor });
		}
		for (const root of roots.values()) {
			try {
				await open(root, false);
			} catch {
				/* The roster holds the error; reopen on request. */
			}
		}
		server.listen(path);
		await once(server, "listening");
		chmodSync(path, 0o600);
		process.send?.({ ready: true, pid: process.pid });
		process.once("SIGTERM", stop);
		await stopped;
	} finally {
		stopping = true;
		process.off("SIGTERM", stop);
		for (const socket of clients) socket.destroy();
		if (server.listening) await new Promise<void>((done) => server.close(() => done()));
		try {
			await Promise.allSettled(Array.from(roots.values(), close));
		} finally {
			await release();
		}
	}
}
if (import.meta.main) {
	try {
		await supervise();
	} catch (error) {
		process.send?.({ error: String(error) });
		console.error(error);
		process.exitCode = 1;
	} finally {
		if (process.connected) process.disconnect();
	}
}

// The MCP Events rows of attach.test.ts: a scripted model, and a stdio MCP server whose traffic the test
// sees and holds. The server is the test's own answers, a small built-in service watcher, or a given
// server entry run against stub `launchctl` and `ps` commands.

import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { whileWorkersLive } from "./wire.ts";

export const SERVICE = "service";
export const WATCH_TOOL = "watch_mcp_event";

/** Sends each client line to the test, and forwards it, answers it or exits as the test says. */
const WIRE = `
import { spawn } from "node:child_process";
import { request } from "node:http";
import { createInterface } from "node:readline";
const [url, entry] = process.argv.slice(2);
const child = entry ? spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "inherit"] }) : undefined;
const ask = async (from, message) =>
	(await fetch(url, { method: "POST", body: JSON.stringify({ from, pid: process.pid, message }) })).json();
// Left open: the test fails its waits when it closes without a "bye", so this process or its service died.
request(url, { method: "POST" }).on("error", () => {}).end(JSON.stringify({ from: "alive", pid: process.pid }));
let leaving = false;
// A notification, such as a cancel, reaches the test before the "bye" does.
let notified = Promise.resolve();
const leave = (code) => {
	leaving = true;
	return notified.then(() => ask("bye")).finally(() => process.exit(code));
};
// SIGTERM is how the client ends the process group.
process.on("SIGTERM", () => leave(143));
child?.on("exit", (_code, signal) => {
	if (!leaving && signal !== "SIGTERM") process.exit(1);
});
createInterface({ input: process.stdin }).on("line", async (line) => {
	const message = JSON.parse(line);
	const asked = ask("client", message);
	if (message.id === undefined) notified = asked.catch(() => {});
	const answer = await asked;
	if (answer.exit !== undefined) {
		process.stderr.write(answer.exit);
		return leave(1);
	}
	if (answer.reply) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer.reply }) + "\\n");
	else child?.stdin.write(line + "\\n");
});
// One at a time, so replies reach the client in the order the server wrote them.
let replies = Promise.resolve();
if (child) createInterface({ input: child.stdout }).on("line", (line) => {
	replies = replies.then(async () => {
		await ask("server", JSON.parse(line));
		process.stdout.write(line + "\\n");
	});
});
process.stdin.on("end", () => leave(0));
`;

/** The built-in watcher of the state file, with the contract of the service-watch server. */
const SERVER = `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const types = ["launchd.state_changed", "process.exited"].map((name) => ({ name, delivery: ["poll"] }));
createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) return;
	const complete = (result) => send({ id, result: { resultType: "complete", ...result } });
	const fail = (code) => send({ id, error: { code, message: "No such target" } });
	if (method === "server/discover")
		return complete({ supportedVersions: ["2026-07-28"], capabilities: { extensions: { "io.modelcontextprotocol/events": {} } } });
	if (method === "events/list") return complete({ events: types });
	if (method !== "events/poll") return fail(-32601);
	const state = JSON.parse(readFileSync(process.env.EVENTS_STATE, "utf8"));
	const { label, pid } = params.arguments;
	if (label !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) return fail(-32602);
	const now = label === undefined ? (state.processes[pid] ?? null) : (state.labels[label] ?? null);
	if (now === "exit") process.exit(1);
	const seen = params.cursor ? JSON.parse(params.cursor) : undefined;
	if (seen === undefined && now === null) return fail(-32023);
	if (seen !== undefined && label === undefined && seen.now === null) return fail(-32023);
	const changed = seen !== undefined && seen.now !== now;
	const data = label === undefined ? { pid } : { label, state: now ?? "not loaded" };
	const events = changed
		? [{ eventId: "e" + Date.now(), name: params.name, timestamp: new Date().toISOString(), data }]
		: [];
	complete({ events, cursor: JSON.stringify({ now }), truncated: false, hasMore: false, nextPollMs: 0 });
});
`;

const LAUNCHCTL = `
require("node:fs").appendFileSync(process.env.EVENTS_STATE + ".launchctl", process.argv[3] + "\\n");
const state = JSON.parse(require("node:fs").readFileSync(process.env.EVENTS_STATE, "utf8"));
const value = state.labels[process.argv[3].split("/").at(-1)];
if (value === undefined) process.exit(113);
process.stdout.write("fixture = {\\n\\tstate = " + value + "\\n}\\n");
`;

const PS = `
const state = JSON.parse(require("node:fs").readFileSync(process.env.EVENTS_STATE, "utf8"));
const value = state.processes[process.argv.at(-1)];
if (value === undefined) process.exit(1);
process.stdout.write(value + "\\n");
`;

type Guard = <T>(pending: Promise<T>, label: string) => Promise<T>;

function queue<T>(guard: Guard, label: string) {
	const items: T[] = [];
	const waiting: ((item: T) => void)[] = [];
	return {
		items,
		push(item: T) {
			const waiter = waiting.shift();
			if (waiter) waiter(item);
			else items.push(item);
		},
		next(): Promise<T> {
			const item = items.shift();
			return item === undefined
				? guard(new Promise<T>((resolve) => waiting.push(resolve)), label)
				: Promise.resolve(item);
		},
	};
}

interface Message {
	role: string;
	content: string | { type: string; text?: string }[];
}

/** One held model request. */
export interface ModelRequest {
	role: string;
	/** Text of the last message. */
	text: string;
	tools: string[];
	say(text?: string): void;
	call(input: Record<string, unknown>, promptTokens?: number): void;
}

/** One held `events/poll` request. */
export interface PollRequest {
	/** Process ID of the relay that holds it, and the request's ID there. */
	pid: number;
	id: number;
	cursor: unknown;
	arguments: Record<string, unknown>;
	/** Let the server answer it. */
	forward(): void;
	reply(result?: Record<string, unknown>): void;
	/** End the server process, writing `stderr` first. */
	exit(stderr?: string): void;
}

interface Wire {
	/** "alive" and "bye" are the relay's own, and carry no message. */
	from: "client" | "server" | "alive" | "bye";
	pid: number;
	message: {
		id?: number;
		method?: string;
		params?: { cursor?: unknown; arguments?: Record<string, unknown>; requestId?: number };
		result?: { cursor?: unknown; events?: unknown[] };
		error?: { code: number };
	};
}

export function eventsRig(options: {
	server: "test" | "built-in" | string;
	compaction?: true;
	/** Register the server from an extension, whose `/fixture-replace-server` registers it anew. */
	registered?: true;
}) {
	let workers: ReadonlyMap<number, ChildProcess> = new Map();
	/** Rejected when a relay ends without having said it would. */
	const died = Promise.withResolvers<never>();
	died.promise.catch(() => {});
	/** Relays that are meant to end. */
	const left = new Set<number>();
	/** Resolved by each relay's "bye". */
	const departures = new Map<number, PromiseWithResolvers<void>>();
	const departure = (pid: number) => {
		const found = departures.get(pid) ?? Promise.withResolvers<void>();
		departures.set(pid, found);
		return found;
	};
	/** Once resolved, `agent_settled` handlers are answered as they arrive. */
	const release = Promise.withResolvers<void>();
	/** A wait that fails when a worker or a server it depends on is gone; rows run without a time limit. */
	const guard: Guard = async (pending, label) => {
		const live = [...workers.values()].filter((worker) => worker.exitCode === null && worker.signalCode === null);
		if (workers.size > 0 && live.length === 0) throw new Error(`${label}: no worker is running`);
		return Promise.race([died.promise, whileWorkersLive(pending, label, ...live)]);
	};
	const requests = queue<ModelRequest>(guard, "model request");
	const polls = queue<PollRequest>(guard, "events/poll request");
	/** Process IDs of the servers a client has asked to discover. */
	const discoveries = queue<number>(guard, "server/discover");
	/** Server replies that carry occurrences. */
	const reported = queue<true>(guard, "occurrence reply");
	const reloaded = queue<true>(guard, "reloaded session");
	/** `agent_settled` handlers that wait to be released. */
	const settled = queue<() => void>(guard, "held agent_settled handler");
	const wire: Wire[] = [];
	let statePath = "";
	let state = {
		labels: { "com.example.a": "running", "com.example.b": "running" } as Record<string, string>,
		processes: { "4242": "Fri Dec 25 10:00:00 2026", "4243": "Fri Dec 25 10:00:00 2026" } as Record<string, string>,
	};
	let auto = false;
	let calls = 0;
	const conversations: string[][] = [];

	function write() {
		writeFileSync(statePath, JSON.stringify(state));
	}

	function stream(response: ServerResponse, delta: object, finish: string, promptTokens = 1) {
		response.setHeader("content-type", "text/event-stream");
		const chunk = {
			id: "local",
			object: "chat.completion.chunk",
			model: "echo",
			choices: [{ index: 0, delta, finish_reason: finish }],
			usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1 },
		};
		response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
	}

	function model(
		payload: { messages: Message[]; tools?: { function: { name: string } }[] },
		response: ServerResponse,
	) {
		const last = payload.messages.at(-1)!;
		const textOf = ({ content }: Message) =>
			typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
		const text = textOf(last);
		conversations.push(payload.messages.map(textOf));
		const request: ModelRequest = {
			role: last.role,
			text,
			tools: (payload.tools ?? []).map((tool) => tool.function.name),
			say: (answer = "ok") => stream(response, { content: answer }, "stop"),
			call: (input, promptTokens) => {
				const call = {
					index: 0,
					id: `call-${++calls}`,
					type: "function",
					function: { name: WATCH_TOOL, arguments: JSON.stringify(input) },
				};
				stream(response, { tool_calls: [call] }, "tool_calls", promptTokens);
			},
		};
		if (auto || text === "saved") request.say();
		else requests.push(request);
	}

	function serveWire(body: Wire, response: ServerResponse) {
		if (body.from === "alive") {
			response.on("close", () => {
				if (!left.has(body.pid)) died.reject(new Error(`relay ${body.pid} or its service ended unexpectedly`));
			});
			return;
		}
		if (body.from === "bye") {
			left.add(body.pid);
			departure(body.pid).resolve();
			response.end("{}");
			return;
		}
		wire.push(body);
		if (body.message.method === "server/discover") discoveries.push(body.pid);
		const answer = (value: object) => response.end(JSON.stringify(value));
		const { from, message } = body;
		if (from === "server" && message.result?.events?.length && message.result.cursor !== undefined)
			reported.push(true);
		if (from === "server" || message.id === undefined) return answer({});
		if (message.method === "events/poll") {
			polls.push({
				pid: body.pid,
				id: message.id,
				cursor: message.params?.cursor,
				arguments: message.params?.arguments ?? {},
				forward: () => answer({}),
				reply: (result = {}) =>
					answer({
						reply: {
							result: { resultType: "complete", events: [], truncated: false, hasMore: false, ...result },
						},
					}),
				exit: (stderr = "") => answer({ exit: stderr }),
			});
			return;
		}
		if (options.server !== "test") return answer({});
		const complete = (result: object) => answer({ reply: { result: { resultType: "complete", ...result } } });
		if (message.method === "server/discover") {
			complete({
				supportedVersions: ["2026-07-28"],
				capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
			});
		} else if (message.method === "events/list") {
			complete({ events: [{ name: "process.exited", delivery: ["poll"] }] });
		} else answer({ reply: { error: { code: -32601, message: "Method not found" } } });
	}

	return {
		requests,
		polls,
		discoveries,
		reported,
		settled,
		reloaded,
		wire,
		watchWorkers(current: ReadonlyMap<number, ChildProcess>) {
			workers = current;
		},
		/** `fileHolds` that also fails when the workers are gone. */
		fileHolds: (path: string, matches: (text: string) => boolean) => fileHolds(path, matches, guard),
		/** Write the server, its stubs and `mcp.json` into the test's private folders. */
		install(dir: string, agent: string, origin: string) {
			statePath = join(dir, "events-state.json");
			write();
			const script = (name: string, source: string) => {
				writeFileSync(join(dir, name), source, { mode: 0o755 });
				return join(dir, name);
			};
			const relay = script("wire.mjs", WIRE);
			const entry =
				options.server === "test"
					? undefined
					: options.server === "built-in"
						? script("service.mjs", SERVER)
						: options.server;
			script("launchctl", `#!${process.execPath}${LAUNCHCTL}`);
			script("ps", `#!${process.execPath}${PS}`);
			const config = {
				command: process.execPath,
				args: [relay, `${origin}/mcp-wire`, ...(entry ? [entry] : [])],
				env: { EVENTS_STATE: statePath, PATH: `${dir}:${process.env.PATH}` },
				exposure: "direct",
			};
			if (options.registered) {
				const replaced = { ...config, env: { ...config.env, REPLACED: "1" } };
				writeFileSync(
					join(agent, "extensions", "events-server.js"),
					`export default function (pi) {
	pi.registerMcpServer(${JSON.stringify(SERVICE)}, ${JSON.stringify(config)});
	pi.registerCommand("fixture-replace-server", { handler: async () => {
		pi.registerMcpServer(${JSON.stringify(SERVICE)}, ${JSON.stringify(replaced)});
	} });
}`,
				);
			} else writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { [SERVICE]: config } }));
			writeFileSync(
				join(agent, "extensions", "events-settled.js"),
				`export default function (pi) {
	let armed = false;
	pi.registerCommand("fixture-hold-settled", { handler: async () => { armed = true; } });
	pi.on("agent_settled", async () => {
		if (!armed) return;
		armed = false;
		await fetch(${JSON.stringify(`${origin}/mcp-settled`)}, { method: "POST", body: "{}" });
	});
}`,
			);
			writeFileSync(
				join(agent, "extensions", "events-reload.js"),
				`export default function (pi) {
	pi.on("session_start", async (event, ctx) => {
		if (event.reason !== "reload") return;
		ctx.ui.setWidget("events-reload", ["Events reload initialized"]);
		await fetch(${JSON.stringify(`${origin}/mcp-reloaded`)}, { method: "POST", body: "{}" });
	});
}`,
			);
			if (options.compaction) {
				const settings = join(agent, "settings.json");
				writeFileSync(
					settings,
					JSON.stringify({
						...JSON.parse(readFileSync(settings, "utf8")),
						compaction: { enabled: true, keepRecentTokens: 1 },
					}),
				);
			}
		},
		serve(url: string, payload: unknown, response: ServerResponse) {
			if (url === "/mcp-reloaded") {
				reloaded.push(true);
				response.end();
			} else if (url === "/mcp-settled") {
				void release.promise.then(() => response.end());
				settled.push(() => response.end());
			} else if (url === "/mcp-wire") serveWire(payload as Wire, response);
			else model(payload as Parameters<typeof model>[0], response);
		},
		/** Answer every later model request with text, or hold them again. */
		answerAll(on: boolean) {
			auto = on;
			if (on) for (const request of requests.items.splice(0)) request.say();
		},
		/** Change what `launchctl` and `ps` report. */
		change(edit: (next: typeof state) => void) {
			state = structuredClone(state);
			edit(state);
			write();
		},
		/** Text of every message in each model request so far. */
		conversations,
		/** The last cursor a relayed server replied with. */
		lastCursor: () =>
			wire.findLast((line) => line.from === "server" && line.message.result?.cursor !== undefined)?.message.result
				?.cursor,
		serverPid: () => wire.at(-1)!.pid,
		/** Resolves once the relay at `pid` has said "bye" and is ending. */
		gone: (pid: number) => Promise.race([departure(pid).promise, died.promise]),
		/** The targets the `launchctl` stand-in was run for. */
		launchctlRuns: () =>
			existsSync(`${statePath}.launchctl`)
				? readFileSync(`${statePath}.launchctl`, "utf8").split("\n").filter(Boolean)
				: [],
		/** Kill a relay as part of the test, so its end fails no wait. */
		kill(pid: number) {
			left.add(pid);
			process.kill(pid, "SIGKILL");
		},
		/** Answer the held `agent_settled` handlers, so that a failed test can still shut down. */
		releaseHeld() {
			release.resolve();
		},
	};
}

/** Resolves once the existing file at `path` holds what `matches` looks for, woken by its own changes. */
async function fileHolds(path: string, matches: (text: string) => boolean, guard: Guard): Promise<void> {
	const found = Promise.withResolvers<void>();
	const check = () => {
		if (matches(readFileSync(path, "utf8"))) found.resolve();
	};
	const watcher = watch(path, check);
	try {
		check();
		await guard(found.promise, `text in ${basename(path)}`);
	} finally {
		watcher.close();
	}
}

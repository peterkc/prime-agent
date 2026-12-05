import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { inspect } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Text } from "@earendil-works/pi-tui";
import type * as MontyModule from "@pydantic/monty/node";
import { Type } from "typebox";
import { isBunBinary } from "../../config.js";
import { loadBundledMonty } from "../../utils/monty-binary-binding.js";
import type { ToolDefinition } from "../extensions/types.js";
import { createDeferred, type PythonToolCallContext } from "../kernel/shared.js";
import { MONTY_ROUTING } from "../prompts/rlm.js";
import { type CodemodeNestedCall, createCodemodeToolDefinition } from "./codemode.js";
import { replaceTabs, str } from "./render-utils.js";

const require = createRequire(import.meta.url);
type Wrapper = typeof MontyModule;

export function loadMonty(
	compiled = isBunBinary,
	binding = loadBundledMonty,
	source: () => Wrapper = () => require("@pydantic/monty/node"),
): Wrapper {
	const wrapper = compiled ? binding() : source();
	if (!wrapper) throw new Error(`Monty is unsupported on ${process.platform}-${process.arch}`);
	return wrapper;
}

export const montyDefaults = {
	maxMemory: 256 * 1024 ** 2,
	maxFeedDurationSecs: 30,
	maxTurnDurationSecs: 30,
	requestTimeout: 40,
	checkoutTimeout: 10,
	wallMs: 300_000,
	maxCalls: 100,
	memoryUsageLimit: 64 * 1024 ** 2,
	writeBytesLimit: 16 * 1024 ** 2,
	captureBytes: 1024 ** 2,
	textChars: 40_000,
	abortResultGraceMs: 5000,
};
const virtualPath = "/workspace";
const schema = Type.Object({ code: Type.String(), mount: Type.Optional(Type.String()) });

function parseMount(cwd: string, mount: unknown): string {
	if (mount === undefined) return cwd;
	if (typeof mount !== "string" || !mount.trim() || mount.includes("\0"))
		throw new Error("mount must be a nonblank directory path without NUL");
	return resolve(cwd, mount);
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// Monty represents Python dictionaries as Maps, including dictionaries nested in lists.
function toolArgument(value: unknown): unknown {
	if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number")
		return value;
	if (Array.isArray(value)) return value.map(toolArgument);
	if (value instanceof Map) {
		return Object.fromEntries(
			Array.from(value, ([key, item]) => {
				if (typeof key !== "string") throw new Error("Tool argument keys must be strings");
				return [key, toolArgument(item)];
			}),
		);
	}
	throw new Error("Tool arguments must be JSON values");
}

interface Details {
	readonly calls: CodemodeNestedCall[];
}
export interface MontyHost {
	readonly runtime: MontyRuntime;
	createDispatch(): (payload: Record<string, unknown>, context: PythonToolCallContext) => Promise<{ text: string }>;
	mask(result: AgentToolResult<Details>): AgentToolResult<unknown>;
}

export class MontyRuntime {
	private pool?: Promise<MontyModule.Monty>;
	private readonly closing = new AbortController();
	private readonly work = new Set<Promise<unknown>>();
	constructor(
		readonly limits = montyDefaults,
		private readonly load = loadMonty,
	) {}

	async dispose(): Promise<void> {
		this.closing.abort(new Error("Monty session disposed"));
		try {
			await (await this.pool)?.close();
		} catch (error) {
			console.error("Monty pool cleanup failed:", message(error));
		}
		await Promise.allSettled(this.work);
	}

	async run(cwd: string, host: MontyHost, toolCallId: string, code: string, mount: unknown, abort?: AbortSignal) {
		const limits = this.limits;
		const stop = new AbortController();
		const signal = AbortSignal.any([stop.signal, this.closing.signal, ...(abort ? [abort] : [])]);
		const calls: CodemodeNestedCall[] = [];
		const pending = new Set<Promise<unknown>>();
		let accepting = true;
		let count = 0;
		let terminate = false;
		const dispatch = host.createDispatch();
		const context = {
			toolCallId,
			calls,
			signal,
			terminate: () => {
				terminate = true;
			},
		};
		let capture: MontyModule.CollectString | undefined;
		async function call(name: unknown, args: unknown = new Map(), ...extra: unknown[]): Promise<string> {
			signal.throwIfAborted();
			if (!accepting) throw new Error("Monty feed has ended");
			if (extra.length) throw new Error("call takes a name and optional arguments");
			if (++count > limits.maxCalls) {
				const error = new Error(`Monty nested call limit (${limits.maxCalls}) reached`);
				stop.abort(error);
				throw error;
			}
			const task = dispatch({ name, args: toolArgument(args) }, context);
			pending.add(task);
			try {
				return (await task).text;
			} finally {
				pending.delete(task);
			}
		}
		const feed = async () => {
			signal.throwIfAborted();
			if (typeof code !== "string" || !code.trim() || code.includes("\0"))
				throw new Error("code must be nonblank Python source without NUL");
			const hostPath = parseMount(cwd, mount);
			const { Monty, MountDir, CollectString } = this.load();
			capture = new CollectString(limits.captureBytes);
			let directory: MontyModule.MountDir;
			try {
				directory = new MountDir({
					hostPath,
					virtualPath,
					mode: "overlay",
					memoryUsageLimit: limits.memoryUsageLimit,
					writeBytesLimit: limits.writeBytesLimit,
				});
			} catch (error) {
				throw new Error(`mount ${hostPath}: ${message(error)}`);
			}
			try {
				this.pool ??= Monty.create({
					maxProcesses: 1,
					requestTimeout: limits.requestTimeout,
					checkoutTimeout: limits.checkoutTimeout,
					...(isBunBinary ? { binaryPath: join(dirname(process.execPath), "monty", "monty") } : {}),
				}).catch((error) => {
					this.pool = undefined;
					throw error;
				});
				const pool = await this.pool;
				signal.throwIfAborted();
				const session = await pool.checkout({
					limits: {
						maxFeedDurationSecs: limits.maxFeedDurationSecs,
						maxTurnDurationSecs: limits.maxTurnDurationSecs,
						maxMemory: limits.maxMemory,
					},
				});
				try {
					signal.throwIfAborted();
					return await session.feedRun(code, {
						mount: directory,
						cwd: virtualPath,
						printCallback: capture,
						externalLookup: { call },
					});
				} finally {
					accepting = false;
					if (!signal.aborted)
						await Promise.race([Promise.allSettled(pending), stopped.promise.catch(() => undefined)]);
					try {
						await session.close();
					} catch (error) {
						console.error("Monty checkout cleanup failed:", message(error));
						stop.abort(error);
					}
				}
			} finally {
				directory.close();
			}
		};
		const timeout = setTimeout(() => stop.abort(new Error("Monty wall deadline exceeded")), limits.wallMs);
		const stopped = createDeferred<never>();
		const onAbort = () => stopped.reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		let errorText: string | undefined;
		let value: unknown;
		try {
			const task = feed();
			this.work.add(task);
			void task.then(
				() => this.work.delete(task),
				() => this.work.delete(task),
			);
			value = await Promise.race([task, stopped.promise]);
		} catch (error) {
			errorText = `Monty: ${message(error)}`;
		} finally {
			accepting = false;
			clearTimeout(timeout);
			signal.removeEventListener("abort", onAbort);
		}
		const last =
			value == null
				? ""
				: typeof value === "string"
					? value
					: inspect(value, { maxStringLength: null, maxArrayLength: null });
		const output = (capture?.output ?? "") + last;
		const result = host.mask({
			content: [{ type: "text", text: output }],
			details: { calls: calls.map((call) => ({ ...call })) },
			...(terminate ? { terminate: true } : {}),
			isError: errorText !== undefined,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		if (text.length > limits.textChars) errorText ??= `Monty result text limit (${limits.textChars}) exceeded`;
		if (errorText) {
			const error = host.mask({
				content: [{ type: "text", text: `${errorText}\nCalls already made are not undone.\n` }],
				details: { calls: [] },
			});
			errorText = error.content[0]?.type === "text" ? error.content[0].text : "Monty failed\n";
		}
		const header = (errorText ?? "").slice(0, limits.textChars);
		const space = limits.textChars - header.length;
		const head = Math.floor(space / 2);
		const tail = Math.max(0, space - head - 1);
		const bounded =
			header +
			(text.length <= space ? text : space === 0 ? "" : `${text.slice(0, head)}…${text.slice(text.length - tail)}`);
		return {
			...result,
			details: (result.details as Details | undefined) ?? { calls: [] },
			isError: result.isError || errorText !== undefined,
			content: [{ type: "text" as const, text: bounded }],
		};
	}
}

export function createMontyToolDefinition(cwd: string, host?: MontyHost): ToolDefinition<typeof schema, Details> {
	return {
		name: "monty",
		label: "monty",
		description: `Run a fresh sandboxed Python script. ${MONTY_ROUTING} Use text = await call(name, args) to call an active tool. Omitting args passes {}. The result is a masked string; a refusal or tool error raises a Python exception. The current directory or optional mount is an overlay at /workspace. Writes disappear after the run; nested tool effects are not undone. Print output and the last value return as text. When the script ends, monty stops accepting calls and waits for admitted work within the wall deadline.`,
		parameters: schema,
		executionMode: "sequential",
		abortResultGraceMs: montyDefaults.abortResultGraceMs,
		async execute(id, { code, mount }, signal) {
			if (!host) throw new Error("monty needs an agent session");
			return host.runtime.run(cwd, host, id, code, mount, signal);
		},
		renderCall(args, theme) {
			return new Text(
				`${theme.fg("toolTitle", theme.bold("monty"))}\n${replaceTabs(str(args.code) ?? "[invalid arg]")}`,
				0,
				0,
			);
		},
		renderResult: createCodemodeToolDefinition(cwd).renderResult,
	};
}

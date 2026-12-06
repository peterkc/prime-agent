import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { inspect } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Text } from "@earendil-works/pi-tui";
import type * as MontyModule from "@pydantic/monty/node";
import { Type } from "typebox";
import { getPackageDir, isBunBinary } from "../../config.js";
import { loadBundledMonty } from "../../utils/monty-binary-binding.js";
import type { ToolDefinition } from "../extensions/types.js";
import { createDeferred, errorMessage, type PythonToolCallContext } from "../kernel/shared.js";
import { createDefaultPlatformProbe, detectLibc } from "../platform-fidelity.js";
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

export function montyWorkerPath(compiled = isBunBinary): string {
	if (compiled) return resolve(getPackageDir(), "monty", "monty");
	let platform = `${process.platform}-${process.arch}`;
	if (process.platform === "linux") {
		const { libc } = detectLibc(createDefaultPlatformProbe());
		if (libc !== "musl" && libc !== "glibc") throw new Error("Monty cannot determine Linux libc for its worker");
		platform += libc === "musl" ? "-musl" : "-gnu";
	}
	if (process.platform === "win32") platform += "-msvc";
	const file = process.platform === "win32" ? "monty.exe" : "monty";
	return createRequire(require.resolve("@pydantic/monty/node")).resolve(`@pydantic/monty-${platform}/${file}`);
}

export const montyDefaults = {
	maxMemory: 256 * 1024 ** 2,
	maxFeedDurationSecs: 30,
	maxTurnDurationSecs: 30,
	requestTimeout: 40,
	checkoutTimeout: 10,
	wallMs: 300_000,
	maxTotalSleepSecs: 300,
	maxCalls: 100,
	memoryUsageLimit: 64 * 1024 ** 2,
	writeBytesLimit: 16 * 1024 ** 2,
	captureBytes: 1024 ** 2,
	textChars: 40_000,
	abortResultGraceMs: 5000,
};
const virtualPath = "/workspace";
const schema = Type.Object({ code: Type.String(), mount: Type.Optional(Type.String()) });

function parseMount(cwd: string, mount: unknown, activeTools: readonly string[]): string {
	if (mount === undefined) return realpathSync.native(cwd);
	if (typeof mount !== "string" || !mount.trim() || mount.includes("\0"))
		throw new Error("mount must be a nonblank directory path without NUL");
	const path = resolve(cwd, mount);
	let hostPath: string;
	let fromCwd: string;
	try {
		hostPath = realpathSync.native(path);
		fromCwd = relative(realpathSync.native(cwd), hostPath);
	} catch (error) {
		throw new Error(`mount ${path}: ${errorMessage(error)}`);
	}
	const outside = fromCwd === ".." || fromCwd.startsWith(`..${sep}`) || isAbsolute(fromCwd);
	if (outside && !activeTools.some((name) => name === "read" || name === "ipython" || name === "bash")) {
		throw new Error("mount outside the session cwd requires an active read, ipython, or bash tool");
	}
	return hostPath;
}

// Monty represents Python dictionaries as Maps, including dictionaries nested in lists.
function toolArgument(value: unknown): unknown {
	if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value))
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

// createSecretMatcher matches secrets up to 15 characters exactly, and longer ones in 12-character windows.
const secretMaskMargin = 15;

// Format only as far as a masking window reaches. Walking from the end of an array
// does not visit the omitted middle. Maps and sets have no reverse iterator.
function valueEdge(value: unknown, limit: number, tail: boolean) {
	const parts: string[] = [];
	let left = limit;
	let cut = false;
	let reverseEntries = limit;
	const bigIntLimit = 1n << BigInt(4 * limit);
	function* fragments(item: unknown, root = false): Generator<string | [unknown]> {
		if (typeof item === "string") {
			if (root) yield item;
			else {
				// Include an extra code unit before escaping to preserve visible surrogate pairs.
				const piece = tail ? item.slice(-left - 1) : item.slice(0, left + 1);
				const quoted = JSON.stringify(piece);
				yield piece.length === item.length ? quoted : tail ? quoted.slice(1) : quoted.slice(0, -1);
			}
		} else if (Array.isArray(item) || item instanceof Uint8Array) {
			const open = item instanceof Uint8Array ? `Uint8Array(${item.length}) [ ` : "[ ";
			yield tail ? " ]" : open;
			for (let i = 0; i < item.length; i++) {
				if (i) yield ", ";
				yield [item[tail ? item.length - i - 1 : i]];
			}
			yield tail ? open : " ]";
		} else if (item !== null && typeof item === "object" && !(item instanceof Date)) {
			const map = item instanceof Map;
			const set = item instanceof Set;
			const open = map || set ? `${map ? "Map" : "Set"}(${item.size}) { ` : "{ ";
			yield tail ? " }" : open;
			// Monty returns dictionaries as Maps; marker objects have fixed fields.
			const entries = map || set ? item.entries() : Object.entries(item);
			if (tail && (map || set) && item.size > reverseEntries) {
				cut = true;
				return;
			}
			if (tail && (map || set)) reverseEntries -= item.size;
			let first = true;
			for (const [key, child] of tail ? Array.from(entries).reverse() : entries) {
				if (!first) yield ", ";
				first = false;
				if (!set) {
					yield [tail ? child : key];
					yield map ? " => " : ": ";
				}
				yield [tail && !set ? key : child];
			}
			yield tail ? open : " }";
		} else if (typeof item === "bigint" && (item >= bigIntLimit || item <= -bigIntLimit)) {
			cut = true;
		} else {
			yield inspect(item);
		}
	}
	const stack = value == null ? [] : [fragments(value, true)];
	while (stack.length && !cut) {
		const next = stack[stack.length - 1].next();
		if (next.done) stack.pop();
		else if (typeof next.value !== "string") stack.push(fragments(next.value[0]));
		else {
			const text = next.value;
			cut = text.length > left;
			parts.push(cut ? (tail ? text.slice(text.length - left) : text.slice(0, left)) : text);
			left -= Math.min(left, text.length);
		}
	}
	return { text: (tail ? parts.reverse() : parts).join(""), cut };
}

// The session masks across text parts. Keep context in a separate part so a
// replacement that shortens the text cannot move an unmasked fragment into view.
function maskedEdge(host: MontyHost, text: string, cut: number, tail = false): string {
	const result = host.mask({
		content: [
			{ type: "text", text: text.slice(0, cut) },
			{ type: "text", text: text.slice(cut) },
		],
		details: { calls: [] },
	});
	const part = result.content[tail ? 1 : 0];
	return part?.type === "text" ? part.text : "";
}

interface Details {
	readonly calls: CodemodeNestedCall[];
}
export interface MontyHost {
	readonly runtime: MontyRuntime;
	activeToolNames(): readonly string[];
	dispatch(payload: Record<string, unknown>, context: PythonToolCallContext): Promise<{ text: string }>;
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
		const closePool = this.pool
			?.then((pool) => pool.close())
			.catch((error) => console.error("Monty pool cleanup failed:", errorMessage(error)));
		const cleanup = Promise.all([closePool, Promise.allSettled(this.work)]);
		let timeout: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				cleanup,
				new Promise<never>((_, reject) => {
					timeout = setTimeout(
						() => reject(new Error("unfinished Monty cleanup")),
						this.limits.abortResultGraceMs,
					);
				}),
			]);
		} catch (error) {
			console.error("Monty pool cleanup failed:", errorMessage(error));
		} finally {
			clearTimeout(timeout);
		}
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
		const context = {
			toolCallId,
			calls,
			signal,
			terminate: () => {
				terminate = true;
			},
		};
		let capture: MontyModule.CollectString | undefined;
		let refusedPrint: string | undefined;
		async function call(...values: unknown[]): Promise<string> {
			signal.throwIfAborted();
			if (!accepting) throw new Error("Monty feed has ended");
			// Monty appends keywords as a null-prototype record, unlike positional Python dicts (Map).
			const last = values.at(-1);
			if (last && typeof last === "object" && Object.getPrototypeOf(last) === null)
				throw new Error("call takes positional name and args");
			if (values.length > 2) throw new Error("call takes a name and optional arguments");
			const [name, args = new Map()] = values;
			if (++count > limits.maxCalls) {
				const error = new Error(`Monty nested call limit (${limits.maxCalls}) reached`);
				stop.abort(error);
				throw error;
			}
			const task = host.dispatch({ name, args: toolArgument(args) }, context);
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
			const hostPath = parseMount(cwd, mount, host.activeToolNames());
			const { Monty, MountDir, CollectString, MontyRuntimeError, MontySyntaxError } = this.load();
			const collector = new CollectString(limits.captureBytes);
			capture = collector;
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
				throw new Error(`mount ${hostPath}: ${errorMessage(error)}`);
			}
			try {
				this.pool ??= Monty.create({
					maxProcesses: 1,
					requestTimeout: limits.requestTimeout,
					checkoutTimeout: limits.checkoutTimeout,
					binaryPath: montyWorkerPath(),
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
						maxTotalSleepSecs: Math.min(limits.maxTotalSleepSecs, limits.wallMs / 1000),
					},
				});
				let closing: Promise<void> | undefined;
				const close = () => {
					closing ??= session.close().catch((error) => {
						console.error("Monty checkout cleanup failed:", errorMessage(error));
						stop.abort(error);
					});
					return closing;
				};
				signal.addEventListener("abort", close, { once: true });
				try {
					signal.throwIfAborted();
					return await session.feedRun(code, {
						mount: directory,
						cwd: virtualPath,
						printCallback: (stream, chunk) => {
							try {
								collector.write(stream, chunk);
							} catch (error) {
								if (!(error instanceof MontyRuntimeError) || error.exception.typeName !== "MemoryError")
									throw error;
								refusedPrint = chunk.slice(0, secretMaskMargin);
								throw new Error(`output capture limit (${limits.captureBytes} bytes) exceeded`);
							}
						},
						externalLookup: { call },
					});
				} catch (error) {
					// Ordinary Python errors drain admitted calls. The mount write quota is an OSError in 1.7.
					if (error instanceof MontyRuntimeError) {
						const { typeName, message } = error.exception;
						if (
							(typeName === "TimeoutError" &&
								(message.startsWith("time limit exceeded:") ||
									/^(feed|turn) time limit exceeded:/.test(message) ||
									message.startsWith("sleep limit exceeded:"))) ||
							(typeName === "RuntimeError" && message.startsWith("suspension limit ")) ||
							(typeName === "MemoryError" &&
								(message.startsWith("memory limit exceeded:") ||
									message.startsWith("mount memory usage limit of "))) ||
							(typeName === "OSError" && message.startsWith("disk write limit of "))
						)
							stop.abort(error);
					} else if (!(error instanceof MontySyntaxError)) stop.abort(error);
					throw error;
				} finally {
					accepting = false;
					if (!signal.aborted)
						await Promise.race([Promise.allSettled(pending), stopped.promise.catch(() => undefined)]);
					await close();
					signal.removeEventListener("abort", close);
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
			errorText = `Monty: ${errorMessage(error)}`;
		} finally {
			clearTimeout(timeout);
			signal.removeEventListener("abort", onAbort);
		}
		const window = limits.textChars + secretMaskMargin;
		const first = valueEdge(value, window, false);
		const printed = capture?.output ?? "";
		let output = printed + first.text;
		if (refusedPrint !== undefined) {
			// No more print callbacks after overflow. Withhold any boundary with
			// insufficient context rather than publish part of a registered secret.
			output = maskedEdge(
				host,
				printed + refusedPrint,
				Math.max(0, printed.length + refusedPrint.length - secretMaskMargin),
			);
		} else if (first.cut) {
			const half = Math.floor(limits.textChars / 2);
			const head = output.slice(0, half + secretMaskMargin);
			const last = valueEdge(value, half + secretMaskMargin, true).text;
			output = `${maskedEdge(host, head, Math.max(0, head.length - secretMaskMargin))}…${maskedEdge(host, last, secretMaskMargin, true)}`;
			errorText ??= `Monty result text limit (${limits.textChars}) exceeded`;
		}
		const result = host.mask({
			content: [{ type: "text", text: output }],
			details: { calls: calls.map((call) => ({ ...call })) },
			...(terminate ? { terminate: true } : {}),
			isError: errorText !== undefined,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		if (text.length > limits.textChars) errorText ??= `Monty result text limit (${limits.textChars}) exceeded`;
		let header = "";
		if (errorText) {
			const warning = "\nCalls already made are not undone.\n";
			const room = Math.max(0, limits.textChars - warning.length);
			const budget = room - Math.min(text.length, Math.floor(room / 2));
			const diagnostic = maskedEdge(host, errorText.slice(0, budget + secretMaskMargin), budget);
			header = (diagnostic.slice(0, budget) + warning).slice(0, limits.textChars);
		}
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
		description: `Run a fresh sandboxed Python script. ${MONTY_ROUTING} Use text = await call(name, args) to call an active tool. Omitting args passes {}. The result is a masked string; a refusal or tool error raises a Python exception. The current directory or optional mount is an overlay at /workspace. Mounting the session directory or a subfolder needs no extra tool. Mounting an outside directory requires an active read, ipython, or bash tool. Writes disappear after the run; nested tool effects are not undone. Print output and the last value return as text. When the script ends, monty stops accepting calls and waits for admitted work within the wall deadline.`,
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

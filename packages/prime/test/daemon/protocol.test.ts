import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { getCapabilities, setCapabilities } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import * as window from "../../src/daemon/attach.ts";
import { decodeCommand, greeting, readSocketLines, request } from "../../src/daemon/protocol.ts";
import { WorkerTerminalRelay } from "../../src/daemon/terminal-relay.ts";

it("uses a complete greeting but refuses a one-shot result without LF", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pd-wire-"));
	const path = join(dir, "daemon.sock");
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.write(`${JSON.stringify(greeting)}\n`);
		const lines = createInterface({ input: socket });
		lines.once("line", (line) => {
			lines.close();
			const { id } = JSON.parse(line);
			socket.end(JSON.stringify({ id, success: true, data: { sessions: [] } }));
		});
	});
	server.listen(path);
	await once(server, "listening");
	try {
		await expect(request({ type: "list" }, undefined, path)).rejects.toMatchObject({
			code: "command_result_uncertain",
			message: "Daemon connection closed without a result",
		});
	} finally {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
});

it("refuses relay-incompatible clients and daemons before dispatch", async () => {
	const old = { name: "prime.sdk.daemon", version: 1 };
	const dir = mkdtempSync(join(tmpdir(), "pd-legacy-"));
	const path = join(dir, "daemon.sock");
	const received: Buffer[] = [];
	const ended = Promise.withResolvers<void>();
	const server = createServer((socket) => {
		socket.on("data", (bytes: Buffer) => received.push(bytes));
		socket.once("end", () => ended.resolve());
		socket.end(`${JSON.stringify({ ...greeting, protocol: old })}\n`);
	});
	server.listen(path);
	await once(server, "listening");
	try {
		await expect(request({ type: "list" }, undefined, path)).rejects.toMatchObject({
			code: "invalid_envelope",
			message: "Incompatible daemon greeting",
		});
		await ended.promise;
		expect(received).toEqual([]);
		expect(() =>
			decodeCommand({ type: "command", id: "legacy", protocol: old, command: { type: "attach" } }),
		).toThrow("Expected a prime.sdk.daemon v2 command");
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
});

it("bounds unfinished window lines by UTF-8 bytes, not characters", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pd-line-"));
	const path = join(dir, "daemon.sock");
	const connection = Promise.withResolvers<Socket>();
	const server = createServer((socket) => connection.resolve(socket));
	server.listen(path);
	await once(server, "listening");
	const client = createConnection(path);
	try {
		const endpoint = await connection.promise;
		const lines = readSocketLines(endpoint, () => 4);
		const encoded = Buffer.from("💡\n💡x");
		client.write(encoded.subarray(0, 2));
		client.end(encoded.subarray(2));
		expect(await lines.next()).toEqual({ value: "💡", done: false });
		await expect(lines.next()).rejects.toMatchObject({ code: "terminal_frame_too_large" });
	} finally {
		client.destroy();
		(await connection.promise).destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
});

it("the foreground relay refuses a whole over-limit paste and fences old output", () => {
	const peer = new PassThrough();
	const stdout = new PassThrough();
	const frames: unknown[] = [];
	const output: Buffer[] = [];
	const notices: string[] = [];
	peer.on("data", (line: Buffer) => frames.push(JSON.parse(line.toString())));
	stdout.on("data", (bytes: Buffer) => output.push(bytes));
	const claim = vi.fn();
	const stop = vi.fn();
	const foreground = window.createForegroundTerminal(
		peer,
		stdout,
		(message) => notices.push(message),
		(onInput, onProfile) => {
			claim(onInput, onProfile);
			return { stop };
		},
	);
	try {
		foreground.claim("next");
		expect(claim).not.toHaveBeenCalled();
		foreground.receive({ type: "terminal_mode", bindingId: "previous", active: true });
		expect(claim).not.toHaveBeenCalled();
		foreground.receive({ type: "terminal_mode", bindingId: "next", active: true });
		const [input, profile] = claim.mock.calls[0]!;
		profile({
			columns: 113,
			rows: 33,
			trueColor: true,
			kittyProtocolActive: true,
			modifyOtherKeysActive: false,
			hyperlinks: true,
			images: null,
		});
		const paste = (length: number) => `\x1b[200~${"a".repeat(length - 12)}\x1b[201~`;
		const limit = 1024 * 1024;
		input(paste(limit));
		// The native read completes an over-limit paste with keys on both sides.
		input(["x", paste(limit + 1), "\r", "y"]);
		expect(frames).toEqual([
			expect.objectContaining({ type: "terminal_capabilities", bindingId: "next", kittyProtocolActive: false }),
			expect.objectContaining({
				type: "terminal_capabilities",
				bindingId: "next",
				trueColor: true,
				kittyProtocolActive: true,
			}),
			{ type: "terminal_input", bindingId: "next", bytes: Buffer.from(paste(limit)).toString("base64") },
			{ type: "terminal_input", bindingId: "next", bytes: Buffer.from("x").toString("base64") },
			{ type: "terminal_input", bindingId: "next", bytes: ["DQ==", "eQ=="] },
		]);
		expect(notices).toEqual(["Input exceeds 1 MiB and was not sent."]);
		const text = Buffer.from("α💡\x1b[13u");
		for (const bytes of [text.subarray(0, 3), text.subarray(3)]) {
			foreground.receive({ type: "terminal_output", bindingId: "next", bytes: bytes.toString("base64") });
		}
		expect(Buffer.concat(output)).toEqual(text);
		foreground.receive({ type: "terminal_output", bindingId: "previous", bytes: "eA==" });
		expect(Buffer.concat(output)).toEqual(text);
	} finally {
		foreground.stop();
		peer.destroy();
		stdout.destroy();
	}
	expect(stop).toHaveBeenCalledTimes(1);
});

it("cancels lost foreground operations and fences retired bindings and action sequences", async () => {
	const write = vi.fn(async (_frame: unknown) => {});
	const terminal = new WorkerTerminalRelay(write);
	const detected = getCapabilities();
	const profile = (bindingId: string) => {
		terminal.claim(bindingId);
		terminal.receive({
			type: "terminal_capabilities",
			bindingId,
			columns: 120,
			rows: 24,
			images: "kitty",
			trueColor: true,
			hyperlinks: true,
			kittyProtocolActive: false,
			modifyOtherKeysActive: false,
		});
	};
	const park = vi.fn();
	const resume = vi.fn();
	try {
		profile("lost");
		const first = terminal.runForeground({ kind: "edit", content: "old draft" }, park, resume);
		const retired = write.mock.calls[0]![0] as { sequence: number };
		terminal.retire("lost");
		await expect(first).resolves.toEqual({ kind: "cancelled" });
		expect(resume).not.toHaveBeenCalled();
		profile("new");
		terminal.setCapabilityOverrides({ images: null, trueColor: false, hyperlinks: false });
		expect(getCapabilities()).toEqual({ images: null, trueColor: false, hyperlinks: false });
		terminal.setCapabilityOverrides({});
		expect(getCapabilities()).toEqual({ images: "kitty", trueColor: true, hyperlinks: true });
		const next = terminal.runForeground({ kind: "suspend" }, park, resume);
		const fresh = retired.sequence + 1;
		terminal.receive({
			type: "terminal_action_result",
			bindingId: "lost",
			sequence: fresh,
			result: { kind: "done" },
		});
		terminal.receive({
			type: "terminal_action_result",
			bindingId: "new",
			sequence: retired.sequence,
			result: { kind: "done" },
		});
		await Promise.resolve();
		expect(resume).not.toHaveBeenCalled();
		expect(terminal.isAvailable).toBe(false);
		terminal.receive({ type: "terminal_action_result", bindingId: "new", sequence: fresh, result: { kind: "done" } });
		await expect(next).resolves.toEqual({ kind: "done" });
		expect(resume).toHaveBeenCalledTimes(1);
		expect(terminal.isAvailable).toBe(true);
	} finally {
		terminal.retire();
		setCapabilities(detected);
	}
});

import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { greeting, request } from "../../src/daemon/protocol.ts";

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

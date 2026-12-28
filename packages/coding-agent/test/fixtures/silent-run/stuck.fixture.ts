import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { it } from "vitest";

const { STUCK_AT, STUCK_PIDS = "" } = process.env;
const idle = ["-e", "setInterval(() => {}, 1000)"];
const plain = spawn(process.execPath, idle, { stdio: "inherit" });
const detached = spawn(process.execPath, idle, { stdio: "inherit", detached: true });
appendFileSync(STUCK_PIDS, `${process.pid} ${plain.pid} ${detached.pid}`);

if (STUCK_AT === "import") for (;;);

it("never returns to the event loop", async () => {
	for (;;) await null;
});

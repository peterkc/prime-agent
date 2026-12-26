import { Server } from "node:net";

// Hold one large event in the supervisor's socket until the turn has finished.
const scenario = process.env.TEST_PRINT_JSON_CASE;
const socketPath = process.argv[process.argv.indexOf("--daemon-socket") + 1];
const isWorker = process.env.PRIME_AGENT_INTERNAL_DAEMON_WORKER === "1";
const emit = Server.prototype.emit;

function isLargeEvent(event) {
	return scenario === "parallel tools"
		? event?.type === "tool_execution_end" && event.toolCallId === "second"
		: event?.type === "message_start" && event.message.role === "user";
}

Server.prototype.emit = function (name, socket, ...args) {
	if (name === "connection" && !isWorker && this.address() === socketPath) {
		const write = socket.write.bind(socket);
		socket.write = (data, ...rest) => {
			const frame = JSON.parse(data.toString("utf8"));
			if (isLargeEvent(frame.event)) socket.cork();
			const accepted = write(data, ...rest);
			if (frame.type === "response" && frame.command === "prompt_and_wait") socket.uncork();
			return accepted;
		};
	}
	return emit.call(this, name, socket, ...args);
};

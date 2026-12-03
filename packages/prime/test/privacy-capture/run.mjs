import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const prompt = "Reply with the capture answer.";
const answer = "CAPTURE_ANSWER";
const host = "stub.capture.test";
const home = "/capture-home";
const agent = "/capture-agent";
const sentinelPaths = [".claude.json", ".codex/auth.json", ".prime/config.json", ".config/gh/hosts.yml"];
const sink = { "pi.dev": "198.51.100.10", "github.com": "198.51.100.11", other: "198.51.100.12" };
const forbidden = "192.0.2.19";
const waitAfterPrompt = 21_000;
const limits = [
	"Linux only; macOS-specific code paths are not certified.",
	"HTTPS contents and request paths are not visible; pi.dev hosts both release and catalog requests.",
	"Sockets outside the namespace and traffic blocked before a packet exists are not covered.",
	"Only the exercised startup, single-prompt and exit paths are checked; no external DNS is queried.",
];

async function stub(mode) {
	const server = createServer(async (req, res) => {
		console.log(`REQUEST ${JSON.stringify({ path: req.url, method: req.method, headers: req.headers })}`);
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
			res.writeHead(404).end();
			return;
		}
		let body;
		try {
			let raw = "";
			for await (const chunk of req) raw += chunk;
			body = JSON.parse(raw);
			console.log(`CHAT ${JSON.stringify({ model: body.model, stream: body.stream, prompts: body.messages.filter((message) => message.role === "user").map((message) => message.content) })}`);
		} catch {
			console.log("INVALID_CHAT");
			res.writeHead(400).end();
			return;
		}
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: "capture", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
		chunk({ role: "assistant", content: answer });
		// Print exits when the request finishes. Keep the stream open for the observation window.
		// test-policy: allow wall-clock-sleep -- Required observation interval before the print process exits; not readiness.
		if (mode === "print") await delay(waitAfterPrompt);
		chunk({}, "stop");
		res.end("data: [DONE]\n\n");
		console.log("ANSWER_SENT");
	});
	// test-policy: allow fixed-resource -- Stub binds inside a unique internal network and publishes no host port.
	server.listen(8080, "0.0.0.0", () => console.log("STUB_READY"));
}

function follow(executable, args, log) {
	const child = spawn(executable, args, { stdio: ["pipe", "pipe", "pipe"] });
	let output = "";
	const capture = (chunk) => {
		output += chunk;
		writeFileSync(log, output);
	};
	child.stdout.on("data", capture);
	child.stderr.on("data", capture);
	const exited = new Promise((resolve) => {
		child.on("error", (error) => capture(String(error)));
		child.on("close", (code) => resolve(code));
	});
	let stdinError;
	child.stdin.on("error", (error) => { stdinError = error; });
	return { child, exited, output: () => output, async write(input) {
		if (stdinError) throw stdinError;
		await new Promise((resolve, reject) => child.stdin.write(input, (error) => error ? reject(error) : resolve()));
	}, async expect(pattern, timeout = 90_000) {
		// Readiness is the observed log event, not the timer. The timer only bounds a missing event.
		await new Promise((resolve, reject) => {
			const finish = (error) => {
				clearTimeout(timer);
				child.stdout.off("data", check);
				child.stderr.off("data", check);
				child.off("close", closed);
				error ? reject(error) : resolve();
			};
			const check = () => { if (pattern.test(output)) finish(); };
			const closed = () => finish(new Error(`Exited before ${pattern}: ${log}`));
			// test-policy: allow wall-clock-timer -- Bound failure of the explicit log-based readiness event.
			const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${pattern}: ${log}`)), timeout);
			child.stdout.on("data", check);
			child.stderr.on("data", check);
			child.once("close", closed);
			check();
		});
	} };
}

function prepare(context) {
	const copy = (file, dest) => {
		mkdirSync(dirname(join(context, dest)), { recursive: true });
		cpSync(join(root, file), join(context, dest), { recursive: true });
	};
	// The build context is an allowlist, not a checkout or host HOME mount.
	const manifests = execFileSync("git", ["-C", root, "ls-files", "package.json", "*/package.json"], { encoding: "utf8" }).trim().split("\n");
	for (const file of [...manifests, "package-lock.json", ".npmrc"]) copy(file, `manifests/${file}`);
	for (const file of manifests.filter((file) => /^packages\/[^/]+\/package\.json$/.test(file))) {
		const dir = dirname(file);
		assert.ok(dir !== "packages/prime" || existsSync(join(root, dir, "dist", "cli.js")), "Build offline first");
		for (const name of ["dist", "README.md", "CHANGELOG.md", "docs", "schemas", "native"]) {
			const source = join(dir, name);
			if (existsSync(join(root, source))) copy(source, `built/${source}`);
		}
	}
	for (const file of ["Dockerfile", "run.mjs"]) cpSync(join(here, file), join(context, file));
}

function assertDefaultTraffic(blocks, queries, requests, allows, stubIp, dnsIp) {
	assert.deepEqual(blocks, [], "Unexpected blocked connection attempts");
	assert.ok(queries.every((query) => query === host), `Unexpected DNS queries: ${queries}`);
	assert.ok(requests.every((request) => request.method === "POST" && request.path === "/v1/chat/completions"), "Unexpected non-chat stub request");
	for (const line of allows) {
		assert.ok(
			(line.includes(` > ${stubIp}.8080: Flags [S]`) ||
			(line.includes(` > ${dnsIp}.53: `) && line.includes(`? ${host}. (`))),
			`Unexpected allowed packet: ${line}`,
		);
	}
}

function assertNoSentinelOpens(opened) {
	assert.deepEqual(opened, [], "Unexpected sentinel file open");
}

function boundaryScript(stubIp, dnsIp) {
	return `set -eu
# Internal bridge denies host egress independently. Add a route so arbitrary destinations reach OUTPUT rules.
ip route replace default dev eth0
iptables -P OUTPUT DROP
iptables -A OUTPUT -p tcp -d ${stubIp} --dport 8080 -m conntrack --ctstate NEW -j NFLOG --nflog-group 1 --nflog-threshold 1
iptables -A OUTPUT -p tcp -d ${stubIp} --dport 8080 -j ACCEPT
iptables -A OUTPUT -p udp -d ${dnsIp} --dport 53 -j NFLOG --nflog-group 1 --nflog-threshold 1
iptables -A OUTPUT -p udp -d ${dnsIp} --dport 53 -j ACCEPT
iptables -A OUTPUT -p tcp -d ${dnsIp} --dport 53 -j NFLOG --nflog-group 1 --nflog-threshold 1
iptables -A OUTPUT -p tcp -d ${dnsIp} --dport 53 -j ACCEPT
# A REJECT-generated reset to the local app must reach its socket, not the catch-all.
iptables -A OUTPUT -o lo -p tcp --tcp-flags RST RST -j ACCEPT
iptables -A OUTPUT -j NFLOG --nflog-group 2 --nflog-threshold 1
iptables -A OUTPUT -p tcp -j REJECT --reject-with tcp-reset
iptables -A OUTPUT -j REJECT
ip6tables -P OUTPUT DROP
ip6tables -A OUTPUT -j NFLOG --nflog-group 2 --nflog-threshold 1
ip6tables -A OUTPUT -j REJECT
mkfifo /tmp/allow /tmp/block
sed -u 's/^/ALLOW /' </tmp/allow & allowReader=$!
sed -u 's/^/BLOCK /' </tmp/block & blockReader=$!
tcpdump -Z root -l -nn -i nflog:1 >/tmp/allow 2>&1 & allow=$!
tcpdump -Z root -l -nn -i nflog:2 >/tmp/block 2>&1 & block=$!
trap 'kill -0 "$allow" "$block"; kill -INT "$allow" "$block"; wait "$allow"; wait "$block"; wait "$allowReader"; wait "$blockReader"; exit 0' TERM
wait`;
}

async function runCapture(output, executable) {
	const docker = (args, options = {}) => execFileSync(executable, args, { encoding: "utf8", timeout: 600_000, maxBuffer: 32 * 1024 * 1024, ...options });
	const prefix = `privacy-capture-${randomUUID().slice(0, 12)}`;
	const image = `${prefix}:local`;
	mkdirSync(output);
	writeFileSync(join(output, "limits.txt"), `${limits.join("\n")}\n`);
	let context;
	const resources = [];
	const running = [];
	function remove(args) {
		try { docker(args); } catch (error) {
			if (!/No such (container|network|image)|network .* not found/.test(error.stderr ?? "")) throw error;
		}
	}
	function clean() {
		const errors = [];
		for (const args of resources.splice(0).reverse()) {
			try { remove(args); } catch (error) { errors.push(error); }
		}
		const followers = running.splice(0);
		for (const follower of followers) follower.child.kill();
		if (errors.length) throw new AggregateError(errors, "Capture cleanup failed");
		return Promise.all(followers.map((follower) => follower.exited));
	}
	function finish() {
		try { return clean(); } finally {
			try { remove(["image", "rm", image]); }
			finally { if (context) rmSync(context, { recursive: true, force: true }); }
		}
	}
	const interrupted = () => {
		try { finish(); } finally { process.exit(1); }
	};
	const container = (name, args) => {
		resources.push(["rm", "-f", name]);
		docker(["run", "-d", "--name", name, ...args]);
	};
	const ip = (name, network) => docker(["inspect", "-f", `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, name]).trim();
	process.once("SIGINT", interrupted);
	process.once("SIGTERM", interrupted);
	try {
		context = mkdtempSync(join(tmpdir(), "privacy-capture-"));
		prepare(context);
		docker(["build", "--tag", image, context], { stdio: "inherit" });
		for (const scenario of ["default-interactive", "default-print", "forbidden", "sentinel", "non-chat", "opt-in-interactive", "opt-in-print"]) {
			const dir = join(output, scenario);
			mkdirSync(dir);
			const network = `${prefix}-${scenario}`;
			const names = Object.fromEntries(["dns", "stub", "boundary", "app"].map((role) => [role, `${network}-${role}`]));
			resources.push(["network", "rm", network]);
			docker(["network", "create", "--internal", network]);
			const common = ["--network", network, "--cap-drop", "ALL", "--security-opt", "no-new-privileges"];
			container(names.stub, [...common, "--user", "node", image, "node", "/capture/run.mjs", "stub", scenario.endsWith("print") ? "print" : "interactive"]);
			const stubLog = follow(executable, ["logs", "-f", names.stub], join(dir, "stub.log"));
			running.push(stubLog);
			await stubLog.expect(/STUB_READY/);
			const stubIp = ip(names.stub, network);
			container(names.dns, [...common, "--cap-add", "NET_BIND_SERVICE", "--cap-add", "SETGID", image, "dnsmasq", "--keep-in-foreground", "--user=root", "--group=root", "--no-resolv", "--no-hosts", "--log-queries", "--log-facility=-", `--address=/${host}/${stubIp}`, ...Object.entries(sink).map(([name, address]) => `--address=/${name === "other" ? "#" : name}/${address}`)]);
			const dnsLog = follow(executable, ["logs", "-f", names.dns], join(dir, "dns.log"));
			running.push(dnsLog);
			await dnsLog.expect(/started, version/);
			const dnsIp = ip(names.dns, network);
			container(names.boundary, [...common, "--cap-add", "NET_ADMIN", "--cap-add", "NET_RAW", "--cap-add", "SETGID", "--cap-add", "SETUID", image, "sh", "-c", boundaryScript(stubIp, dnsIp)]);
			const boundaryLog = follow(executable, ["logs", "-f", names.boundary], join(dir, "boundary.log"));
			running.push(boundaryLog);
			await boundaryLog.expect(/ALLOW .*listening on nflog:1/);
			await boundaryLog.expect(/BLOCK .*listening on nflog:2/);
			const resolver = join(context, "resolv.conf");
			writeFileSync(resolver, `nameserver ${dnsIp}\noptions attempts:1 timeout:1\n`);
			const appEnv = ["HOME=" + home, `PRIME_AGENT_CODING_AGENT_DIR=${agent}`, "TMPDIR=/tmp", "USER=node", `PRIME_AGENT_KERNEL_VENV=${home}/kernel-venv`, "TERM=xterm-256color", "OPENAI_API_KEY=not-a-real-key"].map((value) => ["-e", value]).flat();
			const optIn = scenario.startsWith("opt-in");
			const interactive = scenario.endsWith("interactive");
			const config = JSON.stringify({ providers: { capture: { baseUrl: `http://${host}:8080/v1`, api: "openai-completions", apiKey: "capture-dummy", models: [{ id: "capture-model" }] } } });
			const settings = JSON.stringify({ defaultProvider: "capture", defaultModel: "capture-model" });
			const setup = sentinelPaths.map((file, i) => `mkdir -p "$HOME/${dirname(file)}"; printf '%s' 'SENTINEL_${i}_CAPTURE' > "$HOME/${file}"`).join("; ");
			const trace = "strace -ff -yy -s 512 -e trace=open,openat,openat2 -o /capture-home/trace";
			let app = `${trace} node /repo/packages/prime/dist/cli.js ${interactive ? "" : "-p"} '${prompt}' `;
			if (scenario === "sentinel") app = `${trace} cat "$HOME/.claude.json"`;
			if (scenario === "forbidden") app = `${trace} node -e 'const start = Date.now(); const socket = require("node:net").createConnection(8080, "${forbidden}"); socket.once("connect", () => process.exit(1)); socket.once("error", () => { require("node:fs").writeSync(1, "FORBIDDEN_REJECTED " + (Date.now() - start) + "\\n"); process.exit(0); });'`;
			if (scenario === "non-chat") app = `${trace} node -e 'fetch("http://${host}:8080/v1/models").then((res) => { console.log("NON_CHAT_STATUS", res.status); if (res.status !== 404) process.exitCode = 1; })'`;
			const init = `set -eu; ${setup}; printf '%s' '${config}' > '${agent}/models.json'; printf '%s' '${settings}' > '${agent}/settings.json'; exec ${app}`;
			const args = ["create", "--name", names.app, "--network", `container:${names.boundary}`, "--user", "node", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--mount", `type=bind,source=${resolver},target=/etc/resolv.conf,readonly`, ...appEnv, ...(optIn ? ["-e", "PRIME_AGENT_NETWORK=on"] : []), ...(interactive ? ["-it"] : []), image, "sh", "-c", init];
			resources.push(["rm", "-f", names.app]);
			docker(args);
			const appLog = follow(executable, ["start", "-a", ...(interactive ? ["-i"] : []), names.app], join(dir, "app.log"));
			running.push(appLog);
			if (interactive) {
				await stubLog.expect(/ANSWER_SENT/);
				await appLog.expect(new RegExp(answer));
				// test-policy: allow wall-clock-sleep -- Required observation interval after the answer, before the normal exit.
				await delay(waitAfterPrompt);
				assert.equal(appLog.child.exitCode, null, "Interactive app exited before the observation window ended");
				assert.equal(appLog.child.signalCode, null, "Interactive app was killed before /quit");
				assert.equal(docker(["inspect", "-f", "{{.State.Running}}", names.app]).trim(), "true", "Interactive app exited before /quit");
				await appLog.write("/quit\r");
			}
			// test-policy: allow wall-clock-sleep -- Failure deadline for the process exit event, not readiness.
			const exit = await Promise.race([appLog.exited, delay(90_000, "timeout", { ref: false })]);
			assert.equal(exit, 0, `${scenario} did not exit normally; see app.log`);
			if (scenario.endsWith("print")) assert.match(docker(["logs", names.stub]), /^ANSWER_SENT$/m, "Print exited before the stub finished its response");
			writeFileSync(join(dir, "exit.txt"), `exit=${exit}\n`);
			docker(["cp", `${names.app}:${home}/.`, join(dir, "home")]);
			// Stop the boundary after the app exits, then collect its complete logs.
			for (const role of ["boundary", "dns", "stub"]) docker(["stop", "-t", "1", names[role]]);
			assert.equal(docker(["inspect", "-f", "{{.State.ExitCode}}", names.boundary]).trim(), "0", "Boundary did not stop cleanly");
			await Promise.all([boundaryLog.exited, dnsLog.exited, stubLog.exited]);
			for (const logger of ["ALLOW", "BLOCK"]) {
				assert.match(boundaryLog.output(), new RegExp(`^${logger} 0 packets dropped by kernel$`, "m"), `${logger} logger did not exit cleanly without kernel drops`);
				const summary = boundaryLog.output().match(new RegExp(`^${logger} (\\d+) packets? captured$`, "m"));
				assert.ok(summary, `${logger} packet count missing`);
				assert.equal(boundaryLog.output().split("\n").filter((line) => new RegExp(`^${logger} \\d\\d:`).test(line)).length, Number(summary[1]), `${logger} packet count mismatch`);
			}
			const traceFiles = readdirSync(join(dir, "home")).filter((file) => file.startsWith("trace."));
			assert.ok(traceFiles.length, "No file-open traces");
			const traces = traceFiles.map((file) => readFileSync(join(dir, "home", file), "utf8")).join("\n");
			const opened = sentinelPaths.filter((file) => traces.includes(`/${file}\"`) || traces.includes(`\"${file}\"`) || traces.includes(`${home}/${file}>`));
			const boundaryLines = boundaryLog.output().split("\n");
			const blocks = boundaryLines.filter((line) => /^BLOCK \d\d:/.test(line));
			const allows = boundaryLines.filter((line) => /^ALLOW \d\d:/.test(line));
			const queries = [...dnsLog.output().matchAll(/query\[[^\]]+\] (\S+) from/g)].map((match) => match[1]);
			const requests = stubLog.output().split("\n").filter((line) => line.startsWith("REQUEST ")).map((line) => JSON.parse(line.slice(8)));
			const checkDefault = () => assertDefaultTraffic(blocks, queries, requests, allows, stubIp, dnsIp);
			if (scenario === "sentinel") {
				assert.deepEqual(opened, [".claude.json"], "Sentinel-open control not detected");
				assert.throws(() => assertNoSentinelOpens(opened), /Unexpected sentinel file open/);
				console.log(`${scenario}: default sentinel assertion rejected deliberate open`);
			} else if (scenario === "forbidden") {
				assert.ok(blocks.some((line) => line.includes(`${forbidden}.8080`)), "Forbidden-address block missing");
				const rejected = appLog.output().match(/FORBIDDEN_REJECTED (\d+)/);
				assert.ok(rejected && Number(rejected[1]) < 1000, "Forbidden request must be rejected in the final second before exit");
				assert.throws(checkDefault, /Unexpected blocked connection attempts/);
				console.log(`${scenario}: default traffic assertion rejected deliberate request (${rejected[1]}ms before exit)`);
			} else if (scenario === "non-chat") {
				assert.match(appLog.output(), /NON_CHAT_STATUS 404/);
				assert.deepEqual(requests.map(({ path, method }) => ({ path, method })), [{ path: "/v1/models", method: "GET" }]);
				assert.throws(checkDefault, /Unexpected non-chat stub request/);
				console.log(`${scenario}: default traffic assertion rejected deliberate non-chat request`);
			} else {
				assertNoSentinelOpens(opened);
				assert.equal(requests.length, 1);
				assert.equal(requests[0].path, "/v1/chat/completions");
				assert.equal(requests[0].method, "POST");
				const chats = stubLog.output().split("\n").filter((line) => line.startsWith("CHAT ")).map((line) => JSON.parse(line.slice(5)));
				assert.equal(chats.length, 1);
				assert.match(JSON.stringify(chats[0].prompts), new RegExp(prompt.replace(".", "\\.")));
				assert.match(appLog.output(), new RegExp(answer));
				assert.ok(queries.includes(host), "No stub DNS query");
				assert.match(boundaryLog.output(), new RegExp(`ALLOW .*${stubIp.replaceAll(".", "\\.")}\\.8080`));
				if (!optIn || !interactive) {
					checkDefault();
				} else {
					for (const name of ["pi.dev", "github.com"]) {
						assert.ok(queries.includes(name), `Missing DNS query for ${name}`);
						assert.ok(blocks.some((line) => line.includes(`${sink[name]}.443`)), `Missing boundary block for ${name}`);
					}
				}
				console.log(`${scenario}: passed`);
			}
			await clean();
		}
	} finally {
		try { await finish(); } finally {
			process.off("SIGINT", interrupted);
			process.off("SIGTERM", interrupted);
		}
	}
}

if (process.argv[2] === "stub") {
	await stub(process.argv[3]);
} else {
	const output = process.argv[2];
	assert.ok(output, "Usage: node run.mjs <new-output-directory> [docker-executable]");
	await runCapture(resolve(output), process.argv[3] ?? "docker");
}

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
const noPacket = "fe80::19";
const brokerPort = 14222; // Only inside a dedicated container network namespace.
const driver = "/repo/packages/prime/test/privacy-capture/daemon-scenario.mjs";
const scenarios = ["daemon-cotal", "daemon-native", "no-packet", "default-interactive", "default-print", "forbidden", "sentinel", "non-chat", "opt-in-interactive", "opt-in-print"];
const waitAfterPrompt = 21_000;
const limits = [
	"Linux only; macOS-specific code paths are not certified.",
	"HTTPS contents and request paths are not visible; pi.dev hosts both release and catalog requests.",
	"Descendant connect traces include attempts that fail before a packet exists. Unconnected datagrams, TCP Fast Open via sendto(MSG_FASTOPEN), and io_uring connect are covered only if they reach the packet boundary.",
	"Only the exercised CLI and daemon paths are checked; no external DNS is queried.",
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

async function withinFailureBound(work, step) {
	let timer;
	const deadline = new Promise((_, reject) => {
		// test-policy: allow wall-clock-timer -- Reject a missing event; only the event can pass.
		timer = setTimeout(() => reject(new Error(`Timed out waiting for ${step}`)), 90_000);
	});
	try {
		return await Promise.race([...work, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

function follow(executable, args, log, env, boundLegacyCli) {
	const child = spawn(executable, args, { env, stdio: ["pipe", "pipe", "pipe"] });
	let output = "";
	const capture = (chunk) => {
		output += chunk;
		writeFileSync(log, output);
	};
	child.stdout.on("data", capture);
	child.stderr.on("data", capture);
	const exited = new Promise((resolve, reject) => {
		child.once("error", (error) => { capture(String(error)); reject(error); });
		child.once("close", (code) => resolve(code));
	});
	void exited.catch(() => {});
	let stdinError;
	child.stdin.on("error", (error) => { stdinError = error; });
	return { child, exited, output: () => output, async write(input) {
		if (stdinError) throw stdinError;
		await new Promise((resolve, reject) => child.stdin.write(input, (error) => error ? reject(error) : resolve()));
	}, async expect(pattern) {
		const matched = Promise.withResolvers();
		const check = () => { if (pattern.test(output)) matched.resolve(); };
		child.stdout.on("data", check);
		child.stderr.on("data", check);
		try {
			check();
			const events = [matched.promise, exited.then((code) => {
				throw new Error(`Exited (${code}) before ${pattern}: ${log}`);
			})];
			await (boundLegacyCli ? withinFailureBound(events, `${pattern} in ${log}`) : Promise.race(events));
		} finally {
			child.stdout.off("data", check);
			child.stderr.off("data", check);
		}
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
	const runtimeFiles = execFileSync("git", ["-C", root, "ls-files", "-z", "--", "packages/prime/runtime/src"], { encoding: "utf8" }).split("\0").filter(Boolean);
	for (const file of ["packages/prime/test/privacy-capture/daemon-scenario.mjs", "packages/prime/test/daemon/fixtures.ts", ...runtimeFiles]) {
		copy(file, `built/${file}`);
	}
	execFileSync("uv", ["export", "--locked", "--offline", "--no-dev", "--no-emit-project", "--no-header", "--output-file", join(context, "kernel-requirements.txt")], {
		cwd: join(root, "packages/prime/runtime"),
	});
}

function assertDefaultTraffic(blocks, queries, requests, allows, stubIp, dnsIp, port) {
	assert.deepEqual(blocks, [], "Unexpected blocked connection attempts");
	assert.ok(queries.every((query) => query === host), `Unexpected DNS queries: ${queries}`);
	assert.ok(requests.every((request) => request.method === "POST" && request.path === "/v1/chat/completions"), "Unexpected non-chat stub request");
	for (const line of allows) {
		assert.ok(
			(line.includes(` > ${stubIp}.8080: Flags [S]`) ||
			(port !== undefined && line.includes(` > 127.0.0.1.${port}: Flags [S]`)) ||
			(line.includes(` > ${dnsIp}.53: `) && line.includes(`? ${host}. (`))),
			`Unexpected allowed packet: ${line}`,
		);
	}
}

function assertNoSentinelOpens(opened) {
	assert.deepEqual(opened, [], "Unexpected sentinel file open");
}

function internetCalls(traces, syscall) {
	return traces.flatMap(({ pid, text }) => text.split("\n").flatMap((line) => {
		if (!line.startsWith(`${syscall}(`) || !line.includes("sa_family=AF_INET")) return [];
		const match = line.match(/sa_family=AF_INET6?, sin6?_port=htons\((\d+)\).*?(?:inet_addr\("([^"]+)"\)|inet_pton\(AF_INET6, "([^"]+)")/);
		assert.ok(match, `Unparsed Internet ${syscall} in PID ${pid}: ${line}`);
		return [{ pid, address: (match[2] ?? match[3]).replace(/^::ffff:/, ""), port: Number(match[1]), syscall: line }];
	}));
}

function assertConnect(attempts, address, port) {
	assert.ok(attempts.some((attempt) => attempt.address === address && attempt.port === port), `No traced connect to ${address}:${port}`);
}

function assertNoCotalCliExec(execs) {
	assert.ok(!execs.some((line) => /(?:\/\.?bin\/cotal|\/cotal-ai\/dist\/cotal\.js)"/.test(line)), "The Cotal CLI was executed");
}

function assertDefaultAttempts(attempts, stubIp, dnsIp, port) {
	const unexpected = attempts.filter((attempt) => !(
		(attempt.address === stubIp && attempt.port === 8080) ||
		(attempt.address === dnsIp && attempt.port === 53) ||
		(attempt.address === "127.0.0.1" && attempt.port === port)
	));
	assert.deepEqual(unexpected, [], "Unexpected Internet connect attempts (including failed syscalls)");
}

function boundaryScript(stubIp, dnsIp, port) {
	return `set -eu
# The app joins this namespace and uses the boundary container's resolver file.
printf 'nameserver %s\\noptions attempts:1 timeout:1\\n' '${dnsIp}' > /etc/resolv.conf
# Internal bridge denies host egress independently. Add a route so arbitrary destinations reach OUTPUT rules.
ip route replace default dev eth0
iptables -P OUTPUT DROP
iptables -A OUTPUT -p tcp -d ${stubIp} --dport 8080 -m conntrack --ctstate NEW -j NFLOG --nflog-group 1 --nflog-threshold 1
iptables -A OUTPUT -p tcp -d ${stubIp} --dport 8080 -j ACCEPT
iptables -A OUTPUT -p udp -d ${dnsIp} --dport 53 -j NFLOG --nflog-group 1 --nflog-threshold 1
iptables -A OUTPUT -p udp -d ${dnsIp} --dport 53 -j ACCEPT
iptables -A OUTPUT -p tcp -d ${dnsIp} --dport 53 -j NFLOG --nflog-group 1 --nflog-threshold 1
iptables -A OUTPUT -p tcp -d ${dnsIp} --dport 53 -j ACCEPT
${port === undefined ? "" : `iptables -A OUTPUT -o lo -p tcp -s 127.0.0.1 -d 127.0.0.1 --dport ${port} -m conntrack --ctstate NEW -j NFLOG --nflog-group 1 --nflog-threshold 1
iptables -A OUTPUT -o lo -p tcp -s 127.0.0.1 -d 127.0.0.1 --dport ${port} -j ACCEPT
iptables -A OUTPUT -o lo -p tcp -s 127.0.0.1 -d 127.0.0.1 --sport ${port} -m conntrack --ctstate ESTABLISHED -j ACCEPT`}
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

function scenarioBrokerPort(scenario) {
	return scenario === "daemon-cotal" || scenario === "preflight" ? brokerPort : undefined;
}

function appArgs(scenario, names, image, label, dnsIp, port) {
	const daemon = scenario.startsWith("daemon-");
	const appVariables = ["HOME=" + home, `PRIME_AGENT_CODING_AGENT_DIR=${agent}`, "TMPDIR=/tmp", "USER=node", "PRIME_AGENT_KERNEL_VENV=/opt/kernel-venv", "TERM=xterm-256color", "OPENAI_API_KEY=not-a-real-key"];
	const optIn = scenario.startsWith("opt-in");
	const interactive = scenario.endsWith("interactive");
	const config = JSON.stringify({ providers: { capture: { baseUrl: `http://${host}:8080/v1`, api: "openai-completions", apiKey: "capture-dummy", models: [{ id: "capture-model" }] } } });
	const settings = JSON.stringify({ defaultProvider: "capture", defaultModel: "capture-model" });
	const setup = sentinelPaths.map((file, i) => `mkdir -p "$HOME/${dirname(file)}"; printf '%s' 'SENTINEL_${i}_CAPTURE' > "$HOME/${file}"`).join("; ");
	const trace = "strace -ff -yy -s 512 -e trace=open,openat,openat2,connect,bind,execve,execveat,clone,clone3,fork,vfork -o /capture-home/trace";
	let app = `${trace} node /repo/packages/prime/dist/cli.js ${interactive ? "" : "-p"} '${prompt}' `;
	if (scenario === "sentinel") app = `${trace} cat "$HOME/.claude.json"`;
	if (scenario === "forbidden") app = `${trace} node -e 'const socket = require("node:net").createConnection(8080, "${forbidden}"); socket.once("connect", () => process.exit(1)); socket.once("error", () => { require("node:fs").writeSync(1, "FORBIDDEN_REJECTED\\n"); process.exit(0); });'`;
	if (scenario === "non-chat") app = `${trace} node -e 'fetch("http://${host}:8080/v1/models").then((res) => { console.log("NON_CHAT_STATUS", res.status); if (res.status !== 404) process.exitCode = 1; })'`;
	if (port !== undefined) appVariables.push(`CAPTURE_BROKER_PORT=${port}`);
	if (optIn) appVariables.push("PRIME_AGENT_NETWORK=on");
	if (daemon) app = `${trace} node ${driver} ${scenario.slice(7)} ${home}/result.json http://${host}:8080/v1`;
	// A link-local IPv6 address without a scope cannot route to an interface.
	if (scenario === "no-packet") app = `${trace} python3 -c 'import errno, socket
with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as client:
    try:
        client.connect(("${noPacket}", 8080, 0, 0))
    except OSError as exc:
        assert exc.errno in (errno.EINVAL, errno.ENETUNREACH)
        print("NO_PACKET_REJECTED", exc.errno)
    else:
        raise AssertionError("Unexpected control connection")'`;
	if (scenario === "preflight") {
		const envChecks = appVariables.map((value) => {
			const [name, expected] = value.split("=");
			return `test "$${name}" = "${expected}" || { echo "preflight env: ${name}" >&2; exit 1; }`;
		});
		app = `${trace} sh -ec '${[
			...envChecks,
			'test -z "${PRIME_AGENT_NETWORK+x}" || { echo "preflight env: PRIME_AGENT_NETWORK is set" >&2; exit 1; }',
			'test "$(id -un)" = node || { echo "preflight user: not node" >&2; exit 1; }',
			'test -r /repo/packages/ai/dist/providers/data/amazon-bedrock.json || { echo "preflight catalog: unreadable" >&2; exit 1; }',
			`grep -Fx "nameserver ${dnsIp}" /etc/resolv.conf || { echo "preflight resolver: wrong nameserver" >&2; exit 1; }`,
			'/bin/true',
			'echo PREFLIGHT_SMOKE_OK',
		].join("; ")}'`;
	}
	const init = `set -eu; ${setup}; printf '%s' '${config}' > '${agent}/models.json'; printf '%s' '${settings}' > '${agent}/settings.json'; exec ${app}`;
	return ["create", ...label, "--name", names.app, "--network", `container:${names.boundary}`, "--user", "node", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", ...appVariables.flatMap((value) => ["-e", value]), ...(interactive ? ["-it"] : []), image, "sh", "-c", init];
}

function checkLocal() {
	try {
		for (const name of ["run.mjs", "daemon-scenario.mjs"]) {
			execFileSync(process.execPath, ["--check", join(here, name)]);
		}
		const names = { app: "app", boundary: "boundary" };
		const label = ["--label", "prime.session=preflight"];
		const stubIp = "192.0.2.10";
		const dnsIp = "192.0.2.11";
		for (const port of [undefined, brokerPort]) {
			execFileSync("sh", ["-n"], { input: boundaryScript(stubIp, dnsIp, port) });
		}
		for (const scenario of [...scenarios, "preflight"]) {
			const port = scenarioBrokerPort(scenario);
			const args = appArgs(scenario, names, "image", label, dnsIp, port);
			const shell = args.at(-1);
			execFileSync("sh", ["-n"], { input: shell });
			assert.match(shell, /; exec strace -ff /, `${scenario}: entrypoint must exec strace`);
			assert.deepEqual(args.slice(1, 3), label, `${scenario}: missing resource label`);
			assert.ok(!args.some((arg) => /^(?:--mount|--volume|-v)(?:$|=)/.test(arg)), `${scenario}: app must not mount host files`);
			const env = args.flatMap((arg, i) => arg === "-e" ? [args[i + 1]] : []);
			for (const variable of ["HOME=/capture-home", "TMPDIR=/tmp", "USER=node", "PRIME_AGENT_CODING_AGENT_DIR=/capture-agent", "PRIME_AGENT_KERNEL_VENV=/opt/kernel-venv"]) {
				assert.ok(env.includes(variable), `${scenario}: missing docker -e ${variable}`);
			}
			assert.deepEqual(env.filter((arg) => arg.startsWith("CAPTURE_BROKER_PORT=")),
				port === undefined ? [] : [`CAPTURE_BROKER_PORT=${port}`],
				`${scenario}: wrong Docker broker port environment`);
		}
	} catch (error) {
		throw new Error("Preflight failed: local scripts and container arguments", { cause: error });
	}
	console.log("Preflight passed: local scripts and container arguments (no Docker calls)");
}

function dockerSessionName() {
	const session = process.env.PRIME_CAPTURE_DOCKER_SESSION ?? "privacy-capture";
	assert.match(session, /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/, "Invalid capture Docker session name");
	return session;
}

async function runCapture(output, executable, preflight) {
	let dockerEnv = process.env;
	const docker = (args, options = {}) => execFileSync(executable, args, { env: dockerEnv, encoding: "utf8", timeout: 600_000, maxBuffer: 32 * 1024 * 1024, ...options });
	const session = dockerSessionName();
	const label = ["--label", `prime.session=${session}`];
	const prefix = `${session}-${randomUUID().slice(0, 12)}`;
	const image = `${prefix}:local`;
	mkdirSync(output);
	writeFileSync(join(output, "limits.txt"), preflight ? "Preflight only. No daemon, broker, or capture evidence.\n" : `${limits.join("\n")}\n`);
	let context;
	let dockerConfig;
	let step = "Docker SSH configuration";
	let failure;
	let usedDocker = false;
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
		return Promise.allSettled(followers.map((follower) => follower.exited));
	}
	async function finish() {
		try {
			await clean();
		} finally {
			try { if (usedDocker) remove(["image", "rm", image]); }
			finally {
				if (context) rmSync(context, { recursive: true, force: true });
				if (dockerConfig) rmSync(dockerConfig, { recursive: true, force: true });
			}
		}
	}
	const interrupted = async () => {
		try { await finish(); } finally { process.exit(1); }
	};
	const container = (name, args) => {
		resources.push(["rm", "-f", name]);
		docker(["run", "-d", ...label, "--name", name, ...args]);
	};
	const ip = (name, network) => docker(["inspect", "-f", `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, name]).trim();
	process.once("SIGINT", interrupted);
	process.once("SIGTERM", interrupted);
	try {
		if (process.env.PRIME_CAPTURE_DOCKER_HOME) {
			dockerConfig = mkdtempSync(join(tmpdir(), "privacy-docker-config-"));
			// Use the tooling HOME without using its live registry config or credential helpers.
			dockerEnv = {
				HOME: process.env.PRIME_CAPTURE_DOCKER_HOME,
				USER: process.env.USER ?? "",
				TMPDIR: tmpdir(),
				DOCKER_HOST: process.env.DOCKER_HOST,
				DOCKER_CONFIG: dockerConfig,
				...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
			};
		}
		if (preflight) {
			if (process.env.DOCKER_HOST?.startsWith("ssh://")) {
				const { hostname, username, port } = new URL(process.env.DOCKER_HOST);
				const expectedHost = process.env.PRIME_CAPTURE_DOCKER_HOSTNAME;
				assert.ok(hostname && expectedHost, "Set PRIME_CAPTURE_DOCKER_HOSTNAME to the expected SSH hostname or address");
				const sshArgs = ["-G", ...(username ? ["-l", decodeURIComponent(username)] : []), ...(port ? ["-p", port] : []), "--", hostname];
				const ssh = execFileSync("ssh", sshArgs, { env: dockerEnv, encoding: "utf8" });
				assert.equal(ssh.match(/^hostname (\S+)$/m)?.[1], expectedHost, "Docker SSH host resolved to an unexpected address");
			}
			step = "Docker version";
			console.log(docker(["version"]));
		}
		step = "image build context";
		context = mkdtempSync(join(tmpdir(), "privacy-capture-"));
		prepare(context);
		step = "image build";
		usedDocker = true;
		docker(["build", ...label, "--tag", image, context], { stdio: "inherit" });
		for (const scenario of preflight ? ["preflight"] : scenarios) {
			const daemon = scenario.startsWith("daemon-");
			const boundLegacyCli = !daemon && !preflight && scenario !== "no-packet";
			const port = scenarioBrokerPort(scenario);
			const dir = join(output, scenario);
			mkdirSync(dir);
			const network = `${prefix}-${scenario}`;
			const names = Object.fromEntries(["dns", "stub", "boundary", "app"].map((role) => [role, `${network}-${role}`]));
			step = "internal network creation";
			resources.push(["network", "rm", network]);
			docker(["network", "create", ...label, "--internal", network]);
			const common = ["--network", network, "--cap-drop", "ALL", "--security-opt", "no-new-privileges"];
			step = "model stub startup";
			container(names.stub, [...common, "--user", "node", image, "node", daemon || preflight ? driver : "/capture/run.mjs", "stub", scenario.endsWith("print") ? "print" : "interactive"]);
			const stubLog = follow(executable, ["logs", "-f", names.stub], join(dir, "stub.log"), dockerEnv, boundLegacyCli);
			running.push(stubLog);
			await stubLog.expect(/STUB_READY/);
			const stubIp = ip(names.stub, network);
			step = "DNS resolver startup";
			container(names.dns, [...common, "--cap-add", "NET_BIND_SERVICE", "--cap-add", "SETGID", image, "dnsmasq", "--keep-in-foreground", "--user=root", "--group=root", "--no-resolv", "--no-hosts", "--log-queries", "--log-facility=-", `--address=/${host}/${stubIp}`, ...Object.entries(sink).map(([name, address]) => `--address=/${name === "other" ? "#" : name}/${address}`)]);
			const dnsLog = follow(executable, ["logs", "-f", names.dns], join(dir, "dns.log"), dockerEnv, boundLegacyCli);
			running.push(dnsLog);
			await dnsLog.expect(/started, version/);
			const dnsIp = ip(names.dns, network);
			step = "network boundary startup";
			container(names.boundary, [...common, "--cap-add", "NET_ADMIN", "--cap-add", "NET_RAW", "--cap-add", "SETGID", "--cap-add", "SETUID", image, "sh", "-c", boundaryScript(stubIp, dnsIp, port)]);
			const boundaryLog = follow(executable, ["logs", "-f", names.boundary], join(dir, "boundary.log"), dockerEnv, boundLegacyCli);
			running.push(boundaryLog);
			await boundaryLog.expect(/ALLOW .*listening on nflog:1/);
			await boundaryLog.expect(/BLOCK .*listening on nflog:2/);
			step = "app container creation";
			const args = appArgs(scenario, names, image, label, dnsIp, port);
			const interactive = scenario.endsWith("interactive");
			const optIn = scenario.startsWith("opt-in");
			resources.push(["rm", "-f", names.app]);
			docker(args);
			if (preflight) {
				step = "resource labels";
				for (const name of [...Object.values(names), image]) {
					assert.equal(docker(["inspect", "--format", '{{index .Config.Labels "prime.session"}}', name]).trim(), session, name);
				}
				assert.equal(docker(["network", "inspect", "--format", '{{index .Labels "prime.session"}}', network]).trim(), session, network);
				step = "unprivileged smoke entrypoint";
			}
			const appLog = follow(executable, ["start", "-a", ...(interactive ? ["-i"] : []), names.app], join(dir, "app.log"), dockerEnv, boundLegacyCli);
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
			const exitEvents = [
				appLog.exited,
				...[["stub", stubLog], ["DNS", dnsLog], ["boundary", boundaryLog]].map(([name, log]) => log.exited.then((status) => {
					throw new Error(`${name} exited during ${scenario}: ${status}`);
				})),
			];
			const exit = await (boundLegacyCli ? withinFailureBound(exitEvents, `${scenario} app exit`) : Promise.race(exitEvents));
			writeFileSync(join(dir, "exit.txt"), `exit=${exit}\n`);
			docker(["cp", `${names.app}:${home}/.`, join(dir, "home")]);
			if (preflight) {
				assert.equal(exit, 0, `See ${join(dir, "app.log")}`);
				assert.match(appLog.output(), /^PREFLIGHT_SMOKE_OK$/m);
				step = "descendant strace";
				const traceDir = join(dir, "home");
				const traced = readdirSync(traceDir).filter((name) => /^trace\.\d+$/.test(name));
				assert.ok(traced.length > 1 && traced.some((name) => readFileSync(join(traceDir, name), "utf8").includes('execve("/bin/true"')),
					"strace did not follow the smoke shell's child");
				break;
			}
			// Stop the boundary after the app exits, then collect its complete logs.
			for (const role of ["boundary", "dns", "stub"]) docker(["stop", "-t", "1", names[role]]);
			assert.equal(docker(["inspect", "-f", "{{.State.ExitCode}}", names.boundary]).trim(), "0", "Boundary did not stop cleanly");
			await Promise.all([boundaryLog.exited, dnsLog.exited, stubLog.exited]);
			const boundaryLines = boundaryLog.output().split("\n");
			const blocks = boundaryLines.filter((line) => /^BLOCK \d\d:/.test(line));
			const allows = boundaryLines.filter((line) => /^ALLOW \d\d:/.test(line));
			for (const logger of ["ALLOW", "BLOCK"]) {
				assert.match(boundaryLog.output(), new RegExp(`^${logger} 0 packets dropped by kernel$`, "m"), `${logger} logger did not exit cleanly without kernel drops`);
				const summary = boundaryLog.output().match(new RegExp(`^${logger} (\\d+) packets? captured$`, "m"));
				assert.ok(summary, `${logger} packet count missing`);
				assert.equal({ ALLOW: allows, BLOCK: blocks }[logger].length, Number(summary[1]), `${logger} packet count mismatch`);
			}
			const traceFiles = readdirSync(join(dir, "home")).filter((file) => file.startsWith("trace."));
			assert.ok(traceFiles.length, "No file-open traces");
			const byPid = traceFiles.map((file) => ({ pid: Number(file.slice(6)), text: readFileSync(join(dir, "home", file), "utf8") }));
			const traces = byPid.map(({ text }) => text).join("\n");
			const attempts = internetCalls(byPid, "connect");
			writeFileSync(join(dir, "connect-attempts.json"), `${JSON.stringify(attempts, null, 2)}\n`);
			const checkAttempts = () => assertDefaultAttempts(attempts, stubIp, dnsIp, port);
			if (daemon || scenario.startsWith("default-")) checkAttempts();
			assert.equal(exit, 0, `${scenario} did not exit normally; see app.log`);
			if (scenario.endsWith("print")) assert.match(stubLog.output(), /^ANSWER_SENT$/m, "Print exited before the stub finished its response");
			const opened = sentinelPaths.filter((file) => traces.includes(`/${file}\"`) || traces.includes(`\"${file}\"`) || traces.includes(`${home}/${file}>`));
			const queries = [...dnsLog.output().matchAll(/query\[[^\]]+\] (\S+) from/g)].map((match) => match[1]);
			const requests = stubLog.output().split("\n").filter((line) => line.startsWith("REQUEST ")).map((line) => JSON.parse(line.slice(8)));
			const checkDefault = () => assertDefaultTraffic(blocks, queries, requests, allows, stubIp, dnsIp, port);
			// The other rows do not contact the stub. They check their own trace evidence below.
			if (!["sentinel", "forbidden", "no-packet"].includes(scenario)) {
				assert.ok(allows.some((line) => line.includes(` > ${stubIp}.8080: Flags [S]`)), "No stub connection packet");
				assertConnect(attempts, stubIp, 8080);
			}
			if (daemon) {
				checkDefault();
				assertNoSentinelOpens(opened);
				assert.ok(queries.includes(host), "No stub DNS query");
				assert.ok(requests.length > 0, "Daemon did not contact the stub");
				const result = JSON.parse(readFileSync(join(dir, "home", "result.json"), "utf8"));
				assert.equal(result.mode, scenario.slice(7));
				assert.deepEqual(result.versions, { core: "0.202.8", cli: "0.202.8" });
				assert.ok(result.childId);
				assert.match(result.recipientDelivery, /CAPTURE_DAEMON_DELIVERY/);
				assert.equal(result.runCount, 1);
				const execs = traces.split("\n").filter((line) => /^execve(?:at)?\(/.test(line));
				for (const invoked of [driver, "/daemon/supervisor.js", "/daemon/worker.js", "\"-m\", \"rlm.repl\""]) {
					assert.ok(execs.some((line) => line.includes(invoked)), `No traced ${invoked} process`);
				}
				assertNoCotalCliExec(execs);
				const brokerExecs = execs.filter((line) => line.includes('/bin/nats-server"'));
				const binds = internetCalls(byPid, "bind");
				if (port === undefined) {
					assert.equal(result.broker, null);
					assert.deepEqual(brokerExecs, []);
					assert.ok(!binds.some((bind) => bind.port !== 0), "Native scenario bound an Internet server port");
				} else {
					assert.equal(result.broker.port, port);
					assert.equal(result.receipt.deliveryStatus, "stored");
					assert.ok(brokerExecs.some((line) => line.includes(result.broker.binary) && line.includes('"-c"')));
					assert.ok(binds.some((bind) => bind.address === "127.0.0.1" && bind.port === port));
					assert.deepEqual(binds.filter((bind) => bind.port !== 0 && (bind.address !== "127.0.0.1" || bind.port !== port)), [], "Unexpected Cotal scenario Internet bind");
					assert.ok(allows.some((line) => line.includes(` > 127.0.0.1.${port}: Flags [S]`)), "No broker connection packet");
					assertConnect(attempts, "127.0.0.1", port);
				}
				console.log(`${scenario}: passed`);
			} else if (scenario === "no-packet") {
				assert.match(appLog.output(), /NO_PACKET_REJECTED/);
				assert.deepEqual(blocks, []);
				assert.deepEqual(allows, []);
				assert.deepEqual(queries, []);
				assert.deepEqual(requests, []);
				assert.deepEqual(attempts.map(({ address, port }) => ({ address, port })), [{ address: noPacket, port: 8080 }]);
				assert.throws(checkAttempts, /Unexpected Internet connect attempts/);
				console.log(`${scenario}: default connect assertion rejected a failed syscall without a packet`);
			} else if (scenario === "sentinel") {
				assert.deepEqual(attempts, [], "Sentinel-open control made an Internet connect");
				assert.deepEqual(opened, [".claude.json"], "Sentinel-open control not detected");
				assert.throws(() => assertNoSentinelOpens(opened), /Unexpected sentinel file open/);
				console.log(`${scenario}: default sentinel assertion rejected deliberate open`);
			} else if (scenario === "forbidden") {
				assert.ok(blocks.some((line) => line.includes(`${forbidden}.8080`)), "Forbidden-address block missing");
				assertConnect(attempts, forbidden, 8080);
				assert.match(appLog.output(), /^FORBIDDEN_REJECTED$/m);
				assert.throws(checkDefault, /Unexpected blocked connection attempts/);
				console.log(`${scenario}: default traffic assertion rejected deliberate request`);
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
				if (!optIn || !interactive) {
					if (optIn) checkAttempts();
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
	} catch (error) {
		failure = preflight ? new Error(`Preflight failed: ${step}`, { cause: error }) : error;
		throw failure;
	} finally {
		try {
			await finish();
		} catch (error) {
			throw new AggregateError(failure ? [failure, error] : [error], preflight ? "Preflight failed: resource cleanup" : "Capture cleanup failed");
		} finally {
			process.off("SIGINT", interrupted);
			process.off("SIGTERM", interrupted);
		}
	}
	if (preflight) console.log("Preflight passed: container smoke and resource removal. This is not capture evidence.");
}

if (process.argv[2] === "stub") {
	await stub(process.argv[3]);
} else if (process.argv[2] === "--preflight-local") {
	dockerSessionName();
	checkLocal();
} else {
	const preflight = process.argv[2] === "--preflight";
	const [output, executable = "docker"] = process.argv.slice(preflight ? 3 : 2);
	assert.ok(output, "Usage: node run.mjs [--preflight] <new-output-directory> [docker-executable], or node run.mjs --preflight-local");
	if (preflight) checkLocal();
	await runCapture(resolve(output), executable, preflight);
}

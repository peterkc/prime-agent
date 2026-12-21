import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_AGENT_DIR, ENV_PREFIX, ENV_PRODUCT_HOME, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const runtime = fileURLToPath(new URL("../runtime", import.meta.url));
const venvVariable = `${ENV_PREFIX}_KERNEL_VENV`;
const pythonVariable = `${ENV_PREFIX}_KERNEL_PYTHON`;
let dir: string;
let path: string;
let log: string;

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "prime-kernel-setup-")));
	path = join(dir, "bin");
	log = join(dir, "uv.log");
	for (const name of ["home", "agent", "bin"]) mkdirSync(join(dir, name));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function uvStub() {
	writeFileSync(
		join(path, "uv"),
		`#!/bin/sh\nprintf '%s\\n' "$PWD" "$UV_PROJECT_ENVIRONMENT" "$@" > "${log}"\n/bin/mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"\n: > "$UV_PROJECT_ENVIRONMENT/bin/python"\n`,
		{ mode: 0o700 },
	);
}

function cli(args: string[], venv?: string, input = "", overrides: NodeJS.ProcessEnv = {}) {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: join(dir, "home"),
		PATH: path,
		[ENV_AGENT_DIR]: join(dir, "agent"),
		...overrides,
	};
	delete env[pythonVariable];
	if (overrides[ENV_PRODUCT_HOME] === undefined) delete env[ENV_PRODUCT_HOME];
	if (venv === undefined) delete env[venvVariable];
	else env[venvVariable] = venv;
	return spawnSync(process.execPath, [entry, ...args], { env, cwd: dir, input, encoding: "utf8", timeout: 10_000 });
}

describe("kernel setup", () => {
	it.each(["default", "product-home", "agent-dir", "override"] as const)(
		"AC-22: kernel setup uses the %s environment",
		(mode) => {
			uvStub();
			const sharedVenv = join(dir, "home", ".prime", "agent", "kernel-venv");
			mkdirSync(join(sharedVenv, "bin"), { recursive: true });
			const marker = join(sharedVenv, "bin", "python");
			writeFileSync(marker, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
			writeFileSync(join(sharedVenv, "pyvenv.cfg"), "shared venv marker");
			const snapshot = () =>
				readdirSync(sharedVenv, { recursive: true, withFileTypes: true })
					.map((entry) => {
						const path = join(entry.parentPath, entry.name);
						return [path, statSync(path).mode, entry.isFile() ? readFileSync(path, "utf8") : null] as const;
					})
					.sort(([a], [b]) => a.localeCompare(b));
			const before = snapshot();
			const expected =
				mode === "override"
					? join(dir, "custom-venv")
					: join(dir, mode === "product-home" ? "alternate" : "home/.pi-agent", "kernel-venv");
			const args =
				mode === "agent-dir"
					? ["--agent-dir", "unused", "kernel", "setup", "--agent-dir", "other-agent"]
					: ["kernel", "setup"];
			const result = cli(args, mode === "override" ? "custom-venv" : undefined, "", {
				[ENV_AGENT_DIR]: undefined,
				[ENV_PRODUCT_HOME]: mode === "product-home" ? join(dir, "alternate") : undefined,
			});
			expect(snapshot()).toEqual(before);
			expect(result.status, result.stderr).toBe(0);
			expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
				runtime,
				expected,
				"sync",
				"--locked",
				"--python",
				"3.14",
			]);
			expect(existsSync(join(expected, "bin", "python"))).toBe(true);
		},
	);

	it("AC-30: missing uv reports its installation page without creating a venv", () => {
		const result = cli(["kernel", "setup"]);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/uv is missing/i);
		expect(result.stderr).toContain("https://docs.astral.sh/uv/getting-started/installation/");
		expect(existsSync(join(dir, "home", ".pi-agent", "kernel-venv"))).toBe(false);
	});

	it.each([undefined, "empty entry"])("AC-30: ignores cwd uv with PATH case %s", (mode) => {
		writeFileSync(join(dir, "uv"), `#!/bin/sh\n: > '${log}'\n`, { mode: 0o700 });
		const result = cli(["kernel", "setup"], undefined, "", { PATH: mode ? `${path}${delimiter}` : undefined });
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/uv is missing/i);
		expect(existsSync(log)).toBe(false);
	});

	it("AC-30: does not pass the terminal resume token to uv", () => {
		writeFileSync(join(path, "uv"), `#!/bin/sh\nprintf '%s' "\${OSC7577_TOKEN+x}" > '${log}'\n`, { mode: 0o700 });
		const result = cli(["kernel", "setup"], undefined, "", { OSC7577_TOKEN: "fixture-token" });
		expect(result.status, result.stderr).toBe(0);
		expect(readFileSync(log, "utf8")).toBe("");
	});

	it("AC-30: reports the signal when uv is terminated", () => {
		writeFileSync(join(path, "uv"), '#!/bin/sh\nkill -TERM "$$"\n', { mode: 0o700 });
		const result = cli(["kernel", "setup"]);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("SIGTERM");
	});

	it("AC-30: extra arguments fail before invoking uv", () => {
		uvStub();
		const result = cli(["kernel", "setup", "extra"]);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/Usage:.*kernel setup/);
		expect(existsSync(log)).toBe(false);
		expect(existsSync(join(dir, "home", ".pi-agent", "kernel-venv"))).toBe(false);
	});

	it.each([true, false])("AC-30: session startup with uv=%s does not install or warn", (withUv) => {
		if (withUv) uvStub();
		const result = cli(
			["--mode", "rpc", "--offline", "--no-session"],
			undefined,
			'{"type":"get_state","id":"state"}\n',
		);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain('"id":"state"');
		expect(result.stdout + result.stderr).not.toMatch(/kernel setup|uv is missing|install.*uv/i);
		expect(existsSync(log)).toBe(false);
		expect(existsSync(join(dir, "home", ".pi-agent", "kernel-venv"))).toBe(false);
	});

	function seedPythonSkill(skillsRoot: string, name: string, returnValue: string) {
		const importName = name.replaceAll("-", "_");
		const skillDir = join(skillsRoot, name);
		mkdirSync(join(skillDir, "src", importName), { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			`---\nname: ${name}\ndescription: Fixture Python skill ${name}\n---\nUse \`import ${importName}\`.\n`,
		);
		writeFileSync(
			join(skillDir, "pyproject.toml"),
			`[project]\nname = "${name}"\nversion = "0.1.0"\nrequires-python = ">=3.11"\n\n[build-system]\nrequires = ["hatchling==1.33.0"]\nbuild-backend = "hatchling.build"\n\n[tool.hatch.build.targets.wheel]\npackages = ["src/${importName}"]\n`,
		);
		writeFileSync(
			join(skillDir, "src", importName, "__init__.py"),
			`def ping() -> str:\n    return ${JSON.stringify(returnValue)}\n`,
		);
		return skillDir;
	}

	function uvRecorderStub(callsLog: string, constraintsCopy: string, extraBody = "", excludesCopy = "") {
		writeFileSync(
			join(path, "uv"),
			`#!/bin/sh
printf '%s\\n' "$*" >> "${callsLog}"
if [ "$1" = "sync" ]; then
  /bin/mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"
  : > "$UV_PROJECT_ENVIRONMENT/bin/python"
  exit 0
fi
if [ "$1" = "pip" ] && [ "$2" = "freeze" ]; then
  printf 'dill==0.4.1\\nmcp==2.0.0\\ntyro==0.9.0\\n'
  exit 0
fi
prev=""
target=""
for arg in "$@"; do
  if [ "$prev" = "--constraints" ]; then
    /bin/cp "$arg" "${constraintsCopy}"
  fi
  if [ "$prev" = "--excludes" ] && [ -n "${excludesCopy}" ]; then
    /bin/cp "$arg" "${excludesCopy}"
  fi
  if [ "$prev" = "--target" ]; then
    target="$arg"
  fi
  prev="$arg"
done
if [ -n "$target" ]; then
  /bin/mkdir -p "$target"
  printf '%s\\n' "$*" >> "$target/installed.log"
fi
${extraBody}
exit 0
`,
			{ mode: 0o700 },
		);
	}

	it("AC-7: kernel setup resolves project trust via native hooks, matches session skill discovery, builds per-skill pkg/deps sites atomically, and prunes only missing baseDirs", () => {
		const homeDir = join(dir, "home");
		const agentDir = join(dir, "agent");
		const productDir = join(dir, "product");
		const projectA = join(dir, "project-a");
		const projectB = join(dir, "project-b");
		const callsLog = join(dir, "uv-calls.log");
		const constraintsCopy = join(dir, "constraints.txt");
		const excludesCopy = join(dir, "excludes.txt");
		mkdirSync(projectA, { recursive: true });
		mkdirSync(projectB, { recursive: true });

		// Global skills: user dir, ~/.agents/skills, relative settings path, and a disabled skill via ! pattern.
		const userSkill = seedPythonSkill(join(agentDir, "skills"), "sample-tool", "from-user");
		const agentsSkill = seedPythonSkill(join(homeDir, ".agents", "skills"), "agents-tool", "from-agents");
		const customSkill = seedPythonSkill(join(agentDir, "extra-skills"), "settings-tool", "from-settings");
		const disabledSkill = seedPythonSkill(join(agentDir, "skills"), "disabled-tool", "disabled");
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ skills: ["./extra-skills", "!skills/disabled-tool"] }),
		);

		// Project A skills: an override of sample-tool plus a project-only skill.
		const projectAOverride = seedPythonSkill(join(projectA, ".prime", "agent", "skills"), "sample-tool", "from-a");
		const projectASkill = seedPythonSkill(join(projectA, ".prime", "agent", "skills"), "proj-a-tool", "from-a");
		// Project B skill.
		const projectBSkill = seedPythonSkill(join(projectB, ".prime", "agent", "skills"), "proj-b-tool", "from-b");

		uvRecorderStub(callsLog, constraintsCopy, "", excludesCopy);

		const runIn = (cwd: string) =>
			spawnSync(process.execPath, [entry, "kernel", "setup"], {
				cwd,
				env: {
					...process.env,
					HOME: homeDir,
					PATH: path,
					[ENV_AGENT_DIR]: agentDir,
					[ENV_PRODUCT_HOME]: productDir,
					[venvVariable]: join(dir, "test-venv"),
				},
				encoding: "utf8",
				timeout: 10_000,
			});

		const siteFor = (skillDir: string) => {
			const hash = createHash("sha256").update(realpathSync(skillDir)).digest("hex").slice(0, 16);
			return join(productDir, "project-skills", "py3.14", hash);
		};

		// 1. Saved trust=true + denying global project_trust hook must refuse project A skills.
		new ProjectTrustStore(agentDir).set(projectA, true);
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(
			join(agentDir, "extensions", "trust-policy.js"),
			'export default function (pi) { pi.on("project_trust", () => ({ trusted: "no" })); }\n',
		);
		const denied = runIn(projectA);
		expect(denied.status, denied.stderr).toBe(0);
		const deniedCalls = readFileSync(callsLog, "utf8");
		expect(deniedCalls).toContain(`--editable ${userSkill}`);
		expect(deniedCalls).toContain(`--editable ${agentsSkill}`);
		expect(deniedCalls).toContain(`--editable ${customSkill}`);
		expect(deniedCalls).not.toContain(disabledSkill);
		expect(deniedCalls).not.toContain(projectAOverride);
		expect(deniedCalls).not.toContain(projectASkill);
		expect(deniedCalls).toContain("--constraints");
		expect(readFileSync(constraintsCopy, "utf8")).toContain("mcp==2.0.0");

		// 2. Approving global project_trust hook builds per-skill pkg/ (--no-deps) + deps/ (--constraints --excludes) with source.json={baseDir}.
		rmSync(callsLog);
		writeFileSync(
			join(agentDir, "extensions", "trust-policy.js"),
			'export default function (pi) { pi.on("project_trust", () => ({ trusted: "yes" })); }\n',
		);
		const approvedA = runIn(projectA);
		expect(approvedA.status, approvedA.stderr).toBe(0);
		const siteAOverride = siteFor(projectAOverride);
		const siteASkill = siteFor(projectASkill);
		expect(existsSync(join(siteAOverride, "pkg", "installed.log"))).toBe(true);
		expect(readFileSync(join(siteAOverride, "pkg", "installed.log"), "utf8")).toContain("--no-deps");
		expect(existsSync(join(siteAOverride, "deps", "installed.log"))).toBe(true);
		expect(readFileSync(join(siteAOverride, "deps", "installed.log"), "utf8")).toContain("--excludes");
		expect(readFileSync(excludesCopy, "utf8")).toContain("prime-agent-runtime");
		expect(readFileSync(excludesCopy, "utf8")).toContain("mcp");
		expect(JSON.parse(readFileSync(join(siteAOverride, "source.json"), "utf8"))).toEqual({
			baseDir: realpathSync(projectAOverride),
		});
		expect(existsSync(join(siteASkill, "pkg", "installed.log"))).toBe(true);

		// 3. Running setup in project B installs project B per-skill site without removing project A's live sites.
		rmSync(callsLog);
		const approvedB = runIn(projectB);
		expect(approvedB.status, approvedB.stderr).toBe(0);
		const siteB = siteFor(projectBSkill);
		expect(existsSync(join(siteB, "pkg", "installed.log"))).toBe(true);
		expect(existsSync(join(siteAOverride, "pkg", "installed.log"))).toBe(true);
		const callsB = readFileSync(callsLog, "utf8");
		expect(callsB).toContain(`--editable ${userSkill}`);
		expect(callsB).toContain(`--editable ${agentsSkill}`);

		// 4. Removing projectBSkill's directory and rerunning setup (even with zero skills) prunes only the missing baseDir site.
		rmSync(projectBSkill, { recursive: true, force: true });
		rmSync(join(agentDir, "skills"), { recursive: true, force: true });
		rmSync(join(agentDir, "extra-skills"), { recursive: true, force: true });
		rmSync(join(homeDir, ".agents"), { recursive: true, force: true });
		const pruned = runIn(projectB);
		expect(pruned.status, pruned.stderr).toBe(0);
		expect(existsSync(siteB)).toBe(false);
		expect(existsSync(siteAOverride)).toBe(true);
	});

	it("AC-7: kernel setup exits promptly when an extension keeps a timer alive, reports extension load errors, and formats empty freeze stderr", () => {
		const agentDir = join(dir, "agent");
		const callsLog = join(dir, "uv-calls.log");
		const constraintsCopy = join(dir, "constraints.txt");
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		// Ref'd timer would hang the CLI forever unless kernel setup forces exit.
		writeFileSync(
			join(agentDir, "extensions", "keepalive.js"),
			"export default function () { setInterval(() => {}, 60000); }\n",
		);
		writeFileSync(
			join(agentDir, "extensions", "broken.js"),
			'export default function () { throw new Error("boom-from-broken-ext"); }\n',
		);
		uvRecorderStub(callsLog, constraintsCopy);

		const ok = cli(["kernel", "setup"], join(dir, "test-venv"));
		expect(ok.error).toBeUndefined();
		expect(ok.status, ok.stderr).toBe(0);
		expect(ok.stderr).toContain("Failed to load extension");
		expect(ok.stderr).toContain("boom-from-broken-ext");

		// Empty stderr on uv pip freeze failure falls back to exit code instead of blank detail.
		seedPythonSkill(join(agentDir, "skills"), "freeze-check", "ok");
		writeFileSync(
			join(path, "uv"),
			`#!/bin/sh
if [ "$1" = "sync" ]; then
  /bin/mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"
  : > "$UV_PROJECT_ENVIRONMENT/bin/python"
  exit 0
fi
if [ "$1" = "pip" ] && [ "$2" = "freeze" ]; then
  exit 7
fi
exit 0
`,
			{ mode: 0o700 },
		);
		const freezeFailed = cli(["kernel", "setup"], join(dir, "test-venv"));
		expect(freezeFailed.status).toBe(1);
		expect(freezeFailed.stderr).toContain("uv exited with code 7");
	});

	it("AC-7: kernel setup tries every discovered Python skill and exits nonzero naming each failed skill and its error", () => {
		const agentDir = join(dir, "agent");
		const callsLog = join(dir, "uv-calls.log");
		const constraintsCopy = join(dir, "constraints.txt");
		seedPythonSkill(join(agentDir, "skills"), "alpha-broken", "broken");
		seedPythonSkill(join(agentDir, "skills"), "beta-good", "good");
		uvRecorderStub(
			callsLog,
			constraintsCopy,
			`case "$*" in
  *alpha-broken*)
    echo "simulated wheel build error" >&2
    exit 2
    ;;
esac`,
		);

		const result = cli(["kernel", "setup"]);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("alpha-broken");
		expect(result.stderr).toContain("simulated wheel build error");
		const recorded = readFileSync(callsLog, "utf8");
		expect(recorded).toContain("alpha-broken");
		expect(recorded).toContain("beta-good");
	});
});

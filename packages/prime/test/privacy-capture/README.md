# Privacy capture

This manual check runs the built `prime-agent` in a disposable Linux network namespace. It does not use a real model provider or the user's configuration. It is not part of the default test suite.

## Run

Use Node 26 and a local Linux Docker engine that supports netfilter NFLOG and `strace` of a child process. Set `DOCKER_HOST` to the selected engine's socket if it is not your default. The runner does not start or configure Docker. Install `uv` for the offline export of the locked Python requirements. The socket is never mounted in a container. The runner works with a remote Docker engine: it sets the resolver inside the capture network and copies results back with `docker cp`. On a shared engine, set `PRIME_CAPTURE_DOCKER_SESSION` to your registered session name. The runner uses it in resource names and in the `prime.session` label.

From the repository root, use a disposable HOME and TMPDIR and run:

```sh
npm ci --ignore-scripts
node scripts/hydrate-pinned-model-data.mjs
npm run build:offline
node packages/prime/test/privacy-capture/run.mjs /tmp/prime-capture-results
```

The output directory must not exist. An optional second argument is the Docker executable path. Image construction uses the pinned public base image, distribution tools and Python interpreter. It installs npm packages with `npm ci --ignore-scripts`, including both Cotal 0.202.8 pins and the optional broker for the image platform. It includes dev dependencies for the test tools, so it does not match a production install. It installs hash-checked Python wheels from the workspace runtime lock without resolving dependencies. The scenarios install and download nothing. The runner copies built workspace outputs and package metadata into a temporary build context. It does not mount the checkout or host HOME. Each scenario gets fresh containers, an internal network and a synthetic HOME; the runner removes its containers, networks and image tag at the end or on failure. Docker may retain build cache layers.

## Preflight

Use `node packages/prime/test/privacy-capture/run.mjs --preflight-local` to check Node and shell syntax, container arguments and the absence of host mounts without Docker.

Before a full capture, use `--preflight <new-output-directory> [docker-executable]`. It builds the same image and checks the resource labels, app environment, catalog access and resolver file from the unprivileged app. It traces a trivial child and removes its resources. It does not start Prime or a broker and produces no capture evidence.

For a Docker engine over SSH, set `DOCKER_HOST` to its `ssh://` URL and pass the absolute Docker executable path. Set `PRIME_CAPTURE_DOCKER_HOSTNAME` to the expected SSH hostname or address for preflight. If the SSH config lives outside the runner’s HOME, set `PRIME_CAPTURE_DOCKER_HOME` to the HOME that holds it. Only the Docker and SSH clients use that HOME, with a disposable Docker client config that does not read the operator’s registry configuration.

## Boundary and checks

The application uses the unprivileged `node` account, drops all capabilities, and has `no-new-privileges`. `strace` traces its own child and descendants without an added capability. The separate boundary container holds the shared network namespace. It adds an IPv4 route so attempts to arbitrary destinations reach its netfilter OUTPUT rules, but the internal Docker network has no external route. It permits DNS to the local resolver and HTTP to the stub. Only the configured Cotal scenario permits TCP to the broker on `127.0.0.1:14222`. It logs allowed new connections and DNS packets, including datagrams, and logs and rejects other packets. The syscall trace checks Internet `connect` calls even when the kernel sends no packet. Locally generated TCP resets are allowed back to the app over loopback so rejected connects fail promptly. Before collection, both NFLOG loggers stop gracefully and report zero kernel drops. Only the boundary has the network administration and capture capabilities. Its additional SETUID and SETGID capabilities allow tcpdump's standard identity setup. The resolver needs NET_BIND_SERVICE and SETGID. The resolver logs every query and returns synthetic non-routable addresses for other names. No query is forwarded to the internet. No proxy setting is required.

The runner checks:

- Default interactive and print runs configure a dummy OpenAI key to make catalog refresh eligible, send one prompt to the stub and exit successfully. The stub logs every request before parsing its body. It records the chat prompt and rejects other requests. DNS and every allowed packet must match the stub traffic. The file-open trace does not contain any of the four credential sentinels.
- The configured Cotal run starts a fresh authenticated standalone broker with the bundled raw binary and a disposable signer. The daemon sees a `cotal` presence marker on `PATH`; the harness does not invoke the CLI. A Python cell spawns a child and sends it a message through the worker. The result records the `stored` receipt, actual recipient delivery, both resolved package versions, the broker binary and version, and the clean shutdown. The `native` run does the same work with family delivery and allows no broker process, port or connection.
- Both daemon runs schedule a 5-minute check through Python. The driver stops the daemon, makes the persisted job due, and restarts the daemon. It observes one completed run, without waiting five minutes for the schedule. Readiness and completion come from process events, daemon replies and file changes.
- A deliberate attempt to reach `192.0.2.19:8080` fails and appears in the block log. The same default-traffic assertion rejects that evidence.
- A separate control attempts an IPv6 link-local `connect` without an interface scope. It must fail with no packet, DNS query or stub request. The default connect-attempt assertion must still reject it.
- A deliberate `GET /v1/models` request to the stub receives 404, appears in the request log and fails the same default-traffic assertion.
- Deliberately opening the synthetic `.claude.json` file appears in the trace. The same default file-open assertion rejects that evidence.
- With only `PRIME_AGENT_NETWORK=on` added to the default app environment, the interactive run attempts the management connections, which are blocked. The interactive and print runs still submit the prompt to the stub. Pi uses the same `pi.dev` host for the release and catalog APIs; the wire capture cannot distinguish HTTPS paths. Pi does not start those management calls in ordinary print mode.

The interactive run puts the prompt on the CLI as the initial message, runs in a PTY, waits 21 seconds after the stub answer, and sends `/quit`. Print mode exits when its response completes. The stub starts its stream immediately and holds it open for 21 seconds before completing it. These observation windows exceed the 10-second release check and tool-release lookup bounds, and the 15-second interactive catalog abort bound. The subsequent tool binary download has a 120-second bound, but the lookup cannot succeed in this namespace. The interactive app must still be running before `/quit`; the print app must not exit before the stub finishes the stream. These older CLI observation windows do not drive daemon readiness or pass/fail. The legacy CLI runs keep a 90-second failure bound on log readiness and app exit. The daemon, preflight and no-packet runs have no time bound by design: their waits end on process exit or error events and on final states. To stop a stuck run, press Ctrl-C; the runner then removes its labelled containers, networks and image. One known way a daemon run can wait forever: after a restart, the supervisor's recovery drops any session open error other than `session_already_active`, so the expected file change never comes and no process exits. The ten-minute Docker command timeout bounds synchronous Docker calls, such as image construction, not running scenarios.

Each scenario has `app.log`, `boundary.log`, `dns.log`, `stub.log`, `exit.txt`, `connect-attempts.json` and per-process syscall traces under `home/`. The daemon runs also write `home/result.json`. The traces include process creation, execs, binds and exits from setup through shutdown. `limits.txt` states the capture limits. A failed scenario leaves its available logs for diagnosis.

## Limits

- This is a Linux-only check. It does not certify macOS-specific paths. System-wide macOS `tcpdump` would require root and could capture unrelated traffic.
- The boundary logs transport destinations, not HTTPS paths or contents. The release and catalog APIs share a destination.
- The syscall trace follows only the application and its descendants. Unconnected datagrams, TCP Fast Open via `sendto(MSG_FASTOPEN)`, and `io_uring` connect are observed only if they reach the packet boundary. The boundary rejects and logs IPv6 output packets if any reach it.
- Only the exercised CLI and daemon paths are checked. Denying egress can change fallback behavior. This is not full privacy certification.

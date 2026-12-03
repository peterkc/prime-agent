# Privacy capture

This manual check runs the built `prime-agent` in a disposable Linux network namespace. It does not use a real model provider or the user's configuration. It is not part of the default test suite.

## Run

Use Node 26 and a local Linux Docker engine that supports netfilter NFLOG and `strace` of a child process. On macOS, select the OrbStack engine, not Docker Desktop. Set `DOCKER_HOST` to that engine's socket if it is not your default. The socket is never mounted in a container.

From the repository root, use a disposable HOME and TMPDIR and run:

```sh
npm ci --ignore-scripts
node scripts/hydrate-pinned-model-data.mjs
npm run build:offline
node packages/prime/test/privacy-capture/run.mjs /tmp/prime-capture-results
```

The output directory must not exist. An optional second argument is the Docker executable path. Image construction downloads the pinned public base image, distribution tools and locked npm dependencies; it does not use the capture network. The runner copies built workspace outputs and package metadata into a temporary build context. It does not mount the checkout or host HOME. Each scenario gets fresh containers, an internal network and a synthetic HOME; the runner removes its containers, networks and image tag at the end or on failure. Docker may retain build cache layers.

## Boundary and checks

The application uses the unprivileged `node` account, drops all capabilities, and has `no-new-privileges`. `strace` traces its own child and descendants without an added capability. The separate boundary container holds the shared network namespace. It adds an IPv4 route so attempts to arbitrary destinations reach its netfilter OUTPUT rules, but the internal Docker network has no external route. It permits only DNS to the local resolver and HTTP to the stub, logs accepted new connections and DNS packets, and logs and rejects other connection attempts. Locally generated TCP resets are allowed back to the app over loopback so rejected connects fail promptly. Before collection, both NFLOG loggers stop gracefully and report zero kernel drops. Only the boundary has the network administration and capture capabilities. Its additional SETUID and SETGID capabilities allow tcpdump's standard identity setup. The resolver needs NET_BIND_SERVICE and SETGID. The resolver logs every query and returns synthetic non-routable addresses for other names. No query is forwarded to the internet. No proxy setting is required.

The runner checks:

- Default interactive and print runs configure a dummy OpenAI key to make catalog refresh eligible, send one prompt to the stub and exit successfully. The stub logs every request before parsing its body. It records the chat prompt and rejects other requests. DNS and every allowed packet must match the stub traffic. The file-open trace does not contain any of the four credential sentinels.
- A deliberate request to `192.0.2.19:8080` is rejected immediately before the control exits; the final-second attempt must appear in the block log. The same default-traffic assertion used for the default runs rejects that evidence.
- A deliberate `GET /v1/models` request to the stub receives 404, appears in the request log and fails the same default-traffic assertion.
- Deliberately opening the synthetic `.claude.json` file appears in the trace. The same default file-open assertion rejects that evidence.
- With only `PRIME_AGENT_NETWORK=on` added to the default app environment, the interactive run attempts the management connections, which are blocked. The interactive and print runs still submit the prompt to the stub. Pi uses the same `pi.dev` host for the release and catalog APIs; the wire capture cannot distinguish HTTPS paths. Pi does not start those management calls in ordinary print mode.

The interactive run puts the prompt on the CLI as the initial message, runs in a PTY, waits 21 seconds after the stub answer, and sends `/quit`. Print mode exits when its response completes. The stub starts its stream immediately and holds it open for 21 seconds before completing it. These observation windows exceed the 10-second release check and tool-release lookup bounds, and the 15-second interactive catalog abort bound. The subsequent tool binary download has a 120-second bound, but the lookup cannot succeed in this namespace. The interactive app must still be running before `/quit`; the print app must not exit before the stub finishes the stream. Log-based readiness and process exit have a 90-second failure timeout; the Docker command timeout is ten minutes to bound image construction.

Each scenario has `app.log`, `boundary.log`, `dns.log`, `stub.log`, `exit.txt` and file-open traces under `home/`. `limits.txt` states the capture limits. A failed scenario leaves its available logs for diagnosis.

## Limits

- This is a Linux-only check. It does not certify macOS-specific paths. System-wide macOS `tcpdump` would require root and could capture unrelated traffic.
- The boundary logs transport destinations, not HTTPS paths or contents. The release and catalog APIs share a destination.
- Sockets outside the namespace and calls blocked before a packet exists are not covered. The internal Docker network has no external IPv6 route; the boundary rejects and logs IPv6 output packets if any reach it.
- Only the startup, one-prompt and normal-exit paths exercised here are checked. Denying egress can change fallback behavior. This is not full privacy certification.

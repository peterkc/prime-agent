import { randomUUID } from "node:crypto";
import type {
	AgentSession,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
} from "@earendil-works/pi-coding-agent";
import { type AttachEventFrame, DaemonError } from "./protocol.ts";

type DialogRequest = Extract<RpcExtensionUIRequest, { method: "select" | "input" | "confirm" | "editor" }>;
type PendingDialog = { request: DialogRequest; finish: (response?: RpcExtensionUIResponse) => void };

/** Owns unresolved extension calls for one worker, not one connection. */
export function workerDialogs(publish: (event: AttachEventFrame["event"]) => void) {
	const pending = new Map<string, PendingDialog>();
	let attachedRunner: AgentSession["extensionRunner"] | undefined;
	let adapter: ExtensionUIContext | undefined;
	let aborting = 0;

	function createAdapter(unattachedContext: ExtensionUIContext): ExtensionUIContext {
		function ask(
			request: DialogRequest,
			opts?: ExtensionUIDialogOptions,
		): Promise<RpcExtensionUIResponse | undefined> {
			if (!attachedRunner || aborting || opts?.signal?.aborted) return Promise.resolve(undefined);
			const { id } = request;
			const { signal, timeout: requestedTimeout } = opts ?? {};
			// Untyped JavaScript extensions can call this adapter.
			const timeout =
				typeof requestedTimeout === "number" && requestedTimeout > 0 && requestedTimeout <= 2_147_483_647
					? requestedTimeout
					: undefined;
			const pendingRequest = timeout === undefined ? request : { ...request, timeout };
			return new Promise((resolve) => {
				const cancel = () => finish();
				const timer = timeout ? setTimeout(cancel, timeout) : undefined;
				function finish(response?: RpcExtensionUIResponse) {
					if (!pending.delete(id)) return;
					if (timer !== undefined) clearTimeout(timer);
					signal?.removeEventListener("abort", cancel);
					publish({ type: "ui_dismiss", id });
					resolve(response);
				}
				pending.set(id, { request: pendingRequest, finish });
				signal?.addEventListener("abort", cancel, { once: true });
				publish({ type: "ui_request", request: pendingRequest });
			});
		}
		function notify(message: string, notifyType?: "info" | "warning" | "error") {
			if (!attachedRunner) return;
			publish({
				type: "ui_request",
				request: { type: "extension_ui_request", id: randomUUID(), method: "notify", message, notifyType },
			});
		}
		// Pi's existing unattached context provides the no-ops for APIs with no dialog transport.
		return {
			...unattachedContext,
			async select(title, options, opts) {
				return responseValue(
					await ask(
						{
							type: "extension_ui_request",
							id: randomUUID(),
							method: "select",
							title,
							options: [...options],
						},
						opts,
					),
				);
			},
			async confirm(title, message, opts) {
				const response = await ask(
					{
						type: "extension_ui_request",
						id: randomUUID(),
						method: "confirm",
						title,
						message,
					},
					opts,
				);
				// Pi's fixed RPC wire shape uses mutually exclusive fields rather than a second tag.
				return response !== undefined && "confirmed" in response && response.confirmed;
			},
			async input(title, placeholder, opts) {
				return responseValue(
					await ask(
						{
							type: "extension_ui_request",
							id: randomUUID(),
							method: "input",
							title,
							placeholder,
						},
						opts,
					),
				);
			},
			async editor(title, prefill) {
				return responseValue(
					await ask({ type: "extension_ui_request", id: randomUUID(), method: "editor", title, prefill }),
				);
			},
			notify,
			async custom() {
				notify("Custom UI is not available in an attached window. Use standard dialogs instead.", "warning");
				return undefined as never;
			},
		};
	}

	function attach(runner: AgentSession["extensionRunner"]) {
		// Extensions can keep ctx.ui between window claims. The adapter belongs to the session.
		adapter ??= createAdapter(runner.getUIContext());
		attachedRunner = runner;
		runner.setUIContext(adapter, "rpc");
	}

	function detach() {
		attachedRunner?.setUIContext(undefined, "rpc");
		attachedRunner = undefined;
	}

	function respond(response: RpcExtensionUIResponse) {
		const dialog = pending.get(response.id);
		if (!dialog) throw new DaemonError("dialog_not_pending", "This dialog is no longer pending");
		const { request } = dialog;
		// The RPC wire union has three exclusive response fields, checked by the socket decoder.
		const matches =
			"cancelled" in response ||
			(request.method === "confirm"
				? "confirmed" in response
				: "value" in response && (request.method !== "select" || request.options.includes(response.value)));
		if (!matches) throw new DaemonError("invalid_dialog_response", "Answer does not match the pending dialog");
		dialog.finish(response);
	}

	function cancel() {
		for (const dialog of pending.values()) dialog.finish();
	}

	return {
		attach,
		detach,
		pending: () => Array.from(pending.values(), ({ request }) => request),
		respond,
		cancel,
		stopUntilIdle(session: AgentSession) {
			aborting++;
			void session.waitForIdle().then(() => {
				aborting--;
			});
			cancel();
		},
	};
}

function responseValue(response: RpcExtensionUIResponse | undefined) {
	// The fixed RPC wire union marks select, editor and input answers by their value field.
	return response && "value" in response ? response.value : undefined;
}

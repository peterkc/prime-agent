// Ordered terminal IPC writes. Command and family replies do not wait for the window.
import { AsyncLocalStorage } from "node:async_hooks";
import {
	type ProgramStatus,
	setCapabilities,
	setCellDimensions,
	setKittyProtocolActive,
	type Terminal,
} from "@earendil-works/pi-coding-agent";
import {
	type ForegroundRequest,
	type ForegroundResult,
	TERMINAL_BACKLOG_BYTES,
	TERMINAL_CLOSE_REASON_CHARS,
	TERMINAL_INPUT_BYTES,
	TERMINAL_INPUT_LIMIT_NOTICE,
	TERMINAL_OUTPUT_BYTES,
	TERMINAL_OUTPUT_LIMIT_NOTICE,
	type TerminalClosed,
	type TerminalInput,
	type TerminalPaintFlushed,
	type TerminalProfile,
	type TerminalRenderFrame,
	type TerminalSettings,
} from "./protocol.ts";

type Write = {
	readonly bindingId: string;
	readonly bytes: number;
	readonly run: () => Promise<void>;
	readonly cancel?: () => void;
};

export class TerminalWrites<Frame extends { readonly bindingId: string }> {
	private readonly queued = new Set<Write>();
	private inflight?: Write;
	private bytes = 0;
	private readonly write: (frame: Frame) => Promise<void>;
	private readonly onError: (bindingId: string) => void;

	constructor(write: (frame: Frame) => Promise<void>, onError: (bindingId: string) => void) {
		this.write = write;
		this.onError = onError;
	}

	/** Refuse before enqueue; keep the byte charge on an in-flight write until it settles. */
	send(frame: Frame): boolean {
		return this.enqueue(frame.bindingId, frame, () =>
			this.write(frame).catch(() => {
				this.retire(frame.bindingId);
				this.onError(frame.bindingId);
			}),
		);
	}

	/** Park requests sit behind input already accepted for the source binding. */
	enqueue(bindingId: string, frame: object, run: () => Promise<void>, cancel?: () => void): boolean {
		const bytes = Buffer.byteLength(JSON.stringify(frame)) + 1; // Default fork IPC is JSON followed by LF.
		if (this.bytes + bytes > TERMINAL_BACKLOG_BYTES) return false;
		this.bytes += bytes;
		this.queued.add({ bindingId, bytes, run, cancel });
		this.pump();
		return true;
	}

	retire(bindingId: string): void {
		for (const item of this.queued) {
			if (item.bindingId !== bindingId) continue;
			this.bytes -= item.bytes;
			this.queued.delete(item);
			item.cancel?.();
		}
		if (this.inflight?.bindingId === bindingId) this.inflight.cancel?.();
	}

	private pump(): void {
		if (this.inflight) return;
		const item = this.queued.values().next().value;
		if (!item) return;
		this.queued.delete(item);
		this.inflight = item;
		// One send awaiting its completion callback: never fill Node's hidden IPC send queue.
		void item.run().finally(() => {
			this.bytes -= item.bytes;
			this.inflight = undefined;
			this.pump();
		});
	}
}

/** Worker terminal. A presentation can outlive its current physical window. */
export class WorkerTerminalRelay implements Terminal {
	private bindingId?: string;
	private profile?: TerminalProfile;
	private overrides: TerminalSettings = {};
	private lifetime?: AbortController;
	private ready?: ReturnType<typeof Promise.withResolvers<boolean>>;
	private opening = false;
	private painting = true;
	private sequence = 0;
	private question?: number;
	private seenQuestion?: number;
	private drawing?: string;
	private wroteInDraw = false;
	private awaitingPaint?: number;
	private repaintPending = false;
	private foreground?: { sequence: number; result: ReturnType<typeof Promise.withResolvers<ForegroundResult>> };
	private parked = false;
	private readonly writes: TerminalWrites<TerminalRenderFrame>;
	private readonly send: (frame: TerminalRenderFrame | TerminalClosed) => Promise<void>;
	private onKey?: (data: string) => void;
	private onResize?: () => void;
	onCapabilitiesChanged?: () => void;
	onOpeningKey?: (data: string) => void;
	onActivate?: () => void;
	onDetach?: () => void;

	constructor(send: (frame: TerminalRenderFrame | TerminalClosed) => Promise<void>) {
		this.send = send;
		this.writes = new TerminalWrites<TerminalRenderFrame>(send, (bindingId) => {
			if (bindingId === this.bindingId) this.end("Window disconnected: terminal IPC failed.");
		});
	}

	claim(bindingId: string, opening = false, painting = true): AbortSignal {
		this.retire();
		this.bindingId = bindingId;
		this.opening = opening;
		this.painting = painting;
		this.ready = Promise.withResolvers<boolean>();
		this.lifetime = new AbortController();
		return this.lifetime.signal;
	}

	waitForProfile(): Promise<boolean> {
		return this.ready?.promise ?? Promise.resolve(false);
	}

	get bindingSignal(): AbortSignal | undefined {
		return this.lifetime?.signal;
	}

	get liveBinding(): { id: string; signal: AbortSignal } | undefined {
		return this.bindingId && !this.opening && this.lifetime
			? { id: this.bindingId, signal: this.lifetime.signal }
			: undefined;
	}

	isOpening(bindingId: string): boolean {
		return this.opening && this.bindingId === bindingId;
	}

	finishStartup(): void {
		if (this.opening) this.painting = false; // The composer is painted only after commit.
	}

	activate(bindingId: string, prepare?: () => void): void {
		if (bindingId !== this.bindingId) return;
		prepare?.();
		this.opening = false;
		this.painting = true;
		// A TUI started for the opening question could not receive its first query reply.
		// A TUI starting at activation will query on start instead.
		if (this.onKey && (this.overrides.images === undefined ? this.profile?.images : this.overrides.images)) {
			this.write("\x1b[16t");
		}
		this.onActivate?.();
	}

	retire(bindingId = this.bindingId): void {
		if (bindingId === undefined || this.bindingId !== bindingId) return;
		this.bindingId = undefined;
		this.profile = undefined;
		this.question = undefined;
		this.seenQuestion = undefined;
		this.awaitingPaint = undefined;
		this.repaintPending = false;
		this.drawing = undefined;
		this.parked = false;
		this.foreground?.result.resolve({ kind: "cancelled" });
		this.foreground = undefined;
		const lifetime = this.lifetime;
		this.lifetime = undefined;
		this.ready?.resolve(false);
		this.ready = undefined;
		this.writes.retire(bindingId);
		this.onDetach?.();
		lifetime?.abort();
	}

	showStartupQuestion(shown: boolean): void {
		const { bindingId } = this;
		if (!bindingId || !this.opening) return;
		const sequence = ++this.sequence;
		this.question = shown ? sequence : undefined;
		if (!this.writes.send({ type: "terminal_question", bindingId, sequence, shown }))
			this.end(TERMINAL_OUTPUT_LIMIT_NOTICE);
	}

	receive(frame: TerminalInput | TerminalPaintFlushed): void {
		if (frame.bindingId !== this.bindingId) return;
		switch (frame.type) {
			case "terminal_action_result":
				if (this.foreground?.sequence === frame.sequence) this.foreground.result.resolve(frame.result);
				return;
			case "terminal_input": {
				for (const bytes of frame.bytes) {
					if (this.foreground || frame.bindingId !== this.bindingId) break;
					const data = Buffer.from(bytes, "base64").toString("utf8");
					try {
						if (this.opening) {
							if (this.question !== undefined && this.seenQuestion === this.question) this.onOpeningKey?.(data);
						} else this.onKey?.(data);
					} catch (error) {
						this.reportPresentationError(error);
						return;
					}
				}
				return;
			}
			case "terminal_paint_flushed":
				if (this.awaitingPaint !== frame.sequence) return;
				this.awaitingPaint = undefined;
				if (this.repaintPending) {
					this.repaintPending = false;
					this.onResize?.();
				}
				return;
			case "terminal_question_seen":
				if (this.opening && this.question === frame.sequence) this.seenQuestion = frame.sequence;
				return;
			case "terminal_resize":
				if (!this.profile) return;
				this.profile = { ...this.profile, columns: frame.columns, rows: frame.rows };
				break;
			case "terminal_capabilities": {
				const { type: _type, bindingId: _binding, ...profile } = frame;
				const previous = this.profile;
				if (!previous) setCellDimensions({ widthPx: 9, heightPx: 18 });
				this.profile = profile;
				this.applyCapabilities(profile);
				setKittyProtocolActive(profile.kittyProtocolActive);
				this.ready?.resolve(true);
				if (
					previous &&
					(previous.images !== profile.images ||
						previous.trueColor !== profile.trueColor ||
						previous.hyperlinks !== profile.hyperlinks)
				)
					this.onCapabilitiesChanged?.();
				break;
			}
		}
		this.onResize?.();
	}

	write(data: string): void {
		const { bindingId } = this;
		if (bindingId === undefined || !this.painting || this.parked || !data) return;
		if (this.drawing === bindingId) this.wroteInDraw = true;
		const buffer = Buffer.from(data);
		for (let start = 0; start < buffer.byteLength; start += TERMINAL_OUTPUT_BYTES) {
			const bytes = buffer.subarray(start, start + TERMINAL_OUTPUT_BYTES).toString("base64");
			if (this.writes.send({ type: "terminal_output", bindingId, bytes })) continue;
			this.end(TERMINAL_OUTPUT_LIMIT_NOTICE);
			return;
		}
	}

	async runForeground(
		action: { kind: "edit"; content: string; command?: string } | { kind: "suspend" },
		park: () => void,
		resume: () => void,
	): Promise<ForegroundResult> {
		const { bindingId } = this;
		if (!bindingId || this.opening || !this.isAvailable || this.foreground)
			return { kind: "cancelled", message: "The foreground terminal is not available." };
		if (action.kind === "edit" && Buffer.byteLength(action.content) > TERMINAL_INPUT_BYTES)
			return { kind: "cancelled", message: TERMINAL_INPUT_LIMIT_NOTICE };
		const sequence = ++this.sequence;
		const result = Promise.withResolvers<ForegroundResult>();
		this.foreground = { sequence, result };
		try {
			park();
			if (bindingId !== this.bindingId) return { kind: "cancelled" };
			this.parked = true;
			const call: ForegroundRequest = {
				type: "terminal_action",
				bindingId,
				sequence,
				action:
					action.kind === "suspend"
						? action
						: { kind: "edit", bytes: Buffer.from(action.content).toString("base64"), command: action.command },
			};
			if (!this.writes.send(call)) this.end(TERMINAL_OUTPUT_LIMIT_NOTICE);
			return await result.promise;
		} finally {
			if (bindingId === this.bindingId) {
				this.foreground = undefined;
				this.parked = false;
				resume();
			}
		}
	}

	reportPresentationError(error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		const prefix = "Window closed: presentation failed: ";
		const suffix = ". The session still runs.";
		const detail = message.split(/[\r\n\u2028\u2029]/u, 1)[0];
		this.end(`${prefix}${detail.slice(0, TERMINAL_CLOSE_REASON_CHARS - prefix.length - suffix.length)}${suffix}`);
	}

	end(reason?: string): void {
		const { bindingId } = this;
		if (bindingId === undefined) return;
		this.retire(bindingId);
		// One control frame outside the retired data queue. Broken IPC may have no receiver.
		void this.send({ type: "terminal_closed", bindingId, reason }).catch(() => {});
	}

	get hasProfile(): boolean {
		return this.profile !== undefined;
	}
	get isAvailable(): boolean {
		return this.painting && this.hasProfile && !this.parked;
	}
	beginRender(): boolean {
		if (!this.isAvailable) return false;
		// A startup question needs an immediate paint and its own foreground acknowledgement.
		if (this.opening) return true;
		if (this.awaitingPaint !== undefined) {
			this.repaintPending = true;
			return false;
		}
		this.drawing = this.bindingId;
		this.wroteInDraw = false;
		return true;
	}
	endRender(): void {
		const drawing = this.drawing;
		this.drawing = undefined;
		if (!drawing || drawing !== this.bindingId || !this.wroteInDraw) return;
		const sequence = ++this.sequence;
		this.awaitingPaint = sequence;
		if (!this.writes.send({ type: "terminal_paint_end", bindingId: drawing, sequence }))
			this.end(TERMINAL_OUTPUT_LIMIT_NOTICE);
	}
	get columns(): number {
		return this.profile?.columns ?? 80;
	}
	get rows(): number {
		return this.profile?.rows ?? 24;
	}
	get kittyProtocolActive(): boolean {
		return this.profile?.kittyProtocolActive ?? false;
	}
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.onKey = AsyncLocalStorage.bind(onInput);
		this.onResize = AsyncLocalStorage.bind(onResize);
		this.setTerminalMode(true);
	}
	stop(): void {
		this.onKey = undefined;
		this.onResize = undefined;
		this.setTerminalMode(false);
	}
	private setTerminalMode(active: boolean): void {
		const { bindingId } = this;
		if (bindingId && !this.writes.send({ type: "terminal_mode", bindingId, active }))
			this.end(TERMINAL_OUTPUT_LIMIT_NOTICE);
	}
	async drainInput(): Promise<void> {} // Only the foreground process has a tty to drain.
	moveBy(lines: number): void {
		if (lines) this.write(`\x1b[${Math.abs(lines)}${lines > 0 ? "B" : "A"}`);
	}
	hideCursor(): void {
		this.write("\x1b[?25l");
	}
	showCursor(): void {
		this.write("\x1b[?25h");
	}
	clearLine(): void {
		this.write("\x1b[K");
	}
	clearFromCursor(): void {
		this.write("\x1b[J");
	}
	clearScreen(): void {
		this.write("\x1b[2J\x1b[H");
	}
	setTitle(title: string): void {
		this.write(`\x1b]0;${title.replace(/\p{Cc}/gu, " ")}\x07`);
	}
	setCapabilityOverrides(overrides: TerminalSettings): void {
		const previous = this.overrides;
		this.overrides = overrides;
		if (this.profile) this.applyCapabilities(this.profile);
		const { bindingId } = this;
		if (bindingId && !this.writes.send({ type: "terminal_settings", bindingId, overrides }))
			this.end(TERMINAL_OUTPUT_LIMIT_NOTICE);
		if (
			overrides.images !== previous.images ||
			overrides.trueColor !== previous.trueColor ||
			overrides.hyperlinks !== previous.hyperlinks
		)
			this.onCapabilitiesChanged?.();
	}
	private applyCapabilities({ images, trueColor, hyperlinks }: TerminalProfile): void {
		setCapabilities({ images, trueColor, hyperlinks, ...this.overrides });
	}
	setProgramStatus(status: ProgramStatus): void {
		const { bindingId } = this;
		if (
			bindingId &&
			!this.writes.send({
				type: "terminal_status",
				bindingId,
				status: {
					...status,
					app: status.app?.slice(0, 32),
					message: status.message?.slice(0, 2048),
				},
			})
		)
			this.end(TERMINAL_OUTPUT_LIMIT_NOTICE);
	}
	setProgress(active: boolean): void {
		this.write(active ? "\x1b]9;4;3\x07" : "\x1b]9;4;0\x07");
	}
}

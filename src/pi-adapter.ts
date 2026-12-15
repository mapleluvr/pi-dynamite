import type { EntryLike, MessageLike } from "./entries.ts";
import type { HostView, NotifyLevel } from "./runtime.ts";
import type { ContextUsageLike } from "./queue.ts";
import type { SessionIdentityInput } from "./store.ts";

type ProjectedEntry = {
	sourceEntry: EntryLike;
	messages: MessageLike[];
};

type PiSessionManagerLike = {
	getSessionId(): string;
	getSessionFile(): string | undefined;
	getCwd(): string;
	getHeader(): { parentSession?: string } | null;
	getLeafId(): string | null;
	getEntries(): EntryLike[];
	buildSessionProjection?: () => { entries: ProjectedEntry[] };
	buildContextEntries?: () => EntryLike[];
};

export type PiContextLike = {
	cwd: string;
	sessionManager: PiSessionManagerLike;
	getContextUsage():
		| { tokens: number | null; percent: number | null; contextWindow: number | null }
		| undefined;
	ui: { notify(message: string, level?: NotifyLevel): void };
};

function finite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Drops Pi's null usage sentinels so threshold checks see unknown values. */
export function normalizePiUsage(
	usage: ReturnType<PiContextLike["getContextUsage"]>,
): ContextUsageLike | undefined {
	if (!usage) return undefined;
	const normalized: ContextUsageLike = {};
	const tokens = finite(usage.tokens);
	const percent = finite(usage.percent);
	const contextWindow = finite(usage.contextWindow);
	if (tokens !== undefined) normalized.tokens = tokens;
	if (percent !== undefined) normalized.percent = percent;
	if (contextWindow !== undefined) normalized.contextWindow = contextWindow;
	return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function withoutSystemMessages(messages: MessageLike[]): MessageLike[] {
	return messages.filter((message) => message.role !== "system");
}

// pi-retry persists this control to start a turn, then removes it in its
// context hook. Recognize only the literal envelope, never all hidden messages.
export function isRetryControl(value: { customType?: unknown; content?: unknown; display?: unknown; details?: unknown }) {
	return value.customType === "__retry_trigger" && value.display === false &&
		value.content === "Retrying." && value.details === undefined;
}

export const fitControl = { customType: "dynamite:fit-output", content: "Retry with reduced output.", display: false };
export function isFitControl(value: { customType?: unknown; content?: unknown; display?: unknown; details?: unknown }) {
	return value.customType === fitControl.customType && value.display === false &&
		value.content === fitControl.content && typeof value.details === "string";
}

export function isRetryMessage(message: MessageLike): boolean {
	return message.role === "custom" && (isRetryControl(message) || isFitControl(message));
}

/** Adapts Pi's read-only session APIs to the engine's host-neutral view. */
export function createPiHostView(
	ctx: PiContextLike,
	toMessages: (entry: EntryLike) => MessageLike[],
): HostView {
	let projectedMessages = new Map<string, MessageLike[]>();
	const projectedEntries = (): EntryLike[] => {
		const projection = ctx.sessionManager.buildSessionProjection?.();
		if (projection) {
			projectedMessages = new Map(projection.entries.map(({ sourceEntry, messages }) => [sourceEntry.id, messages]));
			return projection.entries.map(({ sourceEntry }) => sourceEntry);
		}
		projectedMessages = new Map();
		return ctx.sessionManager.buildContextEntries?.() ?? ctx.sessionManager.getEntries();
	};

	return {
		session: (): SessionIdentityInput => ({
			sessionId: ctx.sessionManager.getSessionId(),
			sessionFile: ctx.sessionManager.getSessionFile(),
			cwd: ctx.sessionManager.getCwd() || ctx.cwd,
			parentSession: ctx.sessionManager.getHeader()?.parentSession,
		}),
		leafId: () => ctx.sessionManager.getLeafId(),
		fileEntries: () => ctx.sessionManager.getEntries(),
		contextEntries: projectedEntries,
		toMessages: (entry) => withoutSystemMessages(toMessages(entry)),
		// Keep raw ordinals intact. Only the model-facing view drops controls.
		toContextMessages: (entry) =>
			(projectedMessages.get(entry.id) ?? toMessages(entry)).filter(
				(message) => message.role !== "system" && !isRetryMessage(message),
			),
		usage: () => normalizePiUsage(ctx.getContextUsage()),
		notify: (message, level) => {
			// Background compression completes after the hook that captured this ctx has
			// returned, and Pi marks a captured ctx stale at session shutdown or
			// replacement. A notification is best-effort UI — the durable record is the
			// run/block ledger — so a stale host must not turn into a thrown error on an
			// async path, where it would become an unhandled rejection.
			try {
				ctx.ui.notify(message, level ?? "info");
			} catch {
				// stale or detached host context: nothing to report to
			}
		},
	};
}

import { randomUUID } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai";
import type { MessageLike } from "./entries.ts";
import type { StoreState } from "./store.ts";
import type { Snapshot } from "./snapshot.ts";

type Evidence = { user?: number; firstReceipt?: number; receipt?: number; failure?: number };
type Anchor = { id: string; timestamp: string; atHostEntryId: string };
export type Draft = Anchor & {
	type: "write";
	op: "queue";
	note: string;
	revision: number;
	request: string;
	text: string;
	key?: string;
	replaces?: string[];
	compression?: string;
	reason?: string;
};
export type WriteRecord =
	| Draft
	| (Anchor & {
			type: "write";
			op: "withdraw" | "apply";
			versions: string[];
			after?: string;
			newer?: (Evidence | null)[];
	  });

export type WriteInput = { text?: string; key?: string; withdraw?: string; version?: string };
export type Delivered = { draft: Draft & { newer?: Evidence }; after: string };

export function emptyNotes() {
	return {
		revisions: new Map<string, Draft>(),
		queued: new Map<string, Draft>(),
		delivered: new Map<string, Delivered>(),
		withdrawn: new Set<string>(),
	};
}
type Notes = ReturnType<typeof emptyNotes>;

export function foldWrite(notes: Notes, record: WriteRecord) {
	if (record.op === "queue") {
		notes.revisions.set(record.id, record);
		notes.queued.set(record.note, record);
		return;
	}
	for (const [i, version] of record.versions.entries()) {
		const draft = notes.revisions.get(version);
		if (!draft || notes.queued.get(draft.note)?.id !== version) throw Error("Unmatched Write revision");
		notes.queued.delete(draft.note);
		if (record.op === "withdraw") notes.withdrawn.add(version);
		else if (record.after) {
			const newer = record.newer?.[i];
			notes.delivered.set(draft.note, { draft: newer ? { ...draft, newer } : draft, after: record.after });
		}
		else throw Error("Missing Write position");
	}
}

export function parseWrite(r: Record<string, unknown>): WriteRecord | undefined {
	if (typeof r.id !== "string" || typeof r.timestamp !== "string" || typeof r.atHostEntryId !== "string") return;
	if (r.op === "queue") {
		if (
			typeof r.text !== "string" ||
			typeof r.request !== "string" ||
			typeof r.note !== "string" ||
			!Number.isSafeInteger(r.revision) ||
			(r.key !== undefined && typeof r.key !== "string") ||
			(r.replaces !== undefined && !(Array.isArray(r.replaces) && r.replaces.every((s) => typeof s === "string")))
		)
			return;
	} else if (
		(r.op !== "apply" && r.op !== "withdraw") ||
		!Array.isArray(r.versions) ||
		!r.versions.every((s) => typeof s === "string") ||
		(r.newer !== undefined && (!Array.isArray(r.newer) || r.newer.length !== r.versions.length ||
			!r.newer.every(e => e === null || (typeof e === "object" && !Array.isArray(e) &&
				Object.entries(e).every(([key, tag]) => ["user","firstReceipt","receipt","failure"].includes(key) &&
					typeof tag === "number" && Number.isSafeInteger(tag) && tag > 0))))) ||
		(r.op === "apply" && typeof r.after !== "string")
	)
		return;
	return r as WriteRecord;
}

export function receipt(draft: Draft, state: StoreState) {
	const { notes } = state;
	const status =
		notes.queued.get(draft.note)?.id === draft.id
			? "queued"
			: notes.withdrawn.has(draft.id)
				? "withdrawn"
				: notes.delivered.get(draft.note)?.draft.id === draft.id
					? state.applied.some((t) => t.kind === "write" && t.entryId === draft.note)
						? "removed"
						: "applied"
					: "superseded";
	return { id: draft.note, version: draft.id, revision: draft.revision, key: draft.key, state: status };
}

function housekeeping(m: MessageLike) {
	const internal = (name?: string) => ["ctx_write", "ctx_reduce", "ctx_expand", "ctx_search", "ctx_compress"].includes(name ?? "");
	if (internal(m.toolName)) return true;
	const calls = (m as { details?: {calls?: unknown} }).details?.calls;
	return m.toolName === "codemode" && Array.isArray(calls) && calls.length > 0 &&
		calls.every(c => c?.status === "ok" && internal(c.name));
}

// Record pointers, not a verdict about the validity of a draft. Freeze them at
// delivery so an unrelated later receipt cannot invalidate the cached prefix.
export function newerEvidence(s: Snapshot) {
	const result = new Map<string, Evidence>();
	const anchors = new Set([...s.state.notes.queued.values()].map(d => d.atHostEntryId));
	const latest: Evidence = {};
	const seen = new Set<string>();
	let id = s.leafId;
	while (anchors.size && id && !seen.has(id)) {
		seen.add(id);
		if (anchors.delete(id) && Object.keys(latest).length) result.set(id, { ...latest });
		const entry = s.byId.get(id), m = entry?.message, tag = s.ordinals.get(id);
		if (tag && m?.role === "user") latest.user ??= tag;
		if (tag && m?.role === "toolResult") {
			if (m.isError) latest.failure ??= tag;
			else if (!housekeeping(m)) {
				if (latest.receipt) latest.firstReceipt = tag;
				else latest.receipt = tag;
			}
		}
		id = entry?.parentId ?? null;
	}
	return result;
}

export function agentNote(d: Delivered["draft"]): MessageLike {
	const e = d.newer;
	const later = e ? " · newer: " + [
		e.user && "user #" + e.user,
		e.failure && "failure #" + e.failure,
		e.receipt && (e.firstReceipt ? "receipts #" + e.firstReceipt + "–#" : "receipt #") + e.receipt,
	].filter(Boolean).join(", ") : "";
	return {
		role: "assistant",
		stopReason: "stop",
		// Pi checks assistant usage before sending. Zeroes keep the note in the
		// text estimate without replacing the last real provider measurement.
		usage: {
			input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		} satisfies Usage,
		timestamp: Date.parse(d.timestamp),
		content: [
			{
				type: "text",
				text:
					"[" +
					d.note +
					" v" +
					d.revision +
					" · Agent note · " +
					d.timestamp + later +
					" · verify live status and later instructions]\n" +
					d.text,
			},
		],
	};
}

export function submitWrite(
	s: Snapshot,
	input: WriteInput,
	request: string,
	timestamp: string,
	merge?: { id: string; replaces: string[]; reason?: string },
): { record?: WriteRecord; draft: Draft } {
	const { notes } = s.state;
	const { text, key, withdraw, version } = input;
	const atHostEntryId = s.leafId;
	if (!atHostEntryId || !request) throw Error("Write needs a Session position and invocation");
	const anchor = { id: randomUUID(), timestamp, atHostEntryId };
	if (withdraw !== undefined) {
		const draft = version && notes.revisions.get(version);
		if (!draft || draft.note !== withdraw || text !== undefined || key !== undefined)
			throw Error("Write changed. Check the current draft and version.");
		if (notes.withdrawn.has(draft.id)) return { draft };
		if (notes.queued.get(withdraw)?.id !== draft.id)
			throw Error("Write changed. Check the current draft and version.");
		return { draft, record: { ...anchor, type: "write", op: "withdraw", versions: [draft.id] } };
	}
	if (
		version !== undefined ||
		typeof text !== "string" ||
		!text.trim() ||
		(key !== undefined && (typeof key !== "string" || !key.trim() || key.length > 128))
	)
		throw Error("Supply text and optional key, or withdraw + version.");
	const previous = [...notes.revisions.values()].find((d) => d.request === request);
	if (previous) {
		if (
			previous.text !== text ||
			previous.key !== key ||
			previous.reason !== merge?.reason ||
			JSON.stringify(previous.replaces) !== JSON.stringify(merge?.replaces)
		)
			throw Error("Write request identity reused with different content");
		return { draft: previous };
	}
	if (merge)
		for (const id of merge.replaces) {
			const old = notes.delivered.get(id);
			if (
				!old ||
				receipt(old.draft, s.state).state !== "applied" ||
				s.state.pending.some((t) => t.kind === "write" && t.entryId === id) ||
				[...notes.queued.values()].some((d) => d.replaces?.includes(id))
			)
				throw Error("Note unavailable or pending: " + id);
		}
	const prior = key === undefined ? undefined : [...notes.queued.values()].find((d) => d.key === key);
	const draft: Draft = {
		...anchor,
		type: "write",
		op: "queue",
		request,
		note: prior?.note ?? "Write:" + randomUUID(),
		revision: (prior?.revision ?? 0) + 1,
		text,
		...(key ? { key } : {}),
		...(merge ? { compression: merge.id, replaces: merge.replaces, reason: merge.reason } : {}),
	};
	return { draft, record: draft };
}

// A completed exchange ends before later host hooks. Never split parallel native calls.
export function applyWrites(s: Snapshot, forecast = false): WriteRecord[] | undefined {
	if (!s.state.notes.queued.size || !s.leafId) return;
	const open = new Set<string>();
	for (const entry of s.alignmentEntries)
		for (const m of entry.messages) {
			if (m.role === "assistant") {
				open.clear();
				if (Array.isArray(m.content)) for (const p of m.content) if (p.type === "toolCall" && p.id) open.add(p.id);
			} else if (m.role === "toolResult" && m.toolCallId) open.delete(m.toolCallId);
			else if (m.role === "user") open.clear();
		}
	if (open.size && !forecast) return;
	// Attach to the end of the working history, before an incoming prompt.
	// The application itself still belongs to the actual leaf, so stepping
	// back before that input cannot commit a note on another branch.
	let end = s.visible.length - 1;
	while (end > 0 && !s.visible[end].messages.some((m) => m.role === "assistant" || m.role === "toolResult")) end--;
	// A standalone assistant item after a closing tool result becomes a
	// prefill on alternating protocols. Keep that entire exchange last.
	if (
		s.userTail &&
		end === s.visible.length - 1 &&
		(open.size || s.visible[end]?.messages.some((m) => m.role === "toolResult"))
	) {
		while (end > 0 && s.visible[end].messages[0]?.role === "toolResult") end--;
		if (!s.visible[end]?.messages.some((m) => m.role === "assistant")) return;
		end--;
	}
	const after = s.visible[end]?.entryId;
	if (!after) return;
	// If cleanup happens partway through a newer user turn, an older
	// handoff must precede that turn too. A revision made during this turn
	// may still go at the working end. Commit both positions in one batch.
	const groups = new Map<string, Draft[]>();
	let latestUser = s.visible.length - 1;
	while (latestUser >= 0 && !s.visible[latestUser].messages.some((m) => m.role === "user")) latestUser--;
	let previous = latestUser - 1;
	while (
		previous >= 0 &&
		!s.visible[previous].messages.some((m) => m.role === "assistant" || m.role === "toolResult")
	)
		previous--;
	const currentTurn = new Set<string>();
	if (previous >= 0 && latestUser <= end) {
		let id: string | null = s.leafId;
		while (id && !currentTurn.has(id)) {
			currentTurn.add(id);
			if (id === s.visible[latestUser].entryId) break;
			id = s.byId.get(id)?.parentId ?? null;
		}
	}
	for (const draft of s.state.notes.queued.values()) {
		const anchor = currentTurn.size && !currentTurn.has(draft.atHostEntryId) ? s.visible[previous].entryId : after;
		const group = groups.get(anchor) ?? [];
		group.push(draft);
		groups.set(anchor, group);
	}
	const atHostEntryId = s.leafId;
	const evidence = newerEvidence(s);
	return [...groups].map(([anchor, drafts]) => ({
		type: "write",
		op: "apply",
		id: randomUUID(),
		atHostEntryId,
		after: anchor,
		timestamp: drafts.at(-1)!.timestamp,
		versions: drafts.map((d) => d.id),
		newer: drafts.map(d => evidence.get(d.atHostEntryId) ?? null),
	}));
}

export function present(state: StoreState) {
	const removed = new Set(state.applied.flatMap((t) => (t.kind === "write" ? [t.entryId] : [])));
	return [...state.notes.delivered.values()].filter((d) => !removed.has(d.draft.note));
}

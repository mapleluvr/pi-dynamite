import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { ancestorIds } from "./entries.ts";
import { feedbackFor } from "./feedback.ts";
import type { DynamiteConfig } from "./config.ts";
import type { HostView } from "./runtime.ts";
import { selectAppliedBlocks } from "./projection.ts";
import { projectionState, type Snapshot } from "./snapshot.ts";
import { pairProjection } from "./reduction.ts";
import {
	createContextIndex,
	createContextReader,
	expandContext,
	type ContextRead,
	type ContextSearch,
	rawContextText,
	type ContextDocument,
	type ContextIndex,
} from "./vendor/context-retrieval.js";

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

export function phaseAddress(s: Snapshot, id: number) {
	const scope = JSON.stringify([s.identity.sessionId, s.path]);
	const block = s.state.blocks.get(id);
	if (!block) throw Error("Summary unavailable");
	return { id:"block:" + id, version:digest([scope, block]) };
}

/** A disposable, path-scoped cache. The Pi session remains the only raw source. */
export class PiReader {
	private indexes = new Map<string, { scope: string; db: DatabaseSync; index: ContextIndex }>();

	close() {
		for (const { db } of this.indexes.values()) db.close();
		this.indexes.clear();
	}

	private indexFor(scope: string, mode: string) {
		const slot = this.indexes.get(mode);
		if (slot?.scope === scope) return slot.index;
		slot?.db.close();
		this.indexes.delete(mode);
		const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
		const db = new DatabaseSync(":memory:");
		try {
			const index = createContextIndex(db);
			this.indexes.set(mode, { scope, db, index });
			return index;
		} catch (error) {
			db.close();
			throw error;
		}
	}

	open(snapshot: Snapshot, view: HostView, config: DynamiteConfig) {
		const { byId, leafId, ordinals, state } = snapshot;
		const scope = JSON.stringify([snapshot.identity.sessionId, snapshot.path]);
		const onPath = ancestorIds(byId, leafId);
		const entries = [...byId.values()]
			.filter(e => onPath.has(e.id) && ordinals.has(e.id))
			.map(e => ({ entryId: e.id, ordinal: ordinals.get(e.id), messages: view.toMessages(e) }));
		const blocks = [...state.blocks.values()].filter(b => b.originalBlockIds.every(id => onPath.has(id)));
		const { countText, empirical } = feedbackFor(config, view.feedbackModel, snapshot.identity.agentDir);
		// Count the same JSON envelope that will be returned by an empirical tokenizer.
		const count = empirical && countText
			? (json: string) => countText(JSON.stringify({ ...JSON.parse(json), estimated: true })) : countText;
		const measured = <T extends object>(page: T) => empirical ? { ...page, estimated: true } : page;
		const raw = (e: typeof entries[number]) => ({
			id: "entry:" + e.entryId,
			version: digest([scope, e.entryId, e.messages]),
			text: e.messages.map(rawContextText).join("\n"),
		});
		const summary = (b: typeof blocks[number]) => ({
			...phaseAddress(snapshot, b.blockId), text: b.text,
		});

		// Only committed notes are searchable. A known draft revision is
		// readable by exact identity within its own Session branch.
		const history = new Map<string, ContextDocument>();
		for (const d of state.decisions) {
			const id = "decision:" + d.id;
			history.set(id, { id, version:d.id, kind:"raw", text:d.reason!, role:"decision", resident:false,
				sourceEntryIds:d.atHostEntryId ? [d.atHostEntryId] : [] });
		}
		const retired = new Set(state.applied.flatMap(t => t.kind === "write" ? [t.entryId] : []));
		for (const { draft:d } of state.notes.delivered.values()) {
			history.set(d.note, { id:d.note, version:d.id, kind:"raw", role:"agent-note", text:d.text,
				resident:!retired.has(d.note),
				sourceEntryIds:[d.atHostEntryId] });
		}
		const document = (id: string, version?: string) => {
			const d = version && state.notes.revisions.get(version);
			if (d && d.note === id) return { version:d.id, text:d.text };
			if (history.has(id)) return history.get(id);
			if (id.startsWith("entry:")) {
				const entry = entries.find(e => e.entryId === id.slice(6));
				return entry && raw(entry);
			}
			const block = blocks.find(b => "block:" + b.blockId === id);
			return block && summary(block);
		};
		const search = (input: Omit<ContextSearch, "scope">) => {
			const projection = projectionState(snapshot);
			const { applied: current } = selectAppliedBlocks(
				projection.committedBlocks,
				snapshot.visible,
				snapshot.visibleIds,
				snapshot.protectedIds,
				snapshot.boundaryIds,
			);
			const applied = new Set(current.map((b) => b.blockId));
			const hidden = new Set(state.applied.flatMap((t) => (t.kind === "message" ? [t.entryId] : [])));
			const omitted = projection.reducedBlocks;
			for (const r of pairProjection(snapshot).ranges) for (const id of r.sourceEntryIds) hidden.add(id);
			const documents: ContextDocument[] = [...history.values()];
			for (const b of blocks) {
				if (applied.has(b.blockId)) for (const id of b.originalBlockIds) hidden.add(id);
			}
			for (const e of entries) documents.push({
				...raw(e), kind: "raw", sourceEntryIds: [e.entryId], role: e.messages[0]?.role,
				resident: snapshot.visibleIds.has(e.entryId) && !hidden.has(e.entryId),
			});
			for (const b of blocks) documents.push({
				...summary(b), kind: "p1", sourceEntryIds: b.originalBlockIds,
				resident: applied.has(b.blockId) && !omitted.has(b.blockId),
			});
			const revision = digest(documents.map(d => [d.id, d.version, d.resident]));
			// Keep complete membership in the journal. A long phase can have thousands of sources.
			const data = { scope, revision, documents, complete: true, sourceRefLimit: 4 };
			// An exact query already has the complete raw text available. Apply the
			// reader's literal predicate once before building FTS chunks. Keep all
			// source metadata for enrichment and the canonical reader for budgets,
			// cursor validation, positions and the final match.
			const literal = input.mode === "exact" && input.query?.length <= 2048 && input.query.trim()
				? new RegExp(input.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu") : undefined;
			const candidates = literal ? { ...data, documents: documents.filter(d => literal.test(d.text)),
				revision: digest([revision, input.query]) } : data;
			const index = this.indexFor(scope, literal ? "exact" : "lexical");
			// Keep ranking fixed across pages. On a cold branch, advance a bounded
			// number of slices per request instead of charging a model turn per slice.
			for (let i = 0; i < 8; i++) {
				const progress = index.synchronize(candidates, {
					chunkBudget: 1024,
					continuation: !!input.cursor,
					filterResident: input.includeResident === false,
				});
				if (input.cursor || progress.complete || !progress.writtenChunks) break;
			}
			// The shared reader excludes the open search invocation, including on
			// continuation pages. A nested call has a Codemode carrier in Pi.
			// Adapt only that invocation view, never the indexed evidence or versions.
			const calls = entries.slice();
			for (let i = calls.length - 1; i >= 0; --i) {
				const e = calls[i];
				if (e.messages.every(m => m.role === "toolResult")) continue;
				calls[i] = { ...e, messages: e.messages.map(m => m.role === "assistant" && Array.isArray(m.content)
					? { ...m, content: m.content.map(p => p.type === "toolCall" && p.name === "codemode"
						? { ...p, name: "ctx_search" } : p) } : m) };
				break;
			}
			const reader = createContextReader(index, data, calls, count);
			let page = reader.search(input);
			// Literal scan positions can cross many empty slices, even after
			// indexing finished. Keep the first real page and its exact budget.
			for (let i = 0; i < 31 && page.cursor && !page.hits.length; i++)
				page = reader.search({ ...input, cursor: page.cursor });
			return measured(page);
		};
		return {
			expand: (input: ContextRead) => measured(expandContext(input, { scope, entries, document: id => document(id, input.version) }, count)),
			search,
		};
	}
}

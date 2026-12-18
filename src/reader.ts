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

/** A disposable, path-scoped cache. The Pi session remains the only raw source. */
export class PiReader {
	private active?: { scope: string; db: DatabaseSync; index: ContextIndex };

	close() {
		this.active?.db.close();
		this.active = undefined;
	}

	private indexFor(scope: string) {
		if (this.active?.scope !== scope) {
			this.close();
			const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
			const db = new DatabaseSync(":memory:");
			try {
				this.active = { scope, db, index: createContextIndex(db) };
			} catch (error) {
				db.close();
				throw error;
			}
		}
		return this.active.index;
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
			id: "block:" + b.blockId, version: digest([scope, b]), text: b.text,
		});

		// Resolve an address against the same on-path entries as search. Render
		// and hash only its document, without opening the search database.
		const document = (id: string) => {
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
			const documents: ContextDocument[] = [];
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
			const index = this.indexFor(scope);
			index.synchronize(data, {
				continuation: !!input.cursor,
				filterResident: input.includeResident === false,
			});
			return measured(createContextReader(index, data, entries, count).search(input));
		};
		return {
			expand: (input: ContextRead) => measured(expandContext(input, { scope, entries, document }, count)),
			search,
		};
	}
}

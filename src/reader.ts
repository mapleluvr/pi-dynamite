import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { ancestorIds } from "./entries.ts";
import { feedbackFor } from "./feedback.ts";
import type { DynamiteConfig } from "./config.ts";
import type { HostView } from "./runtime.ts";
import { selectAppliedBlocks } from "./projection.ts";
import { projectionState, type Snapshot } from "./snapshot.ts";
import { pairProjection } from "./vendor/tool-pairs.js";
import {
	createContextIndex,
	createContextReader,
	rawContextText,
	type ContextDocument,
	type ContextIndex,
	type ContextSearch,
} from "./vendor/context-retrieval.js";

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

/** A disposable, path-scoped cache. The Pi session remains the only raw source. */
export class PiReader {
	private active?: { scope: string; db: DatabaseSync; index: ContextIndex };

	close() {
		this.active?.db.close();
		this.active = undefined;
	}

	open(
		snapshot: Snapshot,
		view: HostView,
		config: DynamiteConfig,
		search?: Pick<ContextSearch, "cursor" | "includeResident">,
	) {
		const { byId, leafId, ordinals, state } = snapshot;
		const scope = JSON.stringify([snapshot.identity.sessionId, snapshot.path]);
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
		const onPath = ancestorIds(byId, leafId);
		const entries = [...byId.values()]
			.filter((e) => onPath.has(e.id) && ordinals.has(e.id))
			.map((e) => ({ entryId: e.id, ordinal: ordinals.get(e.id), messages: view.toMessages(e) }));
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
		const blocks: ContextDocument[] = [];
		for (const b of state.blocks.values()) {
			if (!b.originalBlockIds.every((id) => onPath.has(id))) continue;
			if (applied.has(b.blockId)) for (const id of b.originalBlockIds) hidden.add(id);
			blocks.push({
				id: "block:" + b.blockId,
				version: digest([scope, b]),
				kind: "p1",
				text: b.text,
				sourceEntryIds: b.originalBlockIds,
				resident: applied.has(b.blockId) && !omitted.has(b.blockId),
			});
		}
		const documents: ContextDocument[] = entries.map((e) => ({
			id: "entry:" + e.entryId,
			version: digest([scope, e.entryId, e.messages]),
			kind: "raw",
			sourceEntryIds: [e.entryId],
			text: e.messages.map(rawContextText).join("\n"),
			role: e.messages[0]?.role,
			resident: snapshot.visibleIds.has(e.entryId) && !hidden.has(e.entryId),
		}));
		documents.push(...blocks);
		const revision = digest(documents.map((d) => [d.id, d.version, d.resident]));
		const data = { scope, revision, documents, complete: true };
		this.active.index.synchronize(data, {
			continuation: !!search?.cursor,
			filterResident: search?.includeResident === false,
		});
		const { countText, empirical } = feedbackFor(config, view.feedbackModel, snapshot.identity.agentDir);
		if (!empirical || !countText) return createContextReader(this.active.index, data, entries, countText);
		// The shared reader infers "exact" from a supplied encoder. Size the
		// actual JSON envelope, including the estimate flag, during pagination.
		const reader = createContextReader(this.active.index, data, entries,
			json => countText(JSON.stringify({ ...JSON.parse(json), estimated: true })));
		return {
			expand: (input: Parameters<typeof reader.expand>[0]) => ({ ...reader.expand(input), estimated: true }),
			search: (input: Parameters<typeof reader.search>[0]) => ({ ...reader.search(input), estimated: true }),
		};
	}
}

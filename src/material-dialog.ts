import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { MaterialRow } from "./material-review.ts";
import type { DynamiteRuntime, HostView } from "./runtime.ts";
import { safeLocalText } from "./working-history.ts";

/** Explicit local read. Keep the body out of notifications and the panel model. */
export async function readOriginal(ctx: ExtensionCommandContext, tag: number | string, text: string) {
	await ctx.ui.custom<void>((tui, theme, bindings, done) => {
		let top = 0, width = 0, height = 1;
		let lines: string[] = [];
		const bottom = () => Math.max(0, lines.length - height);
		return {
			invalidate() { width = 0; },
			render(columns: number) {
				const size = Math.max(1, columns);
				if (width !== size) {
					lines = wrapTextWithAnsi(text, size);
					width = size;
				}
				height = Math.max(1, Math.min(18, tui.terminal.rows - 9));
				top = Math.min(top, bottom());
				const range = (top + 1) + "–" + Math.min(lines.length, top + height) + "/" + lines.length;
				const back = bindings.getKeys("tui.select.cancel").join("/");
				return [
					theme.fg("accent", (typeof tag === "string" ? tag : "Original #" + tag) + " · local only · " + range),
					...lines.slice(top, top + height),
					theme.fg("muted", "↑↓ scroll · PgUp/PgDn · " + back + " back"),
				].map(line => truncateToWidth(line, size, "…"));
			},
			handleInput(data: string) {
				if (bindings.matches(data, "tui.select.cancel") || bindings.matches(data, "tui.select.confirm")) return done();
				if (bindings.matches(data, "tui.select.up")) top--;
				else if (bindings.matches(data, "tui.select.down")) top++;
				else if (matchesKey(data, Key.home)) top = 0;
				else if (matchesKey(data, Key.end)) top = bottom();
				else if (matchesKey(data, Key.pageUp)) top -= height;
				else if (matchesKey(data, Key.pageDown)) top += height;
				else return;
				top = Math.min(bottom(), Math.max(0, top));
				tui.requestRender();
			},
		};
	}, { overlay: false });
}

/** Choices contain navigation only. Show evidence in a private scrollable
 * surface on request. No summary or original in notifications or settings. */
export async function browseHistory(ctx: ExtensionCommandContext, runtime: DynamiteRuntime, host: () => HostView) {
	const sections = {
		"Resume · latest evidence": "resume",
		"User instructions": "users",
		"Tool receipts and decisions": "receipts",
		"Failed tools · check effects": "failures",
		"Phase summaries": "phases",
		"Agent notes": "notes",
		"Reduction decisions": "decisions",
	} as const;
	while (true) {
		const choice = await ctx.ui.select("Working history · this branch", [...Object.keys(sections), "Back"]);
		if (!choice || !Object.hasOwn(sections, choice)) return;
		const kind = sections[choice as keyof typeof sections];
		let before: number | undefined;
		while (true) {
			const data = runtime.history(host(), kind, before);
			if (!data || !("caution" in data)) return;
			const choices = new Map<string, {tag:number} | {id:string;version:string}>();
			const lines = [data.caution];
			const older = "nextBefore" in data && typeof data.nextBefore === "number" ? data.nextBefore : undefined;
			for (const rows of ["users" in data ? data.users : undefined, "results" in data ? data.results : undefined,
				"decisions" in data ? data.decisions : undefined, "phases" in data ? data.phases : undefined,
				"notes" in data ? data.notes : undefined]) {
				if (!rows) continue;
				for (const row of rows) {
					const label = "tag" in row ? "#" + row.tag + (row.kind === "receipt" ? " " + row.tool + " · " + row.status : " user")
						: "reason" in row ? "Decision " + row.position : row.id;
					choices.set(safeLocalText(label), row);
					lines.push("", label + " · " + (row.time ?? ""), "reason" in row ? row.reason : row.text);
					if ("tag" in row && row.kind === "receipt" && row.callTag) {
						lines.push("Call #" + row.callTag);
						choices.set("Call #" + row.callTag, { tag:row.callTag });
					}
					if ("failures" in row) {
						lines.push("Sources #" + row.first + "–" + row.last + " · " + row.sourceCount + " entries" +
							" · " + row.failures + " failed result(s) · " + row.preservedUsers + " user entries kept" +
							(row.preservedCustom ? " · " + row.preservedCustom + " collaboration entries kept" : ""));
					}
					if ("archive" in row && row.archive) {
						const a = row.archive;
						lines.push("Archive: " + a.state + ("phase" in a ? " · " + a.phase : a.tags ? " · review " + a.tags : ""));
					}
					if ("newer" in row && row.newer) {
						lines.push("Newer at delivery: " + Object.entries(row.newer).map(([k,t]) => k + " #" + t).join(", "));
					}
					if ("replaces" in row) for (const prior of row.replaces ?? []) {
						lines.push("Revises " + prior.id);
						choices.set("Earlier " + prior.id, prior);
					}
					if ("reason" in row) {
						lines.push("Marked: " + row.targets.join(", ") + (row.count > row.targets.length ? "…" : ""));
						if (row.at) {
							lines.push("Recorded at #" + row.at);
							choices.set("Original #" + row.at, { tag: row.at });
						}
					}
					if ("tag" in row && row.kind === "receipt" && row.nested?.length) {
						const scope = row.nestedCount > row.nested.length ? " (showing " + row.nested.length + " of " + row.nestedCount + ")" : "";
						lines.push("Nested" + scope + ": " + row.nested.map(c => c.tool + " " + c.status).join(", "));
					}
				}
			}
			const title = choice + (choices.size ? "" : " · empty");
			await readOriginal(ctx, title, safeLocalText(lines.join("\n")));
			if (!choices.size) break;
			const more = "Earlier entries";
			const next = await ctx.ui.select("Read full original · local", ["Back", ...choices.keys(), ...(older ? [more] : [])]);
			if (!next || next === "Back") break;
			if (next === more) { before = older; continue; }
			const row = choices.get(next);
			if (!row) break;
			const input = "tag" in row ? {tag:row.tag} : {id:row.id, version:row.version};
			await readOriginal(ctx, next, runtime.localHistory(host(), input));
		}
	}
}

export async function chooseMaterial(ctx: ExtensionCommandContext, row: MaterialRow, source: (tag: number) => string) {
	const group = row.commentary ? "Queue whole step including assistant text" : "Queue whole step";
	const results = "Queue remaining results only";
	const reasoning = "Queue reasoning only";
	const originals = new Map([row.tag, ...row.results].map((tag, i) => [
		"Read original #" + tag + (i ? " · result · " + row.resultStates[i - 1] : " · assistant & calls"), tag,
	] as const));
	const title = [
		"#" + row.tag + " · " + row.tools,
		"Arguments ~" + row.arguments + " · reasoning ~" + row.reasoning,
		"Results " + row.results.length + " · " + row.omitted + " omitted · " + row.queued + " queued",
		...(row.commentary ? ["Whole step will remove assistant text."] : []),
		"Only queue spent material. Apply in Changes.",
	].join("\n");
	while (true) {
		const chosen = await ctx.ui.select(title, ["Cancel", ...originals.keys(), ...(row.selective ? [reasoning] : []),
			...(row.remaining.length > 1 ? [results] : []), group]);
		if (chosen === group) return "group";
		if (chosen === results) return "results";
		if (chosen === reasoning) return "reasoning";
		const tag = chosen && originals.get(chosen);
		if (!tag) return;
		await readOriginal(ctx, tag, source(tag));
	}
}

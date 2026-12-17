import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { MaterialRow } from "./material-review.ts";

/** Explicit local read. Keep the body out of notifications and the panel model. */
async function readOriginal(ctx: ExtensionCommandContext, tag: number, text: string) {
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
					theme.fg("accent", "Original #" + tag + " · local only · " + range),
					...lines.slice(top, top + height),
					theme.fg("muted", "↑↓ scroll · PgUp/PgDn · " + back + " back"),
				].map(line => truncateToWidth(line, size, ""));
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

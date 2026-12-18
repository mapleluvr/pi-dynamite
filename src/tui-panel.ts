/**
 * Two-pane `/dynamite` workbench.
 *
 * The panel is I/O-free: it renders descriptors and reports a semantic outcome
 * plus its own state. The caller (index.ts) owns the loop — it closes the panel
 * before opening any other dialog, then reopens the panel at the returned state.
 * That keeps Pi's built-in input handling and IME behaviour intact and avoids
 * nested custom-component focus.
 *
 * Custom components are TUI-only; hosts without a terminal use the plain dialog
 * path in index.ts instead.
 */

import type {
	ExtensionCommandContext,
	KeybindingsManager,
	Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";

import type { PanelCategory, PanelRow } from "./panel.ts";

/** Which pane currently owns the keyboard. */
export type PanelPane = "categories" | "fields";

export type PanelState = {
	categoryId?: string;
	fieldId?: string;
	focusedPane: PanelPane;
	categoryScrollOffset: number;
	fieldScrollOffset: number;
	/** Narrow layouts show one screen at a time; this is the visible one. */
	narrowScreen: PanelPane;
};

/** What the panel asks the caller to do next. */
export type PanelResult = {
	type: "edit" | "action" | "search" | "back";
	categoryId?: string;
	fieldId?: string;
	state: PanelState;
};

export type PanelModel = {
	title: string;
	subtitle?: string;
	categories: PanelCategory[];
	initialState?: Partial<PanelState>;
};

export type DynamitePanelOptions = PanelModel & {
	theme: Theme;
	keybindings: KeybindingsManager;
	requestRender: () => void;
	done: (result: PanelResult) => void;
	maxVisibleRows?: number;
};

export type VisibleWindow = {
	startIndex: number;
	endIndex: number;
	offset: number;
};

/** Side-by-side panes need this much room; below it the panel shows one screen. */
const WIDE_MIN_COLUMNS = 88;
const DEFAULT_MAX_VISIBLE_ROWS = 9;

function clampInteger(value: unknown, minimum: number, maximum: number): number {
	const integer =
		typeof value === "number" && Number.isInteger(value) ? value : minimum;
	return Math.max(minimum, Math.min(integer, maximum));
}

/** Bounded window that always keeps the selected row visible. */
export function getVisibleWindow(
	totalItems: number,
	selectedIndex: number,
	requestedOffset: number,
	maxVisible: number,
): VisibleWindow {
	if (totalItems <= 0 || maxVisible <= 0) {
		return { startIndex: 0, endIndex: 0, offset: 0 };
	}
	const count = Math.min(totalItems, Math.max(1, Math.floor(maxVisible)));
	const selected = clampInteger(selectedIndex, 0, totalItems - 1);
	let offset = clampInteger(requestedOffset, 0, Math.max(0, totalItems - count));
	if (selected < offset) offset = selected;
	if (selected >= offset + count) offset = selected - count + 1;
	offset = clampInteger(offset, 0, Math.max(0, totalItems - count));
	return {
		startIndex: offset,
		endIndex: Math.min(totalItems, offset + count),
		offset,
	};
}

/**
 * Resolves a possibly-stale state against the current descriptors. Removed
 * categories and fields fall back to the first entry, and offsets from a
 * different category are reset rather than clamped into an unrelated list.
 */
export function normalizePanelState(
	categories: PanelCategory[],
	initialState: Partial<PanelState> = {},
): PanelState {
	const requestedCategory = initialState.categoryId;
	const category =
		categories.find((entry) => entry.id === requestedCategory) ?? categories[0];
	const categoryRetained =
		category !== undefined && category.id === requestedCategory;
	const requestedField = initialState.fieldId;
	const field =
		category?.rows.find((entry) => entry.id === requestedField) ??
		category?.rows[0];
	const fieldRetained = field !== undefined && field.id === requestedField;
	return {
		categoryId: category?.id,
		fieldId: field?.id,
		focusedPane: initialState.focusedPane === "fields" ? "fields" : "categories",
		categoryScrollOffset: categoryRetained
			? clampInteger(
					initialState.categoryScrollOffset,
					0,
					Math.max(0, categories.length - 1),
				)
			: 0,
		fieldScrollOffset: fieldRetained
			? clampInteger(
					initialState.fieldScrollOffset,
					0,
					Math.max(0, (category?.rows.length ?? 0) - 1),
				)
			: 0,
		narrowScreen:
		initialState.narrowScreen === "fields" ? "fields" : "categories",
	};
}

function padAnsi(text: string, width: number): string {
	const bounded = truncateToWidth(text, Math.max(0, width), "…");
	return `${bounded}${" ".repeat(Math.max(0, width - visibleWidth(bounded)))}`;
}

export class DynamitePanel implements Component {
	private readonly title: string;
	private readonly subtitle?: string;
	private readonly categories: PanelCategory[];
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly requestRender: () => void;
	private readonly done: (result: PanelResult) => void;
	private readonly maxVisibleRows: number;
	private state: PanelState;
	private lastWidth = WIDE_MIN_COLUMNS;
	private lastRenderedWide: boolean | undefined;

	constructor(options: DynamitePanelOptions) {
		this.title = options.title;
		this.subtitle = options.subtitle;
		this.categories = options.categories;
		this.theme = options.theme;
		this.keybindings = options.keybindings;
		this.requestRender = options.requestRender;
		this.done = options.done;
		this.maxVisibleRows = Math.max(
			1,
			Math.floor(options.maxVisibleRows ?? DEFAULT_MAX_VISIBLE_ROWS),
		);
		this.state = normalizePanelState(this.categories, options.initialState);
	}

	invalidate(): void {}

	getState(): PanelState {
		return { ...this.state };
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		const wide = safeWidth >= WIDE_MIN_COLUMNS;
		// Carry the pane the user was working in across a live resize, so
		// widening or narrowing does not silently move their focus.
		if (this.lastRenderedWide === undefined && !wide) {
			this.state = { ...this.state, focusedPane: this.state.narrowScreen };
		} else if (this.lastRenderedWide !== undefined && this.lastRenderedWide !== wide) {
			this.state = wide
				? { ...this.state, focusedPane: this.state.narrowScreen }
				: { ...this.state, narrowScreen: this.state.focusedPane };
		}
		this.lastRenderedWide = wide;
		this.lastWidth = safeWidth;
		const lines = wide ? this.renderWide(safeWidth) : this.renderNarrow(safeWidth);
		return lines.map((line) => truncateToWidth(line, safeWidth, "…"));
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.up")) {
			this.moveSelection(-1);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down")) {
			this.moveSelection(1);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			this.confirmSelection();
			return;
		}
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.cancel();
			return;
		}
		if (matchesKey(data, Key.slash)) {
			this.done({ type: "search", state: this.getState() });
			return;
		}
		if (matchesKey(data, Key.tab)) {
			if (this.isWide())
				this.setFocusedPane(
					this.state.focusedPane === "categories" ? "fields" : "categories",
				);
			return;
		}
		if (matchesKey(data, Key.left)) {
			this.moveLeft();
			return;
		}
		if (matchesKey(data, Key.right)) this.moveRight();
	}

	private currentCategory(): PanelCategory | undefined {
		return (
			this.categories.find((entry) => entry.id === this.state.categoryId) ??
			this.categories[0]
		);
	}

	private currentRow(): PanelRow | undefined {
		const category = this.currentCategory();
		return (
			category?.rows.find((entry) => entry.id === this.state.fieldId) ??
			category?.rows[0]
		);
	}

	private isWide(): boolean {
		return this.lastWidth >= WIDE_MIN_COLUMNS;
	}

	private onCategories(): boolean {
		return this.isWide()
			? this.state.focusedPane === "categories"
			: this.state.narrowScreen === "categories";
	}

	private setState(next: PanelState): void {
		this.state = next;
		this.requestRender();
	}

	private setFocusedPane(focusedPane: PanelPane): void {
		if (this.state.focusedPane === focusedPane) return;
		this.setState({ ...this.state, focusedPane });
	}

	private moveSelection(delta: number): void {
		if (this.onCategories()) this.moveCategory(delta);
		else this.moveField(delta);
	}

	private moveCategory(delta: number): void {
		if (this.categories.length === 0) return;
		const current = Math.max(
			0,
			this.categories.findIndex((entry) => entry.id === this.state.categoryId),
		);
		const nextIndex =
			(current + delta + this.categories.length) % this.categories.length;
		const category = this.categories[nextIndex]!;
		const window = getVisibleWindow(
			this.categories.length,
			nextIndex,
			this.state.categoryScrollOffset,
			this.maxVisibleRows,
		);
		this.setState({
			...this.state,
			categoryId: category.id,
			fieldId: category.rows[0]?.id,
			categoryScrollOffset: window.offset,
			fieldScrollOffset: 0,
		});
	}

	private moveField(delta: number): void {
		const category = this.currentCategory();
		if (!category || category.rows.length === 0) return;
		const current = Math.max(
			0,
			category.rows.findIndex((entry) => entry.id === this.state.fieldId),
		);
		const nextIndex =
			(current + delta + category.rows.length) % category.rows.length;
		const window = getVisibleWindow(
			category.rows.length,
			nextIndex,
			this.state.fieldScrollOffset,
			this.maxVisibleRows,
		);
		this.setState({
			...this.state,
			fieldId: category.rows[nextIndex]!.id,
			fieldScrollOffset: window.offset,
		});
	}

	private confirmSelection(): void {
		if (this.onCategories()) {
			if (this.isWide()) this.setFocusedPane("fields");
			else
				this.setState({
					...this.state,
					focusedPane: "fields",
					narrowScreen: "fields",
				});
			return;
		}
		const category = this.currentCategory();
		const row = this.currentRow();
		if (!category || !row) return;
		if (row.kind === "link" && row.page) {
			this.setState(normalizePanelState(this.categories, {
				categoryId: row.page, fieldId: row.field, narrowScreen: "fields", focusedPane: "fields",
			}));
			return;
		}
		if (row.kind === "readonly") return;
		this.done({
			type: row.kind === "action" ? "action" : "edit",
			categoryId: category.id,
			fieldId: row.id,
			state: this.getState(),
		});
	}

	private cancel(): void {
		if (!this.isWide() && this.state.narrowScreen === "fields") {
			this.setState({
				...this.state,
				focusedPane: "categories",
				narrowScreen: "categories",
			});
			return;
		}
		this.done({ type: "back", state: this.getState() });
	}

	private moveLeft(): void {
		if (this.isWide()) {
			this.setFocusedPane("categories");
			return;
		}
		if (this.state.narrowScreen === "fields") {
			this.setState({
				...this.state,
				focusedPane: "categories",
				narrowScreen: "categories",
			});
		}
	}

	private moveRight(): void {
		if (this.isWide()) {
			this.setFocusedPane("fields");
			return;
		}
		if (this.state.narrowScreen === "categories") {
			this.setState({
				...this.state,
				focusedPane: "fields",
				narrowScreen: "fields",
			});
		}
	}

	private renderWide(width: number): string[] {
		const categoryWidth = Math.min(30, Math.max(24, Math.floor(width * 0.3)));
		const fieldWidth = Math.max(1, width - categoryWidth - 3);
		const compose = (left: string, right: string) =>
			`${padAnsi(left, categoryWidth)} | ${truncateToWidth(right, fieldWidth, "…")}`;
		const categoryIndex = Math.max(
			0,
			this.categories.findIndex((entry) => entry.id === this.state.categoryId),
		);
		const categoryWindow = getVisibleWindow(
			this.categories.length,
			categoryIndex,
			this.state.categoryScrollOffset,
			this.maxVisibleRows,
		);
		const category = this.currentCategory();
		const rows = category?.rows ?? [];
		const fieldIndex = Math.max(
			0,
			rows.findIndex((entry) => entry.id === this.state.fieldId),
		);
		const fieldWindow = getVisibleWindow(
			rows.length,
			fieldIndex,
			this.state.fieldScrollOffset,
			this.maxVisibleRows,
		);
		const visibleCategories = this.categories.slice(
			categoryWindow.startIndex,
			categoryWindow.endIndex,
		);
		const visibleRows = rows.slice(fieldWindow.startIndex, fieldWindow.endIndex);

		const lines: string[] = [this.theme.fg("muted", this.title)];
		if (this.subtitle) lines.push(this.theme.fg("accent", this.subtitle));
		lines.push(
			compose(
				this.state.focusedPane === "categories"
					? "Categories [focus]"
					: "Categories",
				this.fieldHeader(rows, fieldIndex),
			),
		);
		const rowCount = Math.max(visibleCategories.length, visibleRows.length, 1);
		for (let row = 0; row < rowCount; row += 1) {
			const categoryEntry = visibleCategories[row];
			const fieldEntry = visibleRows[row];
			lines.push(
				compose(
					categoryEntry ? this.renderCategoryRow(categoryEntry) : "",
					fieldEntry ? this.renderFieldRow(fieldEntry) : "",
				),
			);
		}
		this.help(lines, width, fieldWidth);
		this.footer(lines, width, this.wideFooter());
		return lines;
	}

	private renderNarrow(width: number): string[] {
		const category = this.currentCategory();
		const lines: string[] = [];
		if (this.state.narrowScreen === "categories") {
			const selectedIndex = Math.max(
				0,
				this.categories.findIndex((entry) => entry.id === this.state.categoryId),
			);
			const window = getVisibleWindow(
				this.categories.length,
				selectedIndex,
				this.state.categoryScrollOffset,
				this.maxVisibleRows,
			);
			lines.push(this.theme.fg("muted", this.title));
			if (this.subtitle) lines.push(this.theme.fg("accent", this.subtitle));
			lines.push("Categories [focus]");
			for (const entry of this.categories.slice(
				window.startIndex,
				window.endIndex,
			))
				lines.push(this.renderCategoryRow(entry));
			this.footer(lines, width, this.narrowCategoryFooter());
			return lines;
		}

		const rows = category?.rows ?? [];
		const selectedIndex = Math.max(
			0,
			rows.findIndex((entry) => entry.id === this.state.fieldId),
		);
		const window = getVisibleWindow(
			rows.length,
			selectedIndex,
			this.state.fieldScrollOffset,
			this.maxVisibleRows,
		);
		lines.push(
			this.theme.fg("muted", visibleWidth(this.title) + 4 + (category?.label.length ?? 0) <= width
				? `${this.title} › ${category?.label ?? ""}` : `Dynamite › ${category?.label ?? ""}`),
		);
		if (this.subtitle) lines.push(this.theme.fg("accent", this.subtitle));
		lines.push(this.fieldHeader(rows, selectedIndex));
		for (const entry of rows.slice(window.startIndex, window.endIndex))
			lines.push(this.renderFieldRow(entry));
		this.help(lines, width);
		this.footer(lines, width, this.narrowFieldFooter());
		return lines;
	}

	private fieldHeader(rows: PanelRow[], index: number) {
		const label = this.state.focusedPane === "fields" ? "Fields [focus]" : "Fields";
		return rows.length > this.maxVisibleRows ? label + "  " + (index + 1) + "/" + rows.length : label;
	}

	private renderCategoryRow(category: PanelCategory): string {
		const selected = category.id === this.state.categoryId;
		const marker = selected
			? this.state.focusedPane === "categories"
				? "> "
				: "* "
			: "  ";
		const value = `${marker}${category.label}`;
		return selected ? this.theme.fg("accent", value) : value;
	}

	private renderFieldRow(row: PanelRow): string {
		const selected = row.id === this.state.fieldId;
		const marker = selected
			? this.state.focusedPane === "fields"
				? "> "
				: "* "
			: "  ";
		const display = row.currentValue;
		const value = marker + row.label.padEnd(17) + (display ? "  " + display : "");
		return selected ? this.theme.fg("accent", value) : value.trimEnd();
	}

	private help(lines: string[], width: number, fieldWidth = width) {
		const row = this.currentRow();
		if (!row) return;
		if (this.state.focusedPane === "fields" && visibleWidth(this.renderFieldRow(row)) > fieldWidth) {
			for (const text of [row.label, row.currentValue]) {
				if (text) lines.push(...wrapTextWithAnsi(this.theme.fg("accent", text), width));
			}
		}
		const label = row.kind === "readonly" ? "Read only" : row.kind === "link" ? "Open" :
			row.kind === "action" ? "Action" : "Edit";
		const hint = label + " · " + row.description;
		let line = "";
		for (const word of hint.split(/\s+/)) {
			if (line && visibleWidth(line + " " + word) > width) {
				lines.push(this.theme.fg("muted", line));
				line = "";
			}
			line += (line ? " " : "") + word;
		}
		if (line) lines.push(this.theme.fg("muted", line));
	}

	private footer(lines: string[], width: number, shortcuts: string) {
		let line = "";
		for (const action of shortcuts.split("  ")) {
			if (line && visibleWidth(line + "  " + action) > width) {
				lines.push(this.theme.fg("muted", line));
				line = "";
			}
			line += (line ? "  " : "") + action;
		}
		lines.push(this.theme.fg("muted", line));
	}

	private configuredMovement(): string {
		const up = this.keybindings.getKeys("tui.select.up").join("/");
		const down = this.keybindings.getKeys("tui.select.down").join("/");
		return `${up}/${down}`;
	}

	private wideFooter(): string {
		const confirm = this.keybindings.getKeys("tui.select.confirm").join("/");
		const cancel = this.keybindings.getKeys("tui.select.cancel").join("/");
		return `Tab/Left/Right pane  ${this.configuredMovement()} move  ${confirm} open  / search  ${cancel} back`;
	}

	private narrowCategoryFooter(): string {
		const confirm = this.keybindings.getKeys("tui.select.confirm").join("/");
		const cancel = this.keybindings.getKeys("tui.select.cancel").join("/");
		return `${this.configuredMovement()} move  Right/${confirm} open  / search  ${cancel} close`;
	}

	private narrowFieldFooter(): string {
		const confirm = this.keybindings.getKeys("tui.select.confirm").join("/");
		const cancel = this.keybindings.getKeys("tui.select.cancel").join("/");
		return `Left/${cancel} pages  / search  ${confirm} open  ${this.configuredMovement()} move`;
	}
}

/**
 * Opens the panel through Pi's single non-overlay custom wrapper. The caller
 * reopens it with the returned state after handling the result.
 */
export async function openDynamitePanel(
	ctx: ExtensionCommandContext,
	model: PanelModel,
	state?: Partial<PanelState>,
): Promise<PanelResult> {
	return await ctx.ui.custom<PanelResult>(
		(tui, theme, keybindings, done) =>
			new DynamitePanel({
				...model,
				initialState: state ?? model.initialState,
				maxVisibleRows: Math.min(DEFAULT_MAX_VISIBLE_ROWS, Math.max(2, (tui.terminal?.rows ?? 30) - 11)),
				theme,
				keybindings,
				requestRender: () => tui.requestRender(),
				done,
			}),
		{ overlay: false },
	);
}

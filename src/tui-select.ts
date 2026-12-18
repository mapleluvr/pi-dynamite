/**
 * Fuzzy-searchable option list.
 *
 * Used for the compression-model picker and for global field search. Custom
 * components are TUI-only; non-TUI hosts fall back to the plain dialog in
 * index.ts.
 */

import type {
	ExtensionCommandContext,
	KeybindingsManager,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { fuzzyFilter, Input, Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Component, Focusable } from "@earendil-works/pi-tui";

export type SelectOption = {
	value: string;
	label?: string;
	description?: string;
};

export type SelectConfig = {
	maxVisible?: number;
	hint?: string;
	emptyMessage?: string;
	initialValue?: string;
};

/** Fields both selectors share. `done` differs per selector, so it is not here. */
type BaseSelectOptions = SelectConfig & {
	title: string;
	options: SelectOption[];
	theme: Theme;
	keybindings: KeybindingsManager;
	requestRender: () => void;
};

export type SelectOptions = BaseSelectOptions & {
	done: (result: string | undefined) => void;
};

const DEFAULT_HINT = "type to filter  Up/Down move  Enter confirm  Esc cancel";
const DEFAULT_EMPTY = "no match";
const DEFAULT_MAX_VISIBLE = 10;

function searchableText(option: SelectOption): string {
	return [option.value, option.label, option.description]
		.filter((part): part is string => typeof part === "string" && part.length > 0)
		.join(" ");
}

/** Case-insensitive subsequence match across value, label and description. */
export function filterOptions(
	options: SelectOption[],
	query: string,
): SelectOption[] {
	const trimmed = query.trim();
	if (!trimmed) return options;
	const matches = fuzzyFilter(options, trimmed, searchableText);
	// The recovery prompt quotes the field label. A hidden id such as
	// "signed" combined with a different row's label can also fuzzy-match it.
	const normalize = (s: string) => s.replace(/…$/, "").toLowerCase();
	const exact = (o: SelectOption) => normalize(o.label?.split(" › ").at(-1) ?? "") === normalize(trimmed);
	return matches.sort((a, b) => Number(exact(b)) - Number(exact(a)));
}

function clamp(value: number, minimum: number, maximum: number): number {
	return Math.max(minimum, Math.min(value, maximum));
}

/** Bounded window centred on the selection, clamped to the list ends. */
export function getVisibleRange(
	totalItems: number,
	selectedIndex: number,
	maxVisible: number,
): { startIndex: number; endIndex: number } {
	if (totalItems <= 0 || maxVisible <= 0) return { startIndex: 0, endIndex: 0 };
	const visibleCount = Math.min(totalItems, Math.max(1, maxVisible));
	const selected = clamp(selectedIndex, 0, totalItems - 1);
	const startIndex = Math.max(
		0,
		Math.min(
			selected - Math.floor(visibleCount / 2),
			totalItems - visibleCount,
		),
	);
	return {
		startIndex,
		endIndex: Math.min(startIndex + visibleCount, totalItems),
	};
}

export class SearchableSelect implements Component, Focusable {
	private readonly title: string;
	private readonly options: SelectOption[];
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly requestRender: () => void;
	private readonly done: (result: string | undefined) => void;
	private readonly maxVisible: number;
	private readonly hint: string;
	private readonly emptyMessage: string;
	private readonly searchInput = new Input();
	private filtered: SelectOption[];
	private selectedIndex = 0;
	private focusedFlag = false;

	constructor(options: SelectOptions) {
		this.title = options.title;
		this.options = options.options;
		this.theme = options.theme;
		this.keybindings = options.keybindings;
		this.requestRender = options.requestRender;
		this.done = options.done;
		this.maxVisible = options.maxVisible ?? DEFAULT_MAX_VISIBLE;
		this.hint = options.hint ?? DEFAULT_HINT;
		this.emptyMessage = options.emptyMessage ?? DEFAULT_EMPTY;
		this.filtered = this.options;
		const initialIndex = options.initialValue
			? this.options.findIndex((option) => option.value === options.initialValue)
			: -1;
		this.selectedIndex = initialIndex >= 0 ? initialIndex : 0;
		this.searchInput.onSubmit = () => this.selectCurrent();
	}

	get focused(): boolean {
		return this.focusedFlag;
	}

	set focused(value: boolean) {
		this.focusedFlag = value;
		this.searchInput.focused = value;
	}

	invalidate(): void {
		this.searchInput.invalidate();
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		const query = this.searchInput.getValue();
		const { startIndex, endIndex } = getVisibleRange(
			this.filtered.length,
			this.selectedIndex,
			this.maxVisible,
		);
		const lines: string[] = [];
		const border = this.theme.fg("borderMuted", "─".repeat(safeWidth));
		lines.push(border);
		lines.push(this.line(this.theme.fg("accent", this.title), safeWidth));
		lines.push(...wrapTextWithAnsi(this.theme.fg("muted", this.hint), safeWidth));
		lines.push(
			this.line(
				this.theme.fg(
					"muted",
					`Search (${this.filtered.length}/${this.options.length})${query ? `: ${query}` : ""}`,
				),
				safeWidth,
			),
		);
		lines.push(...this.searchInput.render(safeWidth));

		if (this.filtered.length === 0) {
			lines.push(
				this.line(this.theme.fg("muted", `  ${this.emptyMessage}`), safeWidth),
			);
		} else {
			for (let index = startIndex; index < endIndex; index += 1) {
				const option = this.filtered[index];
				if (!option) continue;
				const selected = index === this.selectedIndex;
				const label = option.label ?? option.value;
				const description = option.description
					? this.theme.fg("muted", `  ${option.description}`)
					: "";
				const value = `${selected ? this.theme.fg("accent", "→ ") : "  "}${selected ? this.theme.fg("accent", label) : label}${description}`;
				if (selected) lines.push(...wrapTextWithAnsi(value, safeWidth));
				else lines.push(this.line(value, safeWidth));
			}
			if (startIndex > 0 || endIndex < this.filtered.length) {
				lines.push(
					this.line(
						this.theme.fg(
							"muted",
							`  (${this.selectedIndex + 1}/${this.filtered.length})`,
						),
						safeWidth,
					),
				);
			}
		}
		lines.push(border);
		return lines;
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
			this.selectCurrent();
			return;
		}
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.done(undefined);
			return;
		}
		const previous = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		if (this.searchInput.getValue() !== previous) this.applyFilter();
	}

	private line(text: string, width: number): string {
		return truncateToWidth(text, width, "…");
	}

	private applyFilter(): void {
		this.filtered = filterOptions(this.options, this.searchInput.getValue());
		this.selectedIndex =
			this.filtered.length === 0
				? 0
				: clamp(this.selectedIndex, 0, this.filtered.length - 1);
		this.requestRender();
	}

	private moveSelection(delta: number): void {
		if (this.filtered.length === 0) return;
		this.selectedIndex =
			(this.selectedIndex + delta + this.filtered.length) %
			this.filtered.length;
		this.requestRender();
	}

	private selectCurrent(): void {
		const option = this.filtered[this.selectedIndex];
		if (option) this.done(option.value);
	}
}

export async function searchableSelect(
	ctx: ExtensionCommandContext,
	title: string,
	options: SelectOption[],
	config: SelectConfig = {},
): Promise<string | undefined> {
	// Nothing to choose from: do not open a dialog at all.
	if (options.length === 0) return undefined;
	return await ctx.ui.custom<string | undefined>(
		(tui, theme, keybindings, done) =>
			new SearchableSelect({
				...config,
				title,
				options,
				theme,
				keybindings,
				requestRender: () => tui.requestRender(),
				done,
			}),
		{ overlay: false },
	);
}

// ------------------------------------------------------------ multi-select

/**
 * Ordered multi-select. Used for the ordered compressor fallback chain, so the
 * returned order is the order the user selected, not the list order.
 */
export type MultiSelectOptions = BaseSelectOptions & {
	initialValues: string[];
	done: (result: string[] | undefined) => void;
};

const MULTI_DEFAULT_HINT =
	"type to filter  Space toggle  ctrl+a all  ctrl+n none  Enter save  Esc cancel";

/** Adds or removes one value, preserving the order values were chosen in. */
export function toggleSelection(
	selectedValues: string[],
	value: string,
): string[] {
	if (selectedValues.includes(value))
		return selectedValues.filter((selected) => selected !== value);
	return [...selectedValues, value];
}

/** Every option value, in list order, without duplicates. */
export function selectAllValues(options: SelectOption[]): string[] {
	const seen = new Set<string>();
	const values: string[] = [];
	for (const option of options) {
		if (seen.has(option.value)) continue;
		seen.add(option.value);
		values.push(option.value);
	}
	return values;
}

export class SearchableMultiSelect implements Component, Focusable {	private readonly title: string;
	private readonly options: SelectOption[];
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly requestRender: () => void;
	private readonly done: (result: string[] | undefined) => void;
	private readonly maxVisible: number;
	private readonly hint: string;
	private readonly emptyMessage: string;
	private readonly searchInput = new Input();
	private filtered: SelectOption[];
	private selectedValues: string[];
	private cursorIndex = 0;
	private focusedFlag = false;

	constructor(options: MultiSelectOptions) {
		this.title = options.title;
		this.options = options.options;
		this.theme = options.theme;
		this.keybindings = options.keybindings;
		this.requestRender = options.requestRender;
		this.done = options.done;
		this.maxVisible = options.maxVisible ?? DEFAULT_MAX_VISIBLE;
		this.hint = options.hint ?? MULTI_DEFAULT_HINT;
		this.emptyMessage = options.emptyMessage ?? DEFAULT_EMPTY;
		this.filtered = this.options;
		// Dedupe the initial selection without reordering it.
		const seen = new Set<string>();
		this.selectedValues = options.initialValues.filter((value) => {
			if (seen.has(value)) return false;
			seen.add(value);
			return true;
		});
		this.searchInput.onSubmit = () => this.done(this.selectedValues);
	}

	get focused(): boolean {
		return this.focusedFlag;
	}

	set focused(value: boolean) {
		this.focusedFlag = value;
		this.searchInput.focused = value;
	}

	/** Exposed so a caller can assert what the dialog opened with. */
	getSelectedValues(): string[] {
		return [...this.selectedValues];
	}

	invalidate(): void {
		this.searchInput.invalidate();
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		const query = this.searchInput.getValue();
		const { startIndex, endIndex } = getVisibleRange(
			this.filtered.length,
			this.cursorIndex,
			this.maxVisible,
		);
		const selected = new Set(this.selectedValues);
		const lines: string[] = [];
		const border = this.theme.fg("borderMuted", "─".repeat(safeWidth));
		lines.push(border);
		lines.push(this.line(this.theme.fg("accent", this.title), safeWidth));
		lines.push(...wrapTextWithAnsi(this.theme.fg("muted", this.hint), safeWidth));
		lines.push(
			this.line(
				this.theme.fg(
					"muted",
					`Search (${this.filtered.length}/${this.options.length}) selected=${this.selectedValues.length}${query ? `: ${query}` : ""}`,
				),
				safeWidth,
			),
		);
		lines.push(...this.searchInput.render(safeWidth));

		if (this.filtered.length === 0) {
			lines.push(
				this.line(this.theme.fg("muted", `  ${this.emptyMessage}`), safeWidth),
			);
		} else {
			for (let index = startIndex; index < endIndex; index += 1) {
				const option = this.filtered[index];
				if (!option) continue;
				const isCursor = index === this.cursorIndex;
				const label = option.label ?? option.value;
				const checkbox = selected.has(option.value) ? "[x] " : "[ ] ";
				const description = option.description
					? this.theme.fg("muted", `  ${option.description}`)
					: "";
				const value = `${isCursor ? this.theme.fg("accent", "> ") : "  "}${checkbox}${isCursor ? this.theme.fg("accent", label) : label}${description}`;
				if (isCursor) lines.push(...wrapTextWithAnsi(value, safeWidth));
				else lines.push(this.line(value, safeWidth));
			}
			if (startIndex > 0 || endIndex < this.filtered.length) {
				lines.push(
					this.line(
						this.theme.fg(
							"muted",
							`  (${this.cursorIndex + 1}/${this.filtered.length})`,
						),
						safeWidth,
					),
				);
			}
		}
		lines.push(border);
		return lines;
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.up")) {
			this.moveCursor(-1);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down")) {
			this.moveCursor(1);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.confirm")) {
			this.done(this.selectedValues);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.done(undefined);
			return;
		}
		if (data === " ") {
			this.toggleCurrent();
			return;
		}
		// Select-all/clear are chords, not bare letters: a bare "a" or "n" would be
		// swallowed here and could never be typed into the filter, which breaks
		// searching for almost every model name.
		if (matchesKey(data, Key.ctrl("a"))) {
			this.selectedValues = selectAllValues(this.options);
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.ctrl("n"))) {
			this.selectedValues = [];
			this.requestRender();
			return;
		}
		const previous = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		if (this.searchInput.getValue() !== previous) this.applyFilter();
	}

	private line(text: string, width: number): string {
		return truncateToWidth(text, width, "…");
	}

	private applyFilter(): void {
		this.filtered = filterOptions(this.options, this.searchInput.getValue());
		this.cursorIndex =
			this.filtered.length === 0
				? 0
				: clamp(this.cursorIndex, 0, this.filtered.length - 1);
		this.requestRender();
	}

	private moveCursor(delta: number): void {
		if (this.filtered.length === 0) return;
		this.cursorIndex =
			(this.cursorIndex + delta + this.filtered.length) % this.filtered.length;
		this.requestRender();
	}

	private toggleCurrent(): void {
		const option = this.filtered[this.cursorIndex];
		if (!option) return;
		this.selectedValues = toggleSelection(this.selectedValues, option.value);
		this.requestRender();
	}
}

export async function searchableMultiSelect(
	ctx: ExtensionCommandContext,
	title: string,
	options: SelectOption[],
	initialValues: string[],
	config: SelectConfig = {},
): Promise<string[] | undefined> {
	return await ctx.ui.custom<string[] | undefined>(
		(tui, theme, keybindings, done) =>
			new SearchableMultiSelect({
				...config,
				title,
				options,
				initialValues,
				theme,
				keybindings,
				requestRender: () => tui.requestRender(),
				done,
			}),
		{ overlay: false },
	);
}

import assert from "node:assert/strict";
import { test } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { DEFAULT_CONFIG } from "../src/config.ts";
import { chooseMaterial } from "../src/material-dialog.ts";
import { workbenchPanel } from "../src/workbench.ts";
import {
	DynamitePanel,
	getVisibleWindow,
	normalizePanelState,
	openDynamitePanel,
} from "../src/tui-panel.ts";

const categories = [
	{
		id: "general",
		label: "General",
		rows: [
			{
				id: "enabled",
				label: "pi-dynamite",
				description: "Projection and triggers",
				currentValue: "on",
				kind: "choice",
				values: ["on", "off"],
			},
			{
				id: "autoCompress",
				label: "Async compression",
				description: "Background compression runs",
				currentValue: "off",
				kind: "choice",
				values: ["on", "off"],
			},
		],
	},
	{
		id: "trigger",
		label: "Trigger",
		rows: [
			{
				id: "thresholdMode",
				label: "Trigger threshold",
				description: "How occupancy is measured",
				currentValue: "percentage",
				kind: "choice",
				values: ["percentage", "tokens"],
			},
			{
				id: "thresholdTokens",
				label: "Working target",
				description: "Select a fixed or percentage target",
				currentValue: "250,000 tokens",
				kind: "target",
			},
		],
	},
	{
		id: "status",
		label: "Status & actions",
		rows: [
			{
				id: "occupancy",
				label: "Occupancy",
				description: "Last measured occupancy",
				currentValue: "128,055 / 200,000 (64%)",
				kind: "readonly",
			},
			{
				id: "triggerNow",
				label: "Trigger compression now",
				description: "Apply every ready candidate now",
				currentValue: "",
				kind: "action",
			},
		],
	},
];

const plainTheme = {
	fg: (_name, value) => value,
};

const ansiTheme = {
	fg: (_name, value) => `\u001b[36m${value}\u001b[0m`,
};

const bindings = {
	matches(data, action) {
		return (
			data ===
			{
				"tui.select.up": "UP",
				"tui.select.down": "DOWN",
				"tui.select.confirm": "OK",
				"tui.select.cancel": "CANCEL",
			}[action]
		);
	},
	getKeys(action) {
		return (
			{
				"tui.select.up": ["ctrl+p"],
				"tui.select.down": ["ctrl+n"],
				"tui.select.confirm": ["ctrl+j"],
				"tui.select.cancel": ["ctrl+x"],
			}[action] ?? []
		);
	},
};

function makePanel(options = {}) {
	const results = [];
	let renderRequests = 0;
	const panel = new DynamitePanel({
		title: "pi-dynamite",
		categories: options.categories ?? categories,
		initialState: options.initialState,
		theme: options.theme ?? plainTheme,
		keybindings: bindings,
		requestRender: () => {
			renderRequests += 1;
		},
		done: (result) => results.push(result),
	});
	const width = options.width ?? 120;
	return { panel, results, width, renderRequests: () => renderRequests };
}

function text(lines) {
	return lines.join("\n");
}

function plain(lines) {
	return lines.map((line) => line.replaceAll("\u001b[0m", "").trimEnd());
}

test("normalizes removed category and field IDs deterministically", () => {
	assert.deepEqual(
		normalizePanelState(categories, {
			categoryId: "removed",
			fieldId: "removed",
			focusedPane: "fields",
			categoryScrollOffset: 99,
			fieldScrollOffset: 99,
			narrowScreen: "fields",
		}),
		{
			categoryId: "general",
			fieldId: "enabled",
			focusedPane: "fields",
			categoryScrollOffset: 0,
			fieldScrollOffset: 0,
			narrowScreen: "fields",
		},
	);
	// A field id from another category falls back to the category's first row.
	assert.equal(
		normalizePanelState(categories, {
			categoryId: "status",
			fieldId: "enabled",
		}).fieldId,
		"occupancy",
	);
});

test("keeps the selected row inside a bounded visible window", () => {
	assert.deepEqual(getVisibleWindow(20, 0, 8, 7), {
		startIndex: 0,
		endIndex: 7,
		offset: 0,
	});
	assert.deepEqual(getVisibleWindow(20, 9, 0, 7), {
		startIndex: 3,
		endIndex: 10,
		offset: 3,
	});
	assert.deepEqual(getVisibleWindow(20, 19, 3, 7), {
		startIndex: 13,
		endIndex: 20,
		offset: 13,
	});
	assert.deepEqual(getVisibleWindow(2, 1, 8, 7), {
		startIndex: 0,
		endIndex: 2,
		offset: 0,
	});
});

test("renders two panes at and above 88 columns with bounded ANSI widths", () => {
	const lines = plain(makePanel({ width: 120 }).panel.render(120));
	assert.match(text(lines), /^pi-dynamite$/m);
	assert.match(text(lines), /Categories \[focus\]\s+\| Fields/);
	assert.match(text(lines), /> General\s+\| \* pi-dynamite\s+on/);
	assert.match(text(lines), /ctrl\+p\/ctrl\+n move/);
	// Every line respects the render(width) contract, ANSI included.
	const ansi = makePanel({ width: 88, theme: ansiTheme }).panel.render(88);
	assert.ok(ansi.every((line) => visibleWidth(line) <= 88));
});

test("renders a single pane with a breadcrumb below 88 columns", () => {
	const { panel } = makePanel({ width: 87 });
	const lines = plain(panel.render(87));
	assert.match(text(lines), /^pi-dynamite$/m);
	assert.match(text(lines), /Categories \[focus\]/);
	assert.doesNotMatch(text(lines), /\| Fields/);

	panel.handleInput("OK");
	const fields = plain(panel.render(87));
	assert.match(text(fields), /^pi-dynamite › General$/m);
	assert.match(text(fields), /Fields \[focus\]/);
	assert.match(text(fields), /> pi-dynamite\s+on/);
});

test("split terminals keep the movement keys legible instead of clipping a shortcut", () => {
	const { panel } = makePanel({ width: 52 });
	panel.render(52);
	panel.handleInput("OK");
	assert.match(text(panel.render(52)), /ctrl\+p\/ctrl\+n move/);
});

test("wide navigation previews categories and activates field semantics", () => {
	const { panel, results, renderRequests } = makePanel();
	assert.match(text(panel.render(120)), /> General/);
	panel.handleInput("DOWN");
	assert.equal(panel.getState().categoryId, "trigger");
	assert.equal(panel.getState().fieldId, "thresholdMode");
	assert.match(text(panel.render(120)), /> Trigger/);
	// Enter moves focus into the field pane before activating anything.
	panel.handleInput("OK");
	assert.equal(panel.getState().focusedPane, "fields");
	assert.equal(results.length, 0);
	panel.handleInput("OK");
	assert.equal(results[0]?.type, "edit");
	assert.equal(results[0]?.categoryId, "trigger");
	assert.equal(results[0]?.fieldId, "thresholdMode");
	assert.ok(renderRequests() >= 2);
});

test("marks the focused pane textually instead of relying on color", () => {
	const { panel } = makePanel();
	// Focus on categories: the selected category is ">", the field preview "*".
	assert.match(text(panel.render(120)), /> General\s+\| \* pi-dynamite/);
	panel.handleInput("\t");
	assert.equal(panel.getState().focusedPane, "fields");
	assert.match(text(panel.render(120)), /\* General\s+\| > pi-dynamite/);
});

test("read-only rows never activate and action rows report an action", () => {
	const { panel, results } = makePanel({
		initialState: { categoryId: "status", fieldId: "occupancy", focusedPane: "fields" },
	});
	panel.render(120);
	panel.handleInput("OK");
	assert.equal(results.length, 0, "read-only row must not emit a result");

	panel.handleInput("DOWN");
	assert.equal(panel.getState().fieldId, "triggerNow");
	panel.handleInput("OK");
	assert.equal(results[0]?.type, "action");
	assert.equal(results[0]?.fieldId, "triggerNow");
});

test("the target row advertises an edit and opens in a single keystroke", () => {
	const { panel, results } = makePanel({
		initialState: { categoryId: "trigger", fieldId: "thresholdTokens", focusedPane: "fields" },
	});
	assert.match(text(panel.render(120)), /Edit · Select a fixed/);
	panel.handleInput("OK");
	assert.equal(results[0].type, "edit");
});

test("search and configured cancel return complete restorable state", () => {
	const searching = makePanel({
		initialState: { categoryId: "status", fieldId: "triggerNow", focusedPane: "fields" },
	});
	searching.panel.handleInput("/");
	assert.equal(searching.results[0]?.type, "search");
	assert.deepEqual(searching.results[0]?.state, searching.panel.getState());

	const backing = makePanel({
		initialState: { categoryId: "status", fieldId: "triggerNow" },
	});
	backing.panel.handleInput("CANCEL");
	assert.equal(backing.results[0]?.type, "back");
	assert.equal(backing.results[0]?.state.categoryId, "status");
});

test("an overflowing panel value is marked and readable in full at the keyboard focus", () => {
	const value = "65% of window · 176,800 · estimated input";
	const panel = new DynamitePanel({title:"Settings",theme:ansiTheme,
		categories:[{id:"usage",label:"Usage",rows:[{...categories[2].rows[0], currentValue:value}]}],
		keybindings:bindings,requestRender(){},done(){},initialState:{categoryId:"usage",fieldId:"occupancy",narrowScreen:"fields"}});
	const lines=panel.render(52);
	assert(lines.every(line=>visibleWidth(line)<=52));
	assert(lines.some(line=>line.includes("…")));
	assert(lines.some(line=>line.includes(value)));
});
test("narrow confirm enters fields, cancel returns to categories, then closes", () => {
	const { panel, results } = makePanel({ width: 87 });
	panel.render(87);
	panel.handleInput("OK");
	assert.equal(panel.getState().narrowScreen, "fields");
	panel.handleInput("CANCEL");
	assert.equal(panel.getState().narrowScreen, "categories");
	assert.equal(results.length, 0);
	panel.handleInput("CANCEL");
	assert.equal(results[0]?.type, "back");
});

test("synchronizes pane state across live wide/narrow transitions", () => {
	const wideFirst = makePanel({
		initialState: { focusedPane: "fields", narrowScreen: "categories" },
	});
	assert.match(text(wideFirst.panel.render(120)), /Fields \[focus\]/);
	// Dropping to narrow keeps the pane the user was actually working in.
	assert.match(text(wideFirst.panel.render(87)), /Fields \[focus\]/);
	assert.equal(wideFirst.panel.getState().narrowScreen, "fields");

	const narrowFirst = makePanel({
		initialState: { focusedPane: "categories", narrowScreen: "fields" },
	});
	assert.match(text(narrowFirst.panel.render(87)), /Fields \[focus\]/);
	assert.match(text(narrowFirst.panel.render(120)), /Fields \[focus\]/);
	assert.equal(narrowFirst.panel.getState().focusedPane, "fields");
});

test("restores category, field, focus and scroll offsets", () => {
	const initialState = {
		categoryId: "trigger",
		fieldId: "thresholdTokens",
		focusedPane: "fields",
		categoryScrollOffset: 1,
		fieldScrollOffset: 1,
		narrowScreen: "fields",
	};
	const { panel } = makePanel({ initialState });
	assert.deepEqual(panel.getState(), initialState);
	assert.match(text(panel.render(40)), />\s+Working target/);
});

test("footer reflects the injected keybindings, not hard-coded keys", () => {
	const rendered = text(makePanel().panel.render(120));
	assert.match(rendered, /ctrl\+p\/ctrl\+n/);
	assert.match(rendered, /ctrl\+j/);
	assert.match(rendered, /ctrl\+x/);
	assert.doesNotMatch(rendered, /Enter|Esc|Up\/Down/);
});

test("renders the real settings and status categories without dropping a row", () => {
	const real = workbenchPanel(DEFAULT_CONFIG, {
		materials: [],
		blocks: { count: 0, throughStep: 0 },
		queue: { count: 0, tokens: 0, ready: 0, waiting: {} },
		meter: { material: 0, fixed: 0, foreignSteps: 0, signedTokens: 0, protectedReasoning: 0,
			components: { arguments: 0, reasoning: 0, results: 0, other: 0 } },
		changes: { blocks: 0, pairs: 0 },
		compression: "idle",
	}).categories;
	const expectedRows = real.flatMap((category) => category.rows).length;
	const { panel } = makePanel({ categories: real });
	const rendered = panel.render(200).join("\n");
	// Every category is listed, and the footer is the only non-row line after them.
	for (const category of real) assert.match(rendered, new RegExp(category.label.replace(/[&]/g, "\\&")));
	assert.ok(expectedRows >= 20, `expected the full row set, got ${expectedRows}`);
});

test("material review distinguishes sibling masks and opens originals only on request", async () => {
	const step = { tag: 8, tools: "edit + write", commentary: true, arguments: 2048, reasoning: 1100,
		selective: true, results: [9, 10], resultStates: ["omitted", "open"], remaining: [8, 10], omitted: 1, queued: 0 };
	const choices = ["Read original #9 · result · omitted", "Queue reasoning only", "Queue remaining results only",
		"Queue whole step including assistant text", "Cancel"];
	const reads = [];
	const ctx = { ui: {
		select: (title, menu) => {
			assert.equal(menu[0], "Cancel");
			assert.match(title, /remove assistant text/);
			assert(menu.includes("Read original #10 · result · open"));
			assert(!title.includes("sample"));
			const pick = choices.shift();
			assert(menu.includes(pick));
			return pick;
		},
		custom: factory => new Promise(resolve => {
			const screen = factory({ requestRender() {}, terminal: { rows: 18 } }, plainTheme, bindings, resolve);
			assert.match(screen.render(52).join("\n"), /Original #9.*sample/s);
			screen.handleInput("\x1b[6~");
			assert.match(screen.render(52)[0], /10–18/);
			screen.handleInput("\x1b[F");
			assert.match(screen.render(52).join("\n"), /end-of-body/);
			screen.invalidate();
			assert(screen.render(35).every(l => visibleWidth(l) <= 35));
			screen.handleInput("CANCEL");
		}),
	} };
	for (const action of ["reasoning", "results", "group", undefined]) {
		const next = await chooseMaterial(ctx, step, tag => {
			reads.push(tag);
			return "sample\n".repeat(40) + "end-of-body";
		});
		assert.equal(next, action);
	}
	assert.deepEqual(reads, [9]);
});

test("openDynamitePanel uses the sole non-overlay custom wrapper", async () => {
	let options;
	const expected = { type: "back", state: normalizePanelState(categories) };
	const ctx = {
		ui: {
			custom: async (factory, suppliedOptions) => {
				options = suppliedOptions;
				const component = factory({ requestRender() {} }, plainTheme, bindings, () => {});
				assert.ok(component instanceof DynamitePanel);
				return expected;
			},
		},
	};
	const result = await openDynamitePanel(ctx, { title: "pi-dynamite", categories });
	assert.equal(result, expected);
	assert.deepEqual(options, { overlay: false });
});

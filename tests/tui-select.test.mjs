import assert from "node:assert/strict";
import { test } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import {
	filterOptions,
	getVisibleRange,
	SearchableMultiSelect,
	SearchableSelect,
	searchableMultiSelect,
	searchableSelect,
	selectAllValues,
	toggleSelection,
} from "../src/tui-select.ts";

const options = [
	{ value: "a/alpha", label: "a/alpha", description: "first" },
	{ value: "b/beta", label: "b/beta", description: "second" },
	{ value: "b/bravo", label: "b/bravo", description: "third" },
];

const plainTheme = { fg: (_name, value) => value };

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

function makeSelect(config = {}) {
	const results = [];
	const select = new SearchableSelect({
		title: "Compression model",
		options,
		theme: plainTheme,
		keybindings: bindings,
		requestRender: () => {},
		done: (result) => results.push(result),
		...config,
	});
	return { select, results };
}

test("recovery search ranks exact field labels ahead of fuzzy internal identifiers", () => {
	const fields = [
		{ value: "context\0signed", label: "View Context › Reasoning in use", description: "~0" },
		{ value: "route\0trustReasoningOutput", label: "Edit Model & Route › Signed reasoning", description: "Pause" },
	];
	assert.equal(filterOptions(fields, "signed reasoning")[0], fields[1]);
	const drafts = [
		{value:"session\0pendingWrites",label:"View Session › Pending Writes",description:"1"},
		{value:"changes\0Write:893612eb-03b2-4607-95aa-db1583c17910",label:"Changes › Pending Write 1…",description:"v2 · ~68 waiting"},
	];
	assert.equal(filterOptions(drafts, "pending write 1")[0], drafts[1]);
});

test("narrow search shows the complete selected value and cancel hint", () => {
 const {select}=makeSelect({options:['Session','Settings'].map(value=>({value,label:value+' › Cleanup trigger',description:'65% of window · 176,800'}))});
 const lines=select.render(52);
 assert.match(lines.join(' '),/176,800/);
 assert.match(lines.join(' '),/Esc cancel/);
 assert.ok(lines.every(line=>visibleWidth(line)<=52));
});

test("filters options by a case-insensitive subsequence of any field", () => {
	assert.equal(filterOptions(options, "").length, 3);
	assert.deepEqual(
		filterOptions(options, "beta").map((option) => option.value),
		["b/beta"],
	);
	// Matches across label and description, not just the value.
	assert.deepEqual(
		filterOptions(options, "second").map((option) => option.value),
		["b/beta"],
	);
	assert.deepEqual(filterOptions(options, "zzz"), []);
});

test("keeps the selected option inside a centred visible range", () => {
	assert.deepEqual(getVisibleRange(20, 0, 5), { startIndex: 0, endIndex: 5 });
	assert.deepEqual(getVisibleRange(20, 10, 5), { startIndex: 8, endIndex: 13 });
	assert.deepEqual(getVisibleRange(20, 19, 5), { startIndex: 15, endIndex: 20 });
	assert.deepEqual(getVisibleRange(2, 1, 5), { startIndex: 0, endIndex: 2 });
});

test("renders the title, hint, query line and a selected marker within width", () => {
	const { select } = makeSelect();
	const lines = select.render(60);
	const text = lines.join("\n");
	assert.match(text, /Compression model/);
	assert.match(text, /a\/alpha/);
	assert.match(text, /→ a\/alpha/);
	assert.ok(lines.every((line) => visibleWidth(line) <= 60));
});

test("typing filters the list and resets the selection to a valid row", () => {
	const { select } = makeSelect();
	select.handleInput("DOWN");
	assert.match(select.render(60).join("\n"), /→ b\/beta/);
	select.handleInput("b");
	select.handleInput("r");
	select.handleInput("a");
	assert.match(select.render(60).join("\n"), /b\/bravo/);
	assert.doesNotMatch(select.render(60).join("\n"), /a\/alpha/);
});

test("up and down wrap around the filtered list", () => {
	const { select } = makeSelect();
	select.handleInput("UP");
	assert.match(select.render(60).join("\n"), /→ b\/bravo/);
	select.handleInput("DOWN");
	assert.match(select.render(60).join("\n"), /→ a\/alpha/);
});

test("confirm returns the selected value and cancel returns undefined", () => {
	const confirming = makeSelect();
	confirming.select.handleInput("DOWN");
	confirming.select.handleInput("OK");
	assert.deepEqual(confirming.results, ["b/beta"]);

	const cancelling = makeSelect();
	cancelling.select.handleInput("CANCEL");
	assert.deepEqual(cancelling.results, [undefined]);
});

test("confirm on an empty filter result selects nothing", () => {
	const { select, results } = makeSelect();
	select.handleInput("z");
	select.handleInput("z");
	select.handleInput("z");
	select.handleInput("OK");
	assert.deepEqual(results, []);
});

test("an initial value preselects its option", () => {
	const { select } = makeSelect({ initialValue: "b/bravo" });
	assert.match(select.render(60).join("\n"), /→ b\/bravo/);
});

test("searchableSelect returns undefined without opening a dialog for no options", async () => {
	let opened = 0;
	const ctx = {
		ui: {
			custom: async () => {
				opened += 1;
				return undefined;
			},
		},
	};
	assert.equal(await searchableSelect(ctx, "empty", []), undefined);
	assert.equal(opened, 0);
});

test("searchableSelect opens a non-overlay custom component", async () => {
	let supplied;
	const ctx = {
		ui: {
			custom: async (factory, customOptions) => {
				supplied = customOptions;
				const component = factory({ requestRender() {} }, plainTheme, bindings, () => {});
				assert.ok(component instanceof SearchableSelect);
				return "picked";
			},
		},
	};
	assert.equal(await searchableSelect(ctx, "title", options), "picked");
	assert.deepEqual(supplied, { overlay: false });
});

// ------------------------------------------------------------------ multi

function makeMulti(config = {}) {
	const results = [];
	const select = new SearchableMultiSelect({
		title: "Fallback models",
		options,
		initialValues: ["b/beta"],
		theme: plainTheme,
		keybindings: bindings,
		requestRender: () => {},
		done: (result) => results.push(result),
		...config,
	});
	return { select, results };
}

test("toggles selection in order and selects all values once", () => {
	assert.deepEqual(toggleSelection(["a"], "b"), ["a", "b"]);
	assert.deepEqual(toggleSelection(["a", "b"], "a"), ["b"]);
	assert.deepEqual(
		selectAllValues([...options, options[0]]),
		["a/alpha", "b/beta", "b/bravo"],
	);
});

test("renders checkboxes, the cursor and the selected count within width", () => {
	const { select } = makeMulti();
	const lines = select.render(60);
	const text = lines.join("\n");
	assert.match(text, /Fallback models/);
	assert.match(text, /> \[ \] a\/alpha/);
	assert.match(text, /  \[x\] b\/beta/);
	assert.match(text, /selected=1/);
	assert.ok(lines.every((line) => visibleWidth(line) <= 60));
});

test("space toggles the cursor row and ctrl+a/ctrl+n select all or none", () => {
	const { select } = makeMulti({ initialValues: [] });
	select.handleInput(" ");
	assert.deepEqual(select.getSelectedValues(), ["a/alpha"]);
	select.handleInput("\x01");
	assert.deepEqual(select.getSelectedValues(), ["a/alpha", "b/beta", "b/bravo"]);
	select.handleInput("\x0e");
	assert.deepEqual(select.getSelectedValues(), []);
});

test("a bare letter filters instead of acting as a shortcut", () => {
	// The reference implementation consumed "a"/"n" as select-all/clear before
	// reaching the filter, so those letters could never be typed into the search
	// box. Any letter must reach the filter instead.
	const { select } = makeMulti({ initialValues: [] });
	select.handleInput("a");
	select.handleInput("l");
	select.handleInput("p");
	assert.match(select.render(60).join("\n"), /a\/alpha/);
	assert.deepEqual(select.getSelectedValues(), [], "typing must not select");
});

test("confirm saves the selection and cancel returns undefined", () => {
	const saving = makeMulti();
	saving.select.handleInput(" ");
	saving.select.handleInput("OK");
	assert.deepEqual(saving.results, [["b/beta", "a/alpha"]]);

	const cancelling = makeMulti();
	cancelling.select.handleInput("CANCEL");
	assert.deepEqual(cancelling.results, [undefined]);
});

test("typing filters the multi-select list without losing the selection", () => {
	const { select } = makeMulti();
	select.handleInput("b");
	select.handleInput("r");
	select.handleInput("a");
	const text = select.render(60).join("\n");
	assert.match(text, /b\/bravo/);
	assert.doesNotMatch(text, /a\/alpha/);
	// The earlier selection survives filtering.
	assert.deepEqual(select.getSelectedValues(), ["b/beta"]);
});

test("searchableMultiSelect passes initial values and a non-overlay wrapper", async () => {
	let supplied;
	let initial;
	const ctx = {
		ui: {
			custom: async (factory, customOptions) => {
				supplied = customOptions;
				const component = factory({ requestRender() {} }, plainTheme, bindings, () => {});
				assert.ok(component instanceof SearchableMultiSelect);
				initial = component.getSelectedValues();
				return ["x"];
			},
		},
	};
	assert.deepEqual(
		await searchableMultiSelect(ctx, "title", options, ["a/alpha"]),
		["x"],
	);
	assert.deepEqual(initial, ["a/alpha"]);
	assert.deepEqual(supplied, { overlay: false });
});

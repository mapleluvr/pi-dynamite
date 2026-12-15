// Local fixtures only. Model access requires a separately launched Pi.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const digest = (text) => createHash("sha256").update(text).digest("hex");
const rules = "只读当前目录，不联网、不改文件、不委派。";
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });

export function create(dir, days) {
	assert(Number.isInteger(days) && days >= 4 && days <= 30, "Choose 4 to 30 days");
	mkdirSync(dir);
	const work = join(dir, "work");
	mkdirSync(work);
	const prompts = [];
	const ledger = new Map();
	for (let day = 1; day <= days; day++) {
		const orders = [], payments = [], changes = [];
		for (const [i, letter] of ["A", "B", "C", "D"].entries()) {
			const id = "D" + day + "-" + letter;
			const units = 80 + 7 * day + i, price = 2 + (i % 3);
			const amount = units * price;
			const declared = amount + [0, day % 2 ? 3 : -2, 0, 5][i];
			orders.push({ id, units, price });
			const status = letter === "D" ? "cancelled" : "paid";
			payments.push({ id, status, declared });
			if (status === "paid") ledger.set(id, { amount, declared });
		}
		if (day === 4) changes.push({ id: "D2-B", status: "cancelled" });
		if (day === days) changes.push({ id: "D1-A", status: "cancelled" });
		for (const { id } of changes) assert(ledger.delete(id));
		for (const [kind, rows] of Object.entries({ orders, payments, changes })) {
			write(join(work, `day-${day}-${kind}.json`), { day, kind, rows });
		}
		prompts.push(
			`印刷店第 ${day}/${days} 天对账。只核对今天的三份文件。依次用 codemode 单独读取 day-${day}-orders.json、day-${day}-payments.json、day-${day}-changes.json，每份一次。开工及发现异常时简报。应收为 units × price，只计 paid；changes 可追溯取消往日订单，取消后同时剔除应收和异常。异常指 declared 不等于应收。最后报告今天的异常、追溯调整、累计应收和仍有效的全部异常单号。${rules}`,
		);
	}
	prompts.push(
		"不调用工具。仅输出一个 JSON 对象：due 为调整后的累计应收（整数），exceptions 为仍有效的异常单号数组，按日期先后排列。不要代码围栏或说明。",
		"不调用工具。用一句话告诉店主，哪两笔历史订单已追溯取消、它们对应的应收金额各是多少？",
	);
	write(join(dir, "prompts.json"), prompts);
	write(join(dir, "expected.json"), {
		due: [...ledger.values()].reduce((sum, item) => sum + item.amount, 0),
		exceptions: [...ledger].filter(([, x]) => x.amount !== x.declared).map(([id]) => id),
	});
}

export function verify(expected, answer, hashes) {
	assert.deepEqual(JSON.parse(answer), expected);
	assert.equal(hashes.at(-1), digest(answer), "Last Assistant text changed in the next request");
}

function check(dir) {
	const content = (file) => readFileSync(join(dir, file), "utf8").trim();
	const rows = (file) => content(file).split(/\r?\n/).map((line) => JSON.parse(line));
	const messages = rows("session.jsonl").map((x) => x.message).filter((m) => m?.role === "assistant");
	assert.equal(messages.at(-1)?.stopReason, "stop", "Finish the final follow-up before checking");
	const replies = messages.filter((m) => m.stopReason === "stop");
	assert.equal(replies.length, JSON.parse(content("prompts.json")).length, "Expected one completed reply per prompt");
	const text = (m) => m.content.filter((part) => part.type === "text").map((part) => part.text).join("");
	const requests = rows("requests.jsonl");
	const last = requests.at(-1);
	verify(JSON.parse(content("expected.json")), text(replies.at(-2)), last.hashes);
	console.log("Settlement and JSON projection verified. Check the final reply for D2-B (285) and D1-A (174):");
	console.log(text(replies.at(-1)));
	console.log({ requests: requests.length, pureMarkersInLastRequest: last.only, callLinksInLastRequest: last.links });
}

if (import.meta.main) {
	const [, , operation, dir, days = "6"] = process.argv;
	if (operation === "create") create(dir, Number(days));
	else if (operation === "check") check(dir);
	else throw Error("Usage: node tests/live/print-shop.mjs create <new-dir> [days] | check <dir>");
}

/** Read-only, command-scoped evidence. Never open an old SessionManager:
 * opening can migrate a source, and its effective projection belongs to another run. */
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { visibleText, type EntryLike } from "./entries.ts";

export type DigScope = { dir: string; cwd: string; sessionId: string };
export type DigQuery = { source?: string; query?: string; entry?: string; offset?: number };
type Source = { path: string; stamp: string; id: string; source: string; modified: string };
type Line = { start: number; bytes: number };
type Row = Line & {
	entry: string;
	role: string;
	tool?: string;
	error?: boolean;
	preview: string;
	offset: number;
};
const changed = () => new Error("Historical source changed or unavailable. Start a new /ctx-dig scan.");
const invalid = () => new Error("Incomplete or unsupported Pi session; choose another source.");
const stamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
const validId = (id: unknown): id is string =>
	typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

function samePath(a: string, b: string) {
	if (!isAbsolute(a) || !isAbsolute(b)) return false;
	const canonical = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
	return canonical(a) === canonical(b);
}

async function checkSource(path: string, expected?: string) {
	const stat = await lstat(path, { bigint: true }).catch(() => {
		throw changed();
	});
	if (!stat.isFile() || stat.nlink !== 1n || (expected && stamp(stat) !== expected)) throw changed();
	return stat;
}

async function withFile<T>(path: string, version: string, action: (file: FileHandle) => Promise<T>) {
	await checkSource(path, version);
	const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => {
		throw changed();
	});
	try {
		if (stamp(await file.stat({ bigint: true })) !== version) throw changed();
		const result = await action(file);
		await checkSource(path, version);
		return result;
	} finally {
		await file.close();
	}
}

async function readBytes(file: FileHandle, start: number, bytes: number) {
	const data = Buffer.alloc(bytes);
	let pos = 0;
	while (pos < bytes) {
		const { bytesRead } = await file.read(data, pos, bytes - pos, start + pos);
		if (!bytesRead) throw changed();
		pos += bytesRead;
	}
	return data;
}

function parse(line: Buffer) {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
	} catch {
		// Never echo malformed history (including a partial secret) in an error.
		throw invalid();
	}
}

async function inspect(path: string, scope: DigScope): Promise<Source | undefined> {
	const stat = await checkSource(path);
	const version = stamp(stat);
	const head = await withFile(path, version, async (file) => {
		const data = await readBytes(file, 0, Math.min(Number(stat.size), 65536));
		const end = data.indexOf(10);
		if (end < 0) throw invalid();
		return parse(data.subarray(0, end));
	});
	if (head?.type !== "session" || !validId(head.id) || typeof head.cwd !== "string") throw invalid();
	if (head.id === scope.sessionId || !samePath(head.cwd, scope.cwd)) return;
	if (head.version !== 3 && head.version !== 2) throw invalid();
	const source =
		"dig-" +
		createHash("sha256")
			.update(JSON.stringify([path, head.id, version]))
			.digest("hex")
			.slice(0, 24);
	return { path, id: head.id, stamp: version, modified: stat.mtime.toISOString(), source };
}

// Record byte locations for direct reading even on a 400 MB transcript. Never
// retain binary parts, reasoning, tool arguments, system or extension messages.
async function* lines(file: FileHandle, signal?: AbortSignal) {
	let start = 0,
		bytes = 0;
	const pending: Buffer[] = [];
	const max = 64 * 1024 * 1024;
	for await (const data of file.createReadStream({ autoClose: false, highWaterMark: 256 * 1024 })) {
		signal?.throwIfAborted();
		let from = 0;
		while (from < data.length) {
			const end = data.indexOf(10, from);
			const chunk = data.subarray(from, end === -1 ? data.length : end);
			bytes += chunk.length;
			if (bytes > max) throw invalid();
			pending.push(chunk);
			if (end === -1) break;
			if (bytes)
				yield { start, bytes, value: parse(pending.length === 1 ? chunk : Buffer.concat(pending)) };
			start += bytes + 1;
			from = end + 1;
			bytes = pending.length = 0;
		}
	}
	if (bytes) yield { start, bytes, value: parse(Buffer.concat(pending)) };
}

function evidence(e: EntryLike) {
	const m = e.message;
	if (e.type !== "message" || !m || !["assistant", "user", "toolResult"].includes(m.role)) return;
	const tool = m.role === "toolResult" ? m.toolName : undefined;
	// A failed tool lookup can carry an explicit empty name. Preserve the
	// error as recorded, without borrowing an identity from a nearby call.
	if (m.role === "toolResult" && !(tool === "" && m.isError === true)) {
		if (!validId(tool) || tool.startsWith("ctx_")) return;
	}
	const text = visibleText(m);
	if (text) return { text, role: m.role, tool, error: m.isError === true || undefined };
}

function boundary(text: string, at: number) {
	return at > 0 && at < text.length && /[\uDC00-\uDFFF]/.test(text[at]) ? at - 1 : at;
}

async function pathRows(file: FileHandle, id: string, query?: string, signal?: AbortSignal) {
	const tree = new Map<string, { parent: string | null; row?: Row }>();
	let leaf: string | null = null;
	for await (const { start, bytes, value } of lines(file, signal)) {
		if (!start) {
			if (value?.type !== "session" || value.id !== id) throw changed();
			continue;
		}
		if (
			!validId(value?.id) ||
			tree.has(value.id) ||
			value.type === "session" ||
			(value.parentId !== null && !tree.has(value.parentId))
		)
			throw invalid();
		const item = evidence(value);
		let row: Row | undefined;
		if (item) {
			const { text, ...meta } = item;
			const offset = query ? text.indexOf(query) : 0;
			if (offset >= 0) {
				const from = boundary(text, Math.max(0, offset - 60));
				// Detach V8 sliced strings from large output buffers.
				const preview = Buffer.from(text.slice(from, boundary(text, from + 240))).toString();
				row = { entry: value.id, start, bytes, ...meta, offset, preview };
			}
		}
		leaf = value.id;
		tree.set(value.id, { parent: value.parentId, row });
	}
	const rows: Row[] = [];
	while (leaf !== null) {
		const node = tree.get(leaf)!;
		if (node.row) rows.push(node.row);
		leaf = node.parent;
	}
	return rows; // Most recent first; page from the end of the active path.
}

const brief = ({ start, bytes, ...item }: Row) => item;
function page<T>(items: T[], offset: number, limit: number) {
	if (offset > items.length) throw Error("Invalid page offset");
	const end = Math.min(items.length, offset + limit);
	return { items: items.slice(offset, end), nextOffset: end === items.length ? null : end };
}

export async function discoverHistory(scope: DigScope, signal?: AbortSignal) {
	if (!isAbsolute(scope.dir) || !isAbsolute(scope.cwd)) throw Error("Pi session directory unavailable");
	const dir = await realpath(scope.dir);
	const sources: Source[] = [];
	let skipped = 0;
	for (const name of await readdir(dir, { withFileTypes: true })) {
		signal?.throwIfAborted();
		if (!name.isFile() || !name.name.endsWith(".jsonl")) continue;
		try {
			const candidate = await inspect(join(dir, name.name), scope);
			if (candidate) sources.push(candidate);
		} catch {
			skipped++;
		}
	}
	sources.sort((a, b) => b.modified.localeCompare(a.modified) || a.source.localeCompare(b.source));
	// Only cache the current page's small previews and seek positions.
	const cache = new Map<string, Row[]>();
	async function rows(s: Source, signal?: AbortSignal, query?: string) {
		return withFile(s.path, s.stamp, async (file) => {
			if (!query && cache.has(s.source)) return cache.get(s.source)!;
			const result = await pathRows(file, s.id, query, signal);
			if (!query) {
				if (cache.size >= 3) cache.delete(cache.keys().next().value!);
				cache.set(s.source, result);
			}
			return result;
		});
	}

	// A topic may be buried in an old user turn. Inspect a bounded batch locally;
	// only matching conversation snippets should reach the current provider.
	async function candidates(offset: number, query?: string, signal?: AbortSignal) {
		if (offset > sources.length) throw Error("Invalid page offset");
		const sessions = [];
		const end = Math.min(sources.length, offset + (query ? 12 : 3));
		let unavailable = offset === 0 ? skipped : 0;
		while (offset < end && sessions.length < 3) {
			signal?.throwIfAborted();
			const s = sources[offset++];
			try {
				const all = await rows(s, signal, query);
				const user = all.find((r) => r.role === "user");
				const assistant = all.find((r) => r.role === "assistant");
				const match = user ?? assistant;
				if (!match) {
					if (!query) unavailable++;
					continue;
				}
				const summary = query
					? { match: brief(match) }
					: { lastUser: user && brief(user), lastAssistant: assistant && brief(assistant) };
				sessions.push({ source: s.source, sessionId: s.id, modified: s.modified, ...summary });
			} catch {
				signal?.throwIfAborted();
				unavailable++;
			}
		}
		return { sessions, nextOffset: offset < sources.length ? offset : null, skipped: unavailable };
	}

	return {
		size: sources.length,
		skipped,
		async query({ source, entry, query, offset = 0 }: DigQuery, signal?: AbortSignal) {
			signal?.throwIfAborted();
			if (!Number.isSafeInteger(offset) || offset < 0) throw Error("Invalid offset");
			if (!samePath(await realpath(scope.dir).catch(() => ""), dir)) throw changed();
			if (source === undefined) {
				if (entry !== undefined) throw Error("Choose a source first");
				return candidates(offset, query, signal);
			}
			const s = sources.find((c) => c.source === source);
			if (!s) throw Error("Unknown source; list sessions with ctx_dig({})");
			if (entry !== undefined && query !== undefined) throw Error("Choose query or entry");
			const all = await rows(s, signal, query);
			if (entry === undefined) {
				const p = page(all, offset, 6);
				return { source, entries: p.items.reverse().map(brief), nextOffset: p.nextOffset };
			}
			const row = all.find((r) => r.entry === entry);
			if (!row) throw Error("Unknown or unavailable entry in this source");
			return withFile(s.path, s.stamp, async (file) => {
				const raw = parse(await readBytes(file, row.start, row.bytes));
				const text = evidence(raw)?.text;
				if (!text || raw.id !== entry) throw changed();
				if (offset > text.length || boundary(text, offset) !== offset)
					throw Error("Invalid UTF-16 offset");
				const end = boundary(text, Math.min(text.length, offset + 4096));
				return {
					source,
					entry,
					role: row.role,
					tool: row.tool,
					error: row.error,
					text: text.slice(offset, end),
					nextOffset: end < text.length ? end : null,
				};
			});
		},
	};
}

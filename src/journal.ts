import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
	asRecord,
	dynamiteRoot,
	foldRecords,
	makeHeader,
	storePathFor,
	type SessionIdentity,
	type StoreRecord,
} from "./store.ts";

// Acquire the driver's native lock in a different database: transaction commits
// on the business connection must never open a gap in the Session lease.
const sqlite = () =>
	(createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export const digest = (value: unknown) => sha(JSON.stringify(value));
export const journalPath = (dir: string, id: string) =>
	join(dynamiteRoot(dir), "v2", "sessions", sha(id) + ".sqlite");

function importLegacy(bytes: Buffer, identity: SessionIdentity): StoreRecord[] {
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	if (!text.endsWith("\n")) throw Error("Legacy sidecar truncated; preserve and inspect the original");
	const rows = text
		.slice(0, -1)
		.split("\n")
		.map((line) => {
			const raw = JSON.parse(line);
			const row = asRecord(raw);
			if (!row || !isDeepStrictEqual(row, raw))
				throw Error("Unsupported legacy record; inspect before import");
			return row;
		});
	const [h] = rows;
	if (
		h.type !== "dynamite-header" ||
		h.id !== identity.sessionId ||
		h.cwd !== identity.cwd ||
		h.sessionFile !== makeHeader(identity, "", "").sessionFile ||
		h.parentSession !== identity.parentSession ||
		h.schemaVersion !== 1 ||
		h.plugin.name !== "pi-dynamite"
	)
		throw Error("Legacy sidecar identity mismatch");
	const blocks = new Set<number>();
	for (const [i, r] of rows.entries()) {
		const next = rows[i + 1];
		if (i > 0 && r.type === "dynamite-header") throw Error("Duplicate legacy header");
		if (
			r.type === "reduce" &&
			r.op === "apply" &&
			(next?.type !== "cursor" || next.atHostEntryId !== r.atHostEntryId)
		)
			throw Error("Legacy apply missing cursor");
		if (
			r.type === "run" &&
			r.outcome === "accepted" &&
			(next?.type !== "block" || next.runId !== r.id || next.blockId !== r.blockId)
		)
			throw Error("Legacy run missing its block");
		if (r.type === "block") {
			const run = rows[i - 1];
			if (blocks.has(r.blockId) || run?.type !== "run" || run.outcome !== "accepted")
				throw Error("Invalid legacy block");
			blocks.add(r.blockId);
		}
		if (r.type === "cursor" && r.lastTrigger?.appliedBlockIds.some((id) => !blocks.has(id)))
			throw Error("Legacy cursor references a missing block");
	}
	return rows;
}

function read(db: DatabaseSync) {
	const rows: StoreRecord[] = [];
	let version = 0;
	for (const { seq, body, hash } of db.prepare("SELECT seq,body,hash FROM batches ORDER BY seq").iterate()) {
		if (seq !== ++version || typeof body !== "string" || digest([seq, body]) !== hash)
			throw Error("Damaged Dynamite transaction; recovery required");
		const batch = JSON.parse(body);
		if (!Array.isArray(batch) || !batch.length) throw Error("Invalid Dynamite transaction");
		rows.push(...batch);
	}
	return { rows, version };
}

export function inspectJournal(path: string): StoreRecord[] {
	const db = new (sqlite())(path, { readOnly: true });
	try {
		return read(db).rows;
	} finally {
		db.close();
	}
}

function sessionScope({ agentDir, sessionId, sessionFile, cwd, parentSession }: SessionIdentity) {
	return digest([resolve(agentDir), sessionId, sessionFile && resolve(sessionFile), cwd, parentSession]);
}

function checkMetadata(db: DatabaseSync, scope: string, source: string) {
	const meta = db.prepare("SELECT * FROM metadata").get();
	if (meta?.scope !== scope || meta.schema !== 2) throw Error("Incompatible Session identity/schema");
	if (meta.legacy !== source)
		throw Error("Legacy sidecar changed after migration; reconcile before continuing");
}

function checkedState(db: DatabaseSync, sessionId: string) {
	const { rows: records, version } = read(db);
	if (records[0]?.type !== "dynamite-header" || records[0].id !== sessionId)
		throw Error("Missing Session header");
	return { records, version };
}

/** Cold inspection never migrates a legacy file, creates an owner or claims
 * its write transaction. Approval is revalidated under the real writer. */
export function previewJournal(identity: SessionIdentity) {
	if (!identity.sessionFile) return { path: ":memory:", records: [], version: 1 };
	const path = journalPath(identity.agentDir, identity.sessionId);
	const legacy = storePathFor(identity);
	const source = existsSync(legacy) ? readFileSync(legacy) : undefined;
	if (!existsSync(path)) {
		if (existsSync(path + ".owner")) throw Error("Missing Session database; inspect original identity");
		return { path: source ? legacy : path, records: source ? importLegacy(source, identity) : [], version: 1 };
	}
	if (!existsSync(path + ".owner")) throw Error("Missing Session owner witness; inspect original identity");
	const scope = sessionScope(identity);
	const DB = sqlite();
	const owner = new DB(path + ".owner", { readOnly: true });
	try {
		if (owner.prepare("SELECT scope FROM identity").get()?.scope !== scope)
			throw Error("Rebound Session database; inspect original identity");
		const db = new DB(path, { readOnly: true });
		try {
			db.exec("BEGIN");
			checkMetadata(db, scope, source ? sha(source) : "");
			return { path, ...checkedState(db, identity.sessionId) };
		} finally {
			db.close();
		}
	} finally {
		owner.close();
	}
}

export class SessionJournal {
	readonly path: string;
	readonly records: StoreRecord[] = [];
	#lease?: DatabaseSync;
	#db?: DatabaseSync;
	#version = 0;
	#closed = false;
	#legacy?: string;
	#baseline?: string;
	get version() {
		return this.#version;
	}

	constructor(identity: SessionIdentity, version: string) {
		const { agentDir, sessionId, sessionFile } = identity;
		this.path = sessionFile ? journalPath(agentDir, sessionId) : ":memory:";
		const scope = sessionScope(identity);
		const DB = sqlite();
		try {
			if (sessionFile) {
				mkdirSync(join(dynamiteRoot(agentDir), "v2", "sessions"), { recursive: true });
				this.#legacy = storePathFor(identity);
				if (existsSync(this.path) && !existsSync(this.path + ".owner"))
					throw Error("Missing Session owner witness; preserve both files and check the original profile");
				const lease = (this.#lease = new DB(this.path + ".owner"));
				lease.exec("CREATE TABLE IF NOT EXISTS identity(scope TEXT PRIMARY KEY); BEGIN IMMEDIATE");
				const owner = lease.prepare("SELECT scope FROM identity").get();
				if (owner && (scope !== owner.scope || !existsSync(this.path)))
					throw Error("Missing or rebound Session database; inspect original identity");
			}
			const legacy = this.#legacy && existsSync(this.#legacy) ? readFileSync(this.#legacy) : undefined;
			this.#baseline = this.#stamp();
			const source = legacy ? sha(legacy) : "";
			const existing = sessionFile && existsSync(this.path);
			const seed = existing
				? []
				: legacy
					? importLegacy(legacy, identity)
					: [makeHeader(identity, version, new Date().toISOString())];
			const db = (this.#db = new DB(this.path));
			if (existing) checkMetadata(db, scope, source);
			db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
			if (sessionFile && db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal")
				throw Error("WAL required");
			if (!existing) {
				db.exec(
					"BEGIN IMMEDIATE; CREATE TABLE metadata(scope TEXT, schema INTEGER, legacy TEXT); " +
						"CREATE TABLE batches(seq INTEGER PRIMARY KEY, op TEXT UNIQUE NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL)",
				);
				db.prepare("INSERT INTO metadata VALUES (?,2,?)").run(scope, source);
				const body = JSON.stringify(seed);
				db.prepare("INSERT INTO batches VALUES (1,'init',?,?)").run(digest([1, body]), body);
				const { rows } = read(db);
				if (
					!isDeepStrictEqual(rows, seed) ||
					!isDeepStrictEqual(foldRecords(rows, null), foldRecords(seed, null))
				)
					throw Error("Migration verification failed");
				db.exec("COMMIT");
			}
			const state = checkedState(db, sessionId);
			this.records = state.records;
			this.#version = state.version;
			// Keep the identity witness outside the business DB. Re-acquire the
			// write lock before exposing the handle, and recheck the sequence.
			const lock = this.#lease;
			if (lock && !lock.prepare("SELECT scope FROM identity").get()) {
				lock.prepare("INSERT INTO identity VALUES (?)").run(scope);
				lock.exec("COMMIT; BEGIN IMMEDIATE");
				if (this.#head() !== this.version) throw Error("Session changed during setup");
			}
		} catch (e) {
			this.close();
			throw e;
		}
	}

	#stamp() {
		if (!this.#legacy || !existsSync(this.#legacy)) return "";
		const s = statSync(this.#legacy, { bigint: true });
		return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
	}
	#head() {
		return this.#db!.prepare("SELECT max(seq) AS head FROM batches").get()!.head;
	}
	check() {
		if (this.#closed) throw Error("Inactive Session writer");
		if (this.#stamp() !== this.#baseline)
			throw Error("Legacy file changed; stop the other writer and reconcile");
	}
	append(batch: StoreRecord[], expected = this.version, beforeCommit?: () => void): number {
		this.check();
		if (!batch.length) throw Error("Empty batch");
		const db = this.#db!,
			seq = expected + 1,
			body = JSON.stringify(batch);
		const op = digest([batch[0].type, batch[0].id]);
		const prior = db.prepare("SELECT seq,body FROM batches WHERE op=?").get(op);
		if (prior) {
			if (prior.body !== body) throw Error("Transaction identity conflict");
			return Number(prior.seq);
		}
		db.exec("BEGIN IMMEDIATE");
		let committing = false;
		try {
			if (expected !== this.version || this.#head() !== expected) throw Error("stale Dynamite transaction");
			db.prepare("INSERT INTO batches VALUES (?,?,?,?)").run(seq, op, digest([seq, body]), body);
			beforeCommit?.();
			committing = true;
			db.exec("COMMIT");
			this.records.push(...JSON.parse(body));
			this.#version = seq;
			return seq;
		} catch (error) {
			if (committing) {
				this.close();
				throw Error("Unknown Dynamite commit; reopen and check receipt", { cause: error });
			}
			db.exec("ROLLBACK");
			throw error;
		}
	}
	close() {
		if (this.#closed) return;
		this.#closed = true;
		try {
			this.#db?.close();
		} finally {
			this.#lease?.close();
		}
	}
}

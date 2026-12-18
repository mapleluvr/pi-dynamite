import { createHash } from "node:crypto";
import { originalField } from "./tool-pairs.js";
const hash = (s) => createHash("sha256").update(s).digest("hex");
const integer = (n, fallback, max) => {
    const v = n ?? fallback;
    if (!Number.isSafeInteger(v) || v < 1 || v > max)
        throw Error("Invalid retrieval budget");
    return v;
};
const STEP = 2048, CHUNK = 4096;
/** Coordinates always address original UTF-16 text, independently of search normalization. */
export function contextTokens(text) {
    const out = [];
    for (const match of text.matchAll(/[A-Za-z0-9_]+|[\u3400-\u9fff]+/gu)) {
        const word = match[0];
        if (/^[\u3400-\u9fff]/u.test(word)) {
            if (word.length === 1)
                out.push(word);
            else
                for (let i = 0; i < word.length - 1; i++)
                    out.push(word.slice(i, i + 2));
        }
        else {
            out.push(word.toLowerCase());
            for (const part of word.match(/[A-Z]+(?=[A-Z][a-z]|$)|[A-Z]?[a-z]+|[0-9]+/g) ?? [])
                if (part.toLowerCase() !== word.toLowerCase())
                    out.push(part.toLowerCase());
        }
    }
    return out;
}
function meter(value, opts) {
    // tokenCount itself is part of the JSON payload. Count until the digits settle.
    const out = { ...value, tokenCount: 0, estimated: !opts.countText };
    for (let attempt = 0; attempt < 8; attempt++) {
        const json = JSON.stringify(out);
        let n;
        if (!out.estimated) {
            try {
                n = opts.countText(json);
            }
            catch {
                /* fall back consistently on this page */
            }
            if (!Number.isSafeInteger(n) || !n || n < 0) {
                out.estimated = true;
                continue;
            }
        }
        else {
            let units = 0;
            for (const c of json)
                units += c.charCodeAt(0) < 128 ? 1 : 4;
            n = Math.ceil(units / 4);
        }
        if (out.tokenCount === n)
            return out;
        out.tokenCount = n;
    }
    throw Error("Unstable token counter; retry with a different reading budget");
}
function tokenBudget(value) {
    return value === undefined ? Infinity : integer(value, 1, 65536);
}
function splits(text, i) {
    return i > 0 && i < text.length && /[\uD800-\uDBFF]/.test(text[i - 1]) && /[\uDC00-\uDFFF]/.test(text[i]);
}
function floorPoint(text, i) {
    return splits(text, i) ? i - 1 : i;
}
const tooSmall = () => new Error("Reading budget too small; raise tokenLimit or the character limit, or narrow the query");
/** Body begins at the requested offset. Its end may be the current index frontier. */
function readPage(input, body, total, opts) {
    const offset = input.offset ?? 0, budget = tokenBudget(input.tokenLimit);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > total)
        throw Error("Invalid expansion offset");
    const limit = integer(input.limit, input.tokenLimit === undefined ? 4000 : 24000, 24000);
    const cap = floorPoint(body, Math.min(limit, body.length));
    if (!cap && body.length)
        throw tooSmall();
    const page = (size) => {
        const end = offset + size;
        return meter({
            id: input.id,
            version: input.version,
            text: body.slice(0, size),
            offset,
            end,
            nextOffset: end < total ? end : null,
            complete: end === total || size < body.length || size === limit,
            coordinateUnit: "utf16",
        }, opts);
    };
    let max = cap;
    // Do not tokenize a full 24k body just to serve a small page.
    let min = 0, best;
    let mid = Math.min(max, budget * 4);
    while (min <= max) {
        const n = floorPoint(body, mid);
        const candidate = page(n);
        if (candidate.tokenCount <= budget) {
            best = candidate;
            min = mid + 1;
        }
        else
            max = mid - 1;
        mid = Math.floor((min + max) / 2);
    }
    if (!best || (!best.text && body.length))
        throw tooSmall();
    return best;
}
/** A derived database only. The caller owns its connection, authorization and source versions. */
export function createContextIndex(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS cw_scopes(scope TEXT PRIMARY KEY,revision TEXT NOT NULL,complete INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS cw_docs(scope TEXT,id TEXT,version TEXT,kind TEXT,sources TEXT,resident INTEGER,role TEXT,length INTEGER,indexed INTEGER,PRIMARY KEY(scope,id));
 CREATE TABLE IF NOT EXISTS cw_chunks(cid INTEGER PRIMARY KEY,scope TEXT,id TEXT,start INTEGER,body TEXT,tri INTEGER DEFAULT 0);
 CREATE INDEX IF NOT EXISTS cw_chunks_doc ON cw_chunks(scope,id,start);
 CREATE VIRTUAL TABLE IF NOT EXISTS cw_words USING fts5(body);
 CREATE VIRTUAL TABLE IF NOT EXISTS cw_tri USING fts5(body,content='',detail=none,tokenize='trigram');`);
    const state = (scope) => {
        const row = db.prepare("SELECT revision,complete FROM cw_scopes WHERE scope=?").get(scope);
        if (!row)
            throw Error("Retrieval scope not indexed");
        return row;
    };
    function erase(scope, id) {
        for (const c of db
            .prepare("SELECT cid,body,tri FROM cw_chunks WHERE scope=? AND id=?")
            .iterate(scope, id)) {
            db.prepare("DELETE FROM cw_words WHERE rowid=?").run(c.cid);
            if (c.tri === 1)
                db.prepare("INSERT INTO cw_tri(cw_tri,rowid,body) VALUES('delete',?,?)").run(c.cid, c.body);
        }
        db.prepare("DELETE FROM cw_chunks WHERE scope=? AND id=?").run(scope, id);
        db.prepare("DELETE FROM cw_docs WHERE scope=? AND id=?").run(scope, id);
    }
    /** One atomic, resumable indexing slice; stale versions are withdrawn before any new hit can be returned. */
    function synchronize(input, options = {}) {
        const budget = integer(options.chunkBudget, 128, 1024);
        if (!input.scope ||
            !input.revision ||
            new Set(input.documents.map((d) => d.id)).size !== input.documents.length)
            throw Error("Invalid index snapshot");
        // A search call and its receipt append entries before the next page. Keep
        // the previous ranking until that scan ends, but only while every source
        // still belongs to the live, authorized view at the same version.
        if (options.continuation) {
            const coverage = state(input.scope);
            const next = new Map(input.documents.map((d) => [d.id, d]));
            for (const row of db.prepare("SELECT * FROM cw_docs WHERE scope=?").iterate(input.scope)) {
                const d = next.get(String(row.id));
                if (!d ||
                    d.version !== row.version ||
                    d.kind !== row.kind ||
                    (d.role ?? null) !== row.role ||
                    JSON.stringify(d.sourceEntryIds) !== row.sources ||
                    (options.filterResident && Number(d.resident) !== row.resident))
                    throw Error("Stale query cursor; repeat the search");
            }
            const remaining = Number(db.prepare("SELECT count(*) n FROM cw_docs WHERE scope=? AND indexed<length").get(input.scope).n);
            return { complete: !!coverage.complete, remainingDocuments: remaining, writtenChunks: 0 };
        }
        db.exec("BEGIN IMMEDIATE");
        let written = 0;
        try {
            const old = db.prepare("SELECT revision FROM cw_scopes WHERE scope=?").get(input.scope);
            if (old?.revision !== input.revision) {
                const existing = new Map(db.prepare("SELECT * FROM cw_docs WHERE scope=?").all(input.scope).map((d) => [
                    d.id,
                    d,
                ]));
                for (const d of input.documents) {
                    if (!d.id || !d.version || typeof d.text !== "string" || !Array.isArray(d.sourceEntryIds))
                        throw Error("Invalid context document");
                    const prior = existing.get(d.id);
                    existing.delete(d.id);
                    if (prior?.version === d.version) {
                        if (prior.length !== d.text.length)
                            throw Error("Immutable source version changed");
                        db.prepare("UPDATE cw_docs SET resident=?,kind=?,sources=?,role=? WHERE scope=? AND id=?").run(Number(d.resident), d.kind, JSON.stringify(d.sourceEntryIds), d.role ?? null, input.scope, d.id);
                    }
                    else {
                        if (prior)
                            erase(input.scope, d.id);
                        db.prepare("INSERT INTO cw_docs VALUES(?,?,?,?,?,?,?,?,?)").run(input.scope, d.id, d.version, d.kind, JSON.stringify(d.sourceEntryIds), Number(d.resident), d.role ?? null, d.text.length, 0);
                    }
                }
                for (const id of existing.keys())
                    erase(input.scope, id);
                db.prepare("INSERT OR REPLACE INTO cw_scopes VALUES(?,?,0)").run(input.scope, input.revision);
            }
            const documents = new Map(input.documents.map((d) => [d.id, d]));
            for (const row of db
                .prepare("SELECT id,indexed,length FROM cw_docs WHERE scope=? AND indexed<length ORDER BY id")
                .iterate(input.scope)) {
                const source = documents.get(String(row.id));
                if (!source)
                    throw Error("Index source snapshot incomplete");
                let offset = Number(row.indexed);
                while (offset < source.text.length && written < budget) {
                    const body = source.text.slice(offset, floorPoint(source.text, Math.min(source.text.length, offset + CHUNK))), c = db
                        .prepare("INSERT INTO cw_chunks(scope,id,start,body) VALUES(?,?,?,?)")
                        .run(input.scope, source.id, offset, body);
                    db.prepare("INSERT INTO cw_words(rowid,body) VALUES(?,?)").run(c.lastInsertRowid, contextTokens(body).join(" "));
                    offset = floorPoint(source.text, Math.min(source.text.length, offset + STEP));
                    written++;
                }
                db.prepare("UPDATE cw_docs SET indexed=? WHERE scope=? AND id=?").run(offset, input.scope, source.id);
                if (written >= budget)
                    break;
            }
            const remaining = Number(db.prepare("SELECT count(*) n FROM cw_docs WHERE scope=? AND indexed<length").get(input.scope).n);
            db.prepare("UPDATE cw_scopes SET complete=? WHERE scope=?").run(Number(input.complete && remaining === 0), input.scope);
            db.exec("COMMIT");
            return {
                complete: input.complete && remaining === 0,
                remainingDocuments: remaining,
                writtenChunks: written,
            };
        }
        catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }
    function update(input) {
        let result;
        do {
            result = synchronize(input, { chunkBudget: 1024 });
        } while (result.remainingDocuments);
        return result;
    }
    /** Trigrams are built in bounded slices on first exact use; unindexed chunks remain searchable by scan. */
    function trigrams(scope) {
        const size = Number(db.prepare("SELECT coalesce(sum(length),0) n FROM cw_docs WHERE scope=?").get(scope).n);
        if (size < 1024 * 1024)
            return false;
        db.exec("BEGIN IMMEDIATE");
        try {
            const rows = db
                .prepare("SELECT cid, instr(body,char(0)) AS hasNul, body FROM cw_chunks WHERE scope=? AND tri=0 ORDER BY cid LIMIT 128")
                .all(scope);
            for (const row of rows) {
                // Delimited logs stay in the bounded scan path.
                if (row.hasNul) {
                    db.prepare("UPDATE cw_chunks SET tri=2 WHERE cid=?").run(row.cid);
                    continue;
                }
                db.prepare("INSERT INTO cw_tri(rowid,body) VALUES(?,?)").run(row.cid, row.body);
                db.prepare("UPDATE cw_chunks SET tri=1 WHERE cid=?").run(row.cid);
            }
            db.exec("COMMIT");
            return true;
        }
        catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }
    function expand(input, opts = {}) {
        const limit = integer(input.limit, input.tokenLimit === undefined ? 4000 : 24000, 24000), offset = input.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0)
            throw Error("Invalid expansion offset");
        const d = db
            .prepare("SELECT version,length,indexed FROM cw_docs WHERE scope=? AND id=?")
            .get(input.scope, input.id);
        if (!d || d.version !== input.version)
            throw Error("Source version changed or unavailable");
        if (offset > d.length)
            throw Error("Expansion offset beyond source");
        const end = Math.min(offset + limit + 1, d.length);
        let text = "", position = Math.max(0, offset - 1);
        for (const row of db
            .prepare("SELECT start,CAST(body AS BLOB) AS body FROM cw_chunks WHERE scope=? AND id=? AND start<=? AND start>=? ORDER BY start")
            .iterate(input.scope, input.id, end, Math.max(0, position - CHUNK))) {
            const start = Number(row.start), body = Buffer.from(row.body).toString("utf8");
            if (start > position)
                break;
            if (start + body.length <= position)
                continue;
            const part = body.slice(position - start, end - start);
            text += part;
            position += part.length;
            if (position >= end)
                break;
        }
        const before = offset > 0 ? 1 : 0;
        if (splits(text, before))
            throw Error("Expansion offset splits a Unicode code point");
        return readPage(input, text.slice(before), d.length, opts);
    }
    function search(input, opts = {}) {
        const coverage = state(input.scope);
        if (typeof input.query !== "string" || !input.query.trim() || input.query.length > 2048)
            throw Error("Invalid search query");
        const limit = integer(input.limit, 10, 50), budget = integer(input.maxChars, 6000, 24000), mode = input.mode ?? "lexical";
        if (!["lexical", "exact"].includes(mode))
            throw Error("Invalid search mode");
        const indexedView = db
            .prepare("SELECT count(*) n,coalesce(max(cid),0) last FROM cw_chunks WHERE scope=?")
            .get(input.scope);
        const signature = hash(JSON.stringify([
            input.scope,
            coverage.revision,
            indexedView,
            input.query,
            mode,
            input.includeResident ?? true,
            input.kinds ?? null,
            input.role ?? null,
        ]));
        let position = 0, seen = opts.callingDocument ? [opts.callingDocument] : [];
        if (input.cursor) {
            try {
                if (input.cursor.length > 262144)
                    throw Error();
                const c = JSON.parse(Buffer.from(input.cursor, "base64url").toString());
                if (c.signature !== signature ||
                    !Number.isSafeInteger(c.position) ||
                    c.position < 0 ||
                    !Array.isArray(c.seen) ||
                    c.seen.some((id) => typeof id !== "string"))
                    throw Error();
                position = c.position;
                seen = c.seen;
            }
            catch {
                throw Error("Stale or foreign query cursor");
            }
        }
        const terms = [...new Set(contextTokens(input.query))], cap = 256;
        let rows = [];
        if (mode === "lexical" && terms.length) {
            const expr = terms.map((t) => '"' + t + '"').join(" OR ");
            rows = db
                .prepare("SELECT c.cid,c.id,c.start,CAST(c.body AS BLOB) AS body,c.tri FROM cw_words CROSS JOIN cw_chunks c ON c.cid=cw_words.rowid WHERE cw_words MATCH ? AND c.scope=? ORDER BY cw_words.rank,c.cid LIMIT ? OFFSET ?")
                .all(expr, input.scope, cap + 1, position);
        }
        else if (mode === "exact") {
            const chars = [...input.query.toLowerCase()];
            let grams = [...new Set(chars.slice(0, -2).map((_, i) => chars.slice(i, i + 3).join("")))];
            if (grams.length > 12)
                grams = Array.from({ length: 12 }, (_, i) => grams[Math.round((i * (grams.length - 1)) / 11)]);
            if (chars.length >= 3 && !input.query.includes("\0") && trigrams(input.scope)) {
                const expr = grams.map((g) => '"' + g.replaceAll('"', '""') + '"').join(" AND ");
                rows = db
                    .prepare("SELECT c.cid,c.id,c.start,CAST(c.body AS BLOB) AS body,c.tri FROM cw_chunks c WHERE c.scope=? AND c.cid>? AND (c.tri<>1 OR c.cid IN (SELECT rowid FROM cw_tri WHERE cw_tri MATCH ?)) ORDER BY c.cid LIMIT ?")
                    .all(input.scope, position, expr, cap + 1);
            }
            else
                rows = db
                    .prepare("SELECT cid,id,start,CAST(body AS BLOB) AS body,tri FROM cw_chunks WHERE scope=? AND cid>? ORDER BY cid LIMIT ?")
                    .all(input.scope, position, cap + 1);
        }
        const indexing = coverage.complete ? undefined : {
            remainingDocuments: Number(db.prepare("SELECT count(*) n FROM cw_docs WHERE scope=? AND indexed<length").get(input.scope).n),
            action: "repeat-query-without-cursor",
        };
        const result = [], ids = new Set(seen);
        const page = (more) => {
            const sourceGroups = new Map();
            result.forEach((hit, i) => {
                for (const id of hit.sourceEntryIds) {
                    const group = sourceGroups.get(id) ?? [];
                    group.push(i);
                    sourceGroups.set(id, group);
                }
            });
            const cursor = more
                ? Buffer.from(JSON.stringify({ signature, position, seen: [...ids] })).toString("base64url")
                : undefined;
            if (cursor && cursor.length > 262144)
                throw Error("Query cursor exhausted; narrow the query");
            return meter({
                hits: result,
                sourceGroups: [...sourceGroups].map(([sourceEntryId, hitIndices]) => ({
                    sourceEntryId,
                    hitIndices,
                })),
                complete: !!coverage.complete,
                ...(indexing ? { indexing } : {}),
                scanComplete: !more,
                revision: coverage.revision,
                coordinateUnit: "utf16",
                ...(cursor ? { cursor } : {}),
            }, opts);
        };
        const tokenLimit = tokenBudget(input.tokenLimit);
        const patterns = (mode === "exact" ? [input.query] : terms).map((t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu"));
        let used = 0, processed = 0, more = false;
        for (const row of rows) {
            if (processed >= cap || result.length >= limit || used >= budget) {
                more = true;
                break;
            }
            const previous = position;
            processed++;
            position = mode === "exact" ? row.cid : position + 1;
            if (ids.has(row.id))
                continue;
            const d = db.prepare("SELECT * FROM cw_docs WHERE scope=? AND id=?").get(input.scope, row.id);
            if ((input.includeResident === false && d.resident) ||
                (input.kinds && !input.kinds.includes(d.kind)) ||
                (input.role && input.role !== d.role))
                continue;
            const body = Buffer.from(row.body).toString("utf8");
            let found = null;
            for (const pattern of patterns) {
                found = pattern.exec(body);
                if (found)
                    break;
            }
            if (!found)
                continue;
            const matchOffset = row.start + found.index, matchEnd = matchOffset + found[0].length;
            // Measure a real first page. If necessary give the anchor the entire
            // budget, then increase the suggestion until it includes the full match.
            let offset = row.start + floorPoint(body, Math.max(0, found.index - 32));
            let size = 512;
            let hint;
            for (;;) {
                try {
                    const first = expand({ scope: input.scope, id: d.id, version: d.version, offset, tokenLimit: size }, opts);
                    if (first.end >= matchEnd) {
                        hint = { offset, tokenLimit: size, estimatedEnd: first.end };
                        break;
                    }
                }
                catch (error) {
                    if (!(error instanceof Error && error.message.startsWith("Reading budget too small")))
                        throw error;
                }
                if (offset !== matchOffset)
                    offset = matchOffset;
                else if (size < 65536)
                    size *= 2;
                else
                    throw Error("Cannot fit search anchor into a first page; narrow the query");
            }
            const desired = Math.max(found[0].length, Math.floor(budget / limit));
            let width = Math.min(400, desired, budget - used);
            let accepted = false;
            ids.add(row.id);
            while (width > 0) {
                const left = Math.min(60, Math.max(0, width - found[0].length));
                const initial = Math.max(0, found.index - left);
                const start = splits(body, initial) ? initial + 1 : initial;
                const excerpt = body.slice(start, floorPoint(body, Math.min(body.length, start + width)));
                if (!excerpt.length)
                    break;
                const offset = row.start + start;
                const hit = {
                    id: d.id,
                    version: d.version,
                    kind: d.kind,
                    sourceEntryIds: JSON.parse(d.sources),
                    resident: !!d.resident,
                    ...(d.role ? { role: d.role } : {}),
                    matchOffset,
                    matchEnd,
                    readHint: hint,
                    excerpt,
                    offset,
                    end: offset + excerpt.length,
                    ...(offset + excerpt.length < matchEnd ? { truncated: true } : {}),
                };
                result.push({ ...hit, ...opts.enrich?.(hit) });
                if (tokenLimit === Infinity || page(processed < rows.length).tokenCount <= tokenLimit) {
                    used += excerpt.length;
                    accepted = true;
                    break;
                }
                result.pop();
                const next = Math.floor(width / 2);
                width = width > found[0].length ? Math.max(found[0].length, next) : next;
            }
            if (!accepted) {
                // A hit that did not fit must be first in the next page.
                if (!result.length)
                    throw tooSmall();
                ids.delete(row.id);
                position = previous;
                more = true;
                break;
            }
        }
        const out = page(more);
        if (out.tokenCount > tokenLimit)
            throw tooSmall();
        return out;
    }
    return Object.freeze({ synchronize, update, search, expand });
}
export function rawContextText(message) {
    const body = typeof message.content === "string"
        ? message.content
        : (message.content ?? [])
            .flatMap((p) => p.type === "text"
            ? [p.text ?? ""]
            : p.type === "toolCall"
                ? [JSON.stringify({ name: p.name, arguments: p.arguments })]
                : [])
            .join("\n");
    return [message.role, body, message.command, message.output, message.summary].filter(Boolean).join("\n");
}
// Only filter the still-open step. Completed searches remain historical
// material. Persist this exclusion in the cursor, even after the step closes.
function activeSearch(entries) {
    const answered = new Set();
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        for (let j = entry.messages.length - 1; j >= 0; j--) {
            const m = entry.messages[j];
            if (m.role === "toolResult" && m.toolCallId) {
                answered.add(m.toolCallId);
                continue;
            }
            if (m.role === "assistant" &&
                Array.isArray(m.content) &&
                m.content.some((p) => p.type === "toolCall" && p.name === "ctx_search" && p.id && !answered.has(p.id))) {
                return "entry:" + entry.entryId;
            }
            return;
        }
    }
}
/** Resolve one authorized source. Search, its database and the index frontier are independent. */
export function expandContext(input, data, countText) {
    const { entries, sourceScope = data.scope } = data;
    const opts = { countText };
    let { id, version, tag, key } = input;
    let doc;
    if (tag !== undefined) {
        if (id !== undefined || version !== undefined)
            throw Error("Use tag or id + version, not both");
    }
    else {
        if (typeof id !== "string" || typeof version !== "string" || key !== undefined)
            throw Error("Supply id + version or a current tag");
        if (id.startsWith("field:")) {
            try {
                if (id.length > 8192)
                    throw Error();
                [tag, key] = JSON.parse(Buffer.from(id.slice(6), "base64url").toString());
                if (typeof key !== "string" || typeof tag !== "number")
                    throw Error();
            }
            catch {
                throw Error("Invalid field identity; locate by tag again");
            }
        }
        else {
            doc = data.document(id);
            if (!doc || doc.version !== version)
                throw Error("Source version changed or unavailable");
        }
    }
    if (tag !== undefined) {
        const matches = entries.filter((e) => e.ordinal === tag);
        if (!Number.isSafeInteger(tag) || tag <= 0 || matches.length !== 1)
            throw Error("Unknown or ambiguous tag; search again");
        id = "entry:" + matches[0].entryId;
        doc = data.document(id);
        if (!doc)
            throw Error("Source no longer available; search again");
        if (key !== undefined) {
            const field = originalField(entries, tag, key);
            const fieldId = "field:" + Buffer.from(JSON.stringify([tag, key])).toString("base64url");
            const fixed = hash(JSON.stringify([sourceScope, id, doc.version, field.source, key]));
            if (input.id !== undefined && (fieldId !== input.id || fixed !== version))
                throw Error("Field version changed; search again");
            const offset = input.offset ?? 0;
            if (splits(field.text, offset))
                throw Error("Expansion offset splits a Unicode code point");
            return readPage({ ...input, id: fieldId, version: fixed, scope: data.scope }, field.text.slice(offset, offset + 24001), field.text.length, opts);
        }
        version = doc.version;
    }
    if (!doc || !id || !version)
        throw Error("Invalid source; search again");
    const offset = input.offset ?? 0;
    if (splits(doc.text, offset))
        throw Error("Expansion offset splits a Unicode code point");
    return readPage({ ...input, id, version, scope: data.scope }, doc.text.slice(offset, offset + 24001), doc.text.length, opts);
}
export function createContextReader(index, data, entries, countText, sourceScope = data.scope) {
    const metadata = new Map(data.documents.map((d) => [d.id, d]));
    const limit = data.sourceRefLimit;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 2))
        throw Error("Source preview must include both endpoints");
    const opts = {
        countText,
        enrich(hit) {
            const ids = hit.sourceEntryIds;
            // Limit provenance before measuring the page and forming source groups.
            const shown = limit !== undefined && ids.length > limit
                ? [...ids.slice(0, Math.ceil(limit / 2)), ...ids.slice(-Math.floor(limit / 2))] : ids;
            return {
                resident: metadata.get(hit.id)?.resident ?? hit.resident,
                sourceStatus: metadata.get(hit.id)?.sourceStatus,
                ...(shown === ids ? {} : { sourceCount: ids.length, sourceEntryIds: shown }),
                sourceRefs: shown.flatMap((entryId) => {
                    const raw = metadata.get("entry:" + entryId);
                    return raw ? [{ entryId, id: raw.id, version: raw.version }] : [];
                }),
            };
        },
    };
    function expand(input) {
        return expandContext(input, { scope: data.scope, sourceScope, entries, document: id => metadata.get(id) }, countText);
    }
    function search(input) {
        return index.search({ ...input, scope: data.scope }, { ...opts, callingDocument: activeSearch(entries) });
    }
    return { expand, search };
}

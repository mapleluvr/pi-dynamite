import type { DatabaseSync } from "node:sqlite";
import type { ToolEntry } from "./step-feedback.ts";
export type ContextDocument = {
    id: string;
    version: string;
    kind: "raw" | "p1" | "p2" | "p3" | "p4" | "book";
    sourceEntryIds: readonly string[];
    text: string;
    resident: boolean;
    role?: string;
    /** Version applicability, independent of the semantic truth of the text. */
    sourceStatus?: "current" | "stale";
};
export type ContextSearch = {
    scope: string;
    query: string;
    mode?: "lexical" | "exact";
    limit?: number;
    maxChars?: number;
    tokenLimit?: number;
    cursor?: string;
    includeResident?: boolean;
    kinds?: ContextDocument["kind"][];
    role?: string;
};
export type ContextExpand = {
    scope: string;
    id: string;
    version: string;
    offset?: number;
    tokenLimit?: number;
    limit?: number;
};
export type ContextHit = Omit<ContextDocument, "text"> & {
    /** Present when sourceEntryIds and sourceRefs preview the boundaries only. */
    sourceCount?: number;
    sourceRefs?: {
        entryId: string;
        id: string;
        version: string;
    }[];
    matchOffset: number;
    matchEnd: number;
    truncated?: boolean;
    readHint: {
        offset: number;
        tokenLimit: number;
        estimatedEnd: number;
    };
    excerpt: string;
    offset: number;
    end: number;
};
export type ContextSnapshot = {
    scope: string;
    revision: string;
    documents: readonly ContextDocument[];
    complete: boolean;
};
/** Coordinates always address original UTF-16 text, independently of search normalization. */
export declare function contextTokens(text: string): string[];
export type ReadOptions = {
    countText?: (text: string) => number | undefined;
    /** An open ctx_search call contains its own query, not evidence of a prior match. */
    callingDocument?: string;
    /** Include host provenance before measuring the final wire text. */
    enrich?: (hit: ContextHit) => Pick<ContextHit, "sourceStatus" | "sourceRefs" | "resident" | "sourceCount"> & Partial<Pick<ContextHit, "sourceEntryIds">>;
};
type Measured = {
    tokenCount: number;
    estimated: boolean;
};
/** A derived database only. The caller owns its connection, authorization and source versions. */
export declare function createContextIndex(db: DatabaseSync): Readonly<{
    synchronize: (input: ContextSnapshot, options?: {
        chunkBudget?: number;
        continuation?: boolean;
        filterResident?: boolean;
    }) => {
        complete: boolean;
        remainingDocuments: number;
        writtenChunks: number;
    };
    update: (input: ContextSnapshot) => {
        complete: boolean;
        remainingDocuments: number;
        writtenChunks: number;
    };
    search: (input: ContextSearch, opts?: ReadOptions) => {
        hits: ContextHit[];
        sourceGroups: {
            sourceEntryId: string;
            hitIndices: number[];
        }[];
        complete: boolean;
        indexing?: {
            remainingDocuments: number;
            action: "repeat-query-without-cursor";
        } | undefined;
        scanComplete: boolean;
        revision: string;
        coordinateUnit: "utf16";
        cursor?: string | undefined;
    } & Measured;
    expand: (input: ContextExpand, opts?: ReadOptions) => {
        id: string;
        version: string;
        text: string;
        offset: number;
        end: number;
        nextOffset: number | null;
        complete: boolean;
        coordinateUnit: "utf16";
    } & Measured;
}>;
export type ContextIndex = ReturnType<typeof createContextIndex>;
export declare function rawContextText(message: ToolEntry["messages"][number] & {
    command?: string;
    output?: string;
    summary?: string;
}): string;
export type ContextRead = Omit<ContextExpand, "scope" | "id" | "version"> & {
    id?: string;
    version?: string;
    tag?: number;
    key?: string;
};
/** Resolve one authorized source. Search, its database and the index frontier are independent. */
export declare function expandContext(input: ContextRead, data: {
    scope: string;
    sourceScope?: string;
    entries: readonly ToolEntry[];
    document: (id: string) => Pick<ContextDocument, "version" | "text"> | undefined;
}, countText?: ReadOptions["countText"]): {
    id: string;
    version: string;
    text: string;
    offset: number;
    end: number;
    nextOffset: number | null;
    complete: boolean;
    coordinateUnit: "utf16";
} & Measured;
export declare function createContextReader(index: ContextIndex, data: ContextSnapshot & {
    sourceRefLimit?: number;
}, entries: readonly ToolEntry[], countText?: ReadOptions["countText"], sourceScope?: string): {
    expand: (input: ContextRead) => {
        id: string;
        version: string;
        text: string;
        offset: number;
        end: number;
        nextOffset: number | null;
        complete: boolean;
        coordinateUnit: "utf16";
    } & Measured;
    search: (input: Omit<ContextSearch, "scope">) => {
        hits: ContextHit[];
        sourceGroups: {
            sourceEntryId: string;
            hitIndices: number[];
        }[];
        complete: boolean;
        indexing?: {
            remainingDocuments: number;
            action: "repeat-query-without-cursor";
        } | undefined;
        scanComplete: boolean;
        revision: string;
        coordinateUnit: "utf16";
        cursor?: string | undefined;
    } & Measured;
};
export {};

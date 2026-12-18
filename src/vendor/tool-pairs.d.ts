import { type ToolEntry, type SpentCallRange } from "./step-feedback.ts";
export type PairEdit = {
    resultTag: number;
    mode: "patch" | "replace";
    changes: ({
        key: string;
        value: string;
    } | {
        key: string;
        keep: true;
    })[];
};
export type PairSubmission = {
    id: string;
    edits: PairEdit[];
};
export type PairReceipt = {
    id: string;
    edits: {
        resultTag: number;
        state: "queued" | "applied" | "conflict" | "rejected" | "superseded";
        reason?: string;
    }[];
};
type Item = {
    resultTag: number;
} & ({
    reason: string;
} | {
    source: string;
    basis: string;
    projection: string;
});
/** One receipt per submission. A compact projected value, no field history or copied unchanged payload. */
export type PairRecord = {
    type: "pair-edit";
    timestamp: string;
    atHostEntryId: string;
    id: string;
    digest: string;
    items: Item[];
};
type Target = {
    kind: "message";
    entryId: string;
} | {
    kind: "block";
    blockId: number;
};
type PairSnapshot = {
    /** Opt in only if applied result reductions remain authoritative over the entire edited history. */
    composeResults?: boolean;
    leafId: string | null;
    alignmentEntries: readonly ToolEntry[];
    visibleIds: ReadonlySet<string>;
    protectedIds: ReadonlySet<string>;
    state: {
        pairRecords: PairRecord[];
        appliedPairIds: Set<string>;
        pending: Target[];
        applied: Target[];
        blocks: ReadonlyMap<number, {
            originalBlockIds: readonly string[];
            change?: {
                id: string;
            };
        }>;
        committedBlockIds: ReadonlySet<number>;
        retiredBlockIds?: ReadonlySet<number>;
    };
};
export declare function decodePairRecord(raw: unknown): PairRecord | undefined;
export declare function originalField(entries: readonly ToolEntry[], tag: number, key: string): {
    text: string;
    source: string;
};
/** Fold only records on this host path. Revalidate group provenance and the
 * previous effective pair every time, including immediately before projection. */
export declare function pairProjection(snapshot: PairSnapshot): {
    ready: string[];
    occupied: Set<string>;
    pendingIds: Set<string>;
    ranges: SpentCallRange[];
} | {
    ready: string[];
    ranges: SpentCallRange[];
    occupied: Set<string>;
    pendingIds: Set<string>;
    submit: (input: PairSubmission, timestamp: string) => {
        receipt: PairReceipt;
        record?: PairRecord;
    };
    receipt: (id: string) => PairReceipt | undefined;
};
export declare function pairView(snapshot: PairSnapshot): {
    ready: string[];
    ranges: SpentCallRange[];
    occupied: Set<string>;
    pendingIds: Set<string>;
    submit: (input: PairSubmission, timestamp: string) => {
        receipt: PairReceipt;
        record?: PairRecord;
    };
    receipt: (id: string) => PairReceipt | undefined;
};
export {};

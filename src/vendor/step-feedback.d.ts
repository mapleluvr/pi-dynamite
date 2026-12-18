import type { CleanupReview, PressureReview, TargetReview } from "./application-policy.js";
type Message = {
    role: string;
    content?: string | readonly {
        type?: string;
        text?: string;
        id?: string;
        name?: string;
        arguments?: unknown;
    }[];
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    provider?: string;
    model?: string;
    api?: string;
    stopReason?: string;
    usage?: unknown;
};
export type ToolEntry = {
    entryId: string;
    ordinal?: number;
    boundary?: boolean;
    messages: readonly Message[];
    /** When supplied, must fingerprint the entire effective contribution. */
    contentVersion?: string;
};
type Entry = ToolEntry;
/** Persist decisions, including silence, separately from source and review clocks.
 * The host supplies only receipts belonging to the current authorized branch. */
export type PrefixDecision = {
    entryId: string;
    version: string;
    hint: string;
};
export declare function stableHints(entries: readonly ToolEntry[], proposed: ReadonlyMap<string, string>, hidden: ReadonlySet<string>, prior: ReadonlyMap<string, PrefixDecision>, maxChars?: number): {
    hints: Map<string, string>;
    added: PrefixDecision[];
};
export { groups as toolGroups };
export type FeedbackOptions = {
    /** False keeps stable tags and the independent review policy. */
    showTokenHints?: boolean;
    /** Opt in only for comparable, normalized input/cache/output accounting. */
    trustUsage?: (model: {
        provider: string;
        model: string;
        api: string;
    }) => boolean;
    /** Trusted local encoder for result text and JSON arguments. Never send these to a service. */
    countText?: (text: string) => number | undefined;
};
/** Additional cost attested by the host for the current native projection.
 * Never infer reasoning from a step's total output. */
export type StepMaterial = {
    arguments: number;
    reasoning: number;
    pair?: boolean;
    selective?: boolean;
};
export type FeedbackRequest = FeedbackOptions & {
    /** Only explicit result marks may be subtracted from a group. Other exclusions stay closed. */
    materials?: {
        results: ReadonlySet<string>;
        steps: ReadonlyMap<string, StepMaterial>;
    };
    /** Change on lifecycle, model, encoder, prompt/loadout or replacement changes. */
    scope: string;
    entries: readonly Entry[];
    hidden?: ReadonlySet<string>;
    pending?: ReadonlySet<string>;
    protectedIds?: ReadonlySet<string>;
    /** Optional estimate of the full effective material projection (including summaries). */
    residentTokens?: number;
    /** When supplied, preparation replaces legacy pressure hints, never scheduling. */
    cleanup?: CleanupReview;
    pressure?: PressureReview;
    targetReview?: TargetReview;
    /** A host may start observing an existing conversation without announcing old stock. */
    resume?: boolean;
    remind: boolean;
    /** Limit across all extra ASCII markers, including their separating spaces. */
    maxHintChars?: number;
};
type Call = {
    name: string;
    arguments: unknown;
};
type Group = {
    start: number;
    /** Call indices in result order. A plugin can finish out of declaration order. */
    order: number[];
    calls: Call[];
    foldable: boolean;
};
/** Recognize native associations, independently of tool schemas and provider wire formats. */
declare function groups(entries: readonly Entry[]): Generator<Group>;
/** Assistant weights used by the local request estimator, never by raw history or its index. */
export declare function argumentText(message: Message): string;
export type SpentCallRange = {
    sourceEntryIds: string[];
    summary: string;
};
/** Only a complete, source-bound, explicitly spent interaction can leave the native protocol.
 * Never render arguments, tool output or private model fields into a summary role. */
export declare function spentCallRanges(entries: readonly Entry[], applied: readonly Target[], protectedIds: ReadonlySet<string>, covered: ReadonlySet<string>): SpentCallRange[];
/**
 * Queue pressure remains an estimate. While native calls must stay, count only
 * the assistant's removable text. A later result mark can unlock the arguments
 * of a previously reduced assistant; credit that weight exactly once.
 */
export declare function queueTokenWeights(entries: readonly Entry[], state: {
    pending: readonly Target[];
    applied: readonly Target[];
}, protectedIds: ReadonlySet<string>, covered: ReadonlySet<string>, weights: ReadonlyMap<string, number>): ReadonlyMap<string, number>;
/** Evidence from a completed, same-route, adjacent native text batch only.
 * Untrusted routes can still advance the bounded wait using completion identity. */
export declare function requestEvidence(entries: readonly Entry[], trust?: FeedbackOptions["trustUsage"]): {};
/** One renderer per conversation. Cache only fingerprints, numbers and generated labels. */
export declare function createStepFeedback(): (request: FeedbackRequest) => ReadonlyMap<string, string>;
type Target = {
    kind: "message";
    entryId: string;
    callGroup?: string;
} | {
    kind: "block";
    blockId: number;
};
type Item = {
    label: string;
    target: Target;
};
export type ReductionReceipt = {
    accepted: Item[];
    rejected: {
        label: string;
        reason: string;
    }[];
    unchanged?: {
        label: string;
        state: "queued" | "applied";
    }[];
    protectedLabels?: string[];
    argumentsRetained?: string[];
};
/**
 * Called after host-specific validation and before appending a queue record.
 * Explicit whole marks work at every size. Keep the old optional argument for host compatibility.
 */
export declare function planReduction(candidates: Item[], rejected: ReductionReceipt["rejected"], state: {
    pending: readonly Target[];
    applied: readonly Target[];
}, protectedIds: ReadonlySet<string>, entries?: readonly Entry[], _reasoningSteps?: ReadonlySet<string>): ReductionReceipt;
export declare function reductionText(result: ReductionReceipt, invalid: readonly string[]): string;
export declare const REDUCE_GUIDANCE = "Batch spent tags with other work, e.g. ctx_reduce({\"tags\":\"#12,15-17\"}). Keep current instructions, open errors and needed evidence. args #N/K measures call K in assistant #N; output covers the whole response. Sizes (~ estimated) guide review. Review finished stages for a substantial batch when prompted; any remaining estimate already credits ready work. To release arguments, mark #N and ALL paired result tags only when the entire group is spent. Eligible items leave at a trigger; protected ones wait.";

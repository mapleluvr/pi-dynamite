export type PressureReview = {
    target: number;
    projected: number;
    steps: number;
    scheduled: number;
    minimum: number;
    recommended: number;
};
/** Optional cleanup intent. The host supplies its effective trigger and
 * actual net projection; this does not grant permission to apply changes. */
export type CleanupRange = {
    trigger: number;
    goal: number;
    headroom: number;
    prepare: number;
    critical: number;
};
export declare function cleanupRange(trigger?: number, goalPercent?: number): CleanupRange | undefined;
export type CleanupReview = CleanupRange & {
    phase: "normal" | "prepare" | "critical";
    current: number;
    ready: number;
    remaining: number;
};
/** At the trigger (or now if already above it), assuming the ready batch is unchanged. */
export declare function cleanupReview(range: CleanupRange | undefined, current: number | undefined, ready: number): CleanupReview | undefined;
/** Working preset: look five steps ahead; reserve a third of the target on a sweep. */
export declare function pressureFor(tokens: number | undefined, target: number | undefined, growth: number | undefined, scheduled: number): PressureReview | undefined;
export type ApplicationInput = {
    /** Session, navigation, effective route, loadout and policy. */
    scope: string;
    /** This request already loses its entire prefix independently of these edits. */
    prefixInvalidated?: boolean;
    path: readonly string[];
    /** Identity of the last successful primary Assistant, not the number of hook calls. */
    success?: string;
    /** Ordered per-message fingerprints, before any optional hints. */
    current: readonly string[];
    after: readonly string[];
    ready: readonly string[];
    tokens?: number;
    window?: number;
    /** Some hosts expose percentage alone; that can trigger application without a token gap. */
    percent?: number;
    threshold: {
        mode: "percentage";
        percentage: number;
    } | {
        mode: "tokens";
        tokens: number;
    };
    /** Explicit same-route, complete, single-request lower bound. Never used by Force. */
    provenInput?: number;
    /** A comparable increment supplied by the host, or a sample from the last two requests. */
    growth?: number;
    sample?: number;
    queueLimit: number;
    queued: number;
    net: number;
};
/** A viable pending batch. Only imminent asks for a target assessment.
 * Ready savings still count towards the current prompt until committed. */
export type TargetReview = {
    current: number;
    target: number;
    ceiling: number;
    ready: number;
    imminent: boolean;
};
export type ApplicationDecision = {
    apply: boolean;
    reason?: "urgent" | "pressure" | "ride" | "wait" | "volume";
    pressure?: PressureReview;
    targetReview?: TargetReview;
    earliestChange?: number;
    waited: number;
};
/** One instance per conversation. Save only fingerprints and counters. */
export declare function createApplicationPlanner(): (input: ApplicationInput) => ApplicationDecision;
/** Host-neutral adapter: no projection mutation, queue writes or auxiliary calls here. */
export declare function createRequestPlanner(): <M extends {
    role: string;
}>(input: {
    scope: string;
    /** Independent host evidence, e.g. transition to a different model on this path. */
    prefixInvalidated?: boolean;
    entries: readonly {
        entryId: string;
    }[];
    evidence: {
        success?: string;
        route?: string;
        provenInput?: number;
        sample?: number;
    };
    current: readonly M[];
    after: readonly M[];
    weight: (m: M) => number;
    materialText?: (m: M) => string;
    countText?: (text: string) => number | undefined;
    usage?: {
        tokens?: number;
        contextWindow?: number;
        percent?: number;
    };
    /** True only if usage is the previous prompt, before the most recent Assistant and results. */
    promptOnly?: boolean;
    config: {
        threshold: ApplicationInput["threshold"];
        queueThresholdTokens: number;
    };
    blocks: readonly {
        blockId: number;
    }[];
    targets: readonly ({
        kind: "message";
        entryId: string;
    } | {
        kind: "block";
        blockId: number;
    })[];
    pairIds?: readonly string[];
    queued: number;
}) => {
    apply: boolean;
    reason?: "urgent" | "pressure" | "ride" | "wait" | "volume";
    pressure?: PressureReview;
    targetReview?: TargetReview;
    earliestChange?: number;
    waited: number;
    residentTokens: number;
    cause: "occupancy" | "reduce-threshold";
};

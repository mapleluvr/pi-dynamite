/**
 * Weights for group allocation and unmeasured entries. The optional local
 * encoders in feedback.ts serve request annotations independently.
 */

import { type MessageLike, visibleText } from "./entries.ts";
import { argumentText } from "./vendor/step-feedback.js";

export function weightedText(message: MessageLike): string {
 const args = argumentText(message);
 const text = visibleText(message);
 return args && text ? text + "\n" + args : text || args;
}

/** Estimates the tokens one message contributes to a request. */
export type TokenEstimator = (message: MessageLike) => number;

/**
 * Characters / 4 over visible text and serialized tool arguments. This local
 * weight includes only material, not provider-specific protocol overhead.
 */
export function heuristicEstimator(message: MessageLike): number {
 return Math.ceil(weightedText(message).length / 4);
}

/** The estimator the runtime uses unless a real tokenizer is plugged in. */
export const estimateMessageTokens: TokenEstimator = heuristicEstimator;

/**
 * Builds an estimator from a real tokenizer (`encode(text).length`).
 *
 * Kept dependency-free on purpose: the caller injects the encoder, so a host or
 * a test can supply `ai-tokenizer`, a provider SDK counter, or a stub without
 * this module importing anything.
 */
export function createBpeEstimator(
 encode: (text: string) => number,
 overhead: { perMessage?: number } = {},
): TokenEstimator {
 const perMessage = overhead.perMessage ?? 0;
 return (message: MessageLike) =>
  Math.max(0, encode(weightedText(message))) + perMessage;
}

/** Sums an estimator over messages. */
export function estimateTokens(
 messages: readonly MessageLike[],
 estimate: TokenEstimator = estimateMessageTokens,
): number {
 let total = 0;
 for (const message of messages) total += estimate(message);
 return total;
}

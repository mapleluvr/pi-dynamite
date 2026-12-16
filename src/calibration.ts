/** One immutable checkpoint per confirmed primary response. All counters are
 * in local model units except the diagnostic gain and the raw observations.
 * A prediction / failed attempt never advances the observation clock. */
export type Calibration = {
	state: "learning" | "aligned" | "calibrated" | "watch" | "untrusted";
	local: number;
	input: number;
	gain: number;
	raw: boolean;
	errors: number[];
	good: number;
	faults: number;
	origin?: number;
	pending?: number[];
	/** Local output units. May be independently corroborated while input is isolated. */
	output?: { total: number; reasoning?: number };
	observations: [number, number][];
};

const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function counters(usage: unknown) {
	if (!usage || typeof usage !== "object") return;
	const { input, cacheRead, cacheWrite, totalTokens, output, reasoning } = usage as Record<string, unknown>;
	if (!count(input) || !count(cacheRead) || !count(cacheWrite) || !count(output) || !output) return;
	const prompt = input + cacheRead + cacheWrite;
	if (!prompt || !count(prompt + output) || (totalTokens !== undefined && totalTokens !== prompt + output)) return;
	if (reasoning !== undefined && (!count(reasoning) || reasoning > output)) return;
	return { prompt, parts: [input, cacheRead, cacheWrite], output, reasoning };
}

// Seek a unique scale on output alone. Separately require exact integer
// round-trips on every input field and agreement with the pre-response forecast.
function scaled(u: NonNullable<ReturnType<typeof counters>>, visible: number) {
	const { output, reasoning } = u;
	if (!count(reasoning) || !count(visible) || !visible) return;
	let match;
	for (let g = 10; g <= 30; g++) {
		const undo = (n: number) => Math.round((n * 10) / g);
		const fits = (n: number) => Math.round((undo(n) * g) / 10) === n;
		if (undo(output) - undo(reasoning) !== visible || !fits(output) || !fits(reasoning)) continue;
		if (match) return;
		match = { gain: g / 10, input: u.parts.every(fits) ? u.parts.reduce((s, n) => s + undo(n), 0) : undefined };
	}
	return match;
}

export function predict(previous: Calibration | undefined, local: number) {
	return Math.max(0, local + (previous ? previous.input - previous.local : 0));
}

export function uncertainty(previous?: Calibration) {
	const errors = previous?.errors ?? [];
	if (errors.length < 8) return 512;
	return Math.max(32, errors.slice().sort((a, b) => a - b)[Math.ceil(errors.length * 0.95) - 1]);
}

// Input-only fallback for persistent proportional skew. Both absolute level
// and slopes across genuinely different material sizes must support it.
// A constant offset, repeated input, or an isolated spike cannot fit this.
function stableScale(samples: Calibration["observations"]) {
	if (samples.length < 12) return;
	const ratios = samples.map(([x, y]) => y / x).sort((a, b) => a - b);
	const gain = ratios[Math.floor(ratios.length / 2)];
	if (!Number.isFinite(gain) || gain < 0.25 || gain > 4 || Math.abs(gain - 1) < 0.05) return;
	const aligned = samples.filter(([x, y]) => Math.abs(y / gain - x) <= Math.max(64, x * 0.005));
	if (aligned.length < samples.length * 0.9) return;
	const sorted = aligned.sort(([a], [b]) => a - b);
	const [low, start] = sorted[0],
		[high, end] = sorted.at(-1)!;
	return high - low >= Math.max(4096, high * 0.15) && Math.abs((end - start) / (high - low) / gain - 1) < 0.015
		? gain
		: undefined;
}

// The local schema is JSON, while the provider may render tool declarations
// using a different template. Allow a bounded cold-start residual only after
// three consistent observations. Never re-learn it on a mid-run level shift.
function templateOffset(prior: Calibration | undefined, delta: number, fixed: number) {
	if (prior?.origin !== undefined || !fixed || Math.abs(delta) > Math.min(24576, 2048 + fixed * 0.35)) return;
	const pending = [...(prior?.pending ?? []).slice(-2), delta];
	return { pending, confirmed: pending.length === 3 && Math.max(...pending) - Math.min(...pending) <= 768 };
}

// Proxy text and unmeasured legacy thinking can leave a sizeable initial gap.
// Require a bounded level AND consistent growth over distinct append-only
// prompts. Once anchored, never bootstrap again on a mid-stream jump.
type Approximation = { append: boolean; fallback: boolean; mediaAllowance: number };

function approximateOffset(
	prior: Calibration | undefined, local: number, value: number, policy: Approximation,
) {
	const delta = value - local;
	const bound = policy.fallback ? local * 0.8 : Math.min(24576, local * 0.25);
	if (prior?.origin !== undefined || Math.abs(delta) > bound) return;
	const growth = prior && local - prior.local;
	const pending = prior && policy.append && growth && growth > 0 ? prior.pending ?? [] : [];
	const recent = [...pending.slice(-2), delta];
	const tolerance = policy.fallback ? 2048 : 768;
	return { pending: recent, confirmed: recent.length === 3 && Math.max(...recent) - Math.min(...recent) <= tolerance };
}

function approximateReading(
	prior: Calibration | undefined, local: number, value: number, policy: Approximation,
	forecast: number, tolerance: number, matches: boolean,
) {
	// A proxy's scale error cannot establish a provider gain. Evaluate
	// growth only after establishing the initial level independently.
	const growth = prior ? local - prior.local : 0;
	const allowance = Math.max(tolerance, policy.mediaAllowance,
		policy.fallback ? Math.min(16384, growth * 0.8) : 0);
	const aligned = prior?.origin !== undefined && policy.append
		// Only an observed value establishes an append floor. During
		// quarantine prior.input is a forecast, possibly above reality.
		? Math.abs(value - forecast) <= allowance && (!prior.raw || value >= prior.input)
		: matches && !prior?.pending?.length;
	const candidate = aligned ? undefined : approximateOffset(prior, local, value, policy);
	return { value, gain: 1, valid: aligned || !!candidate?.confirmed, pending: candidate?.pending };
}

function reading(
	prior: Calibration | undefined,
	local: number,
	u: ReturnType<typeof counters>,
	visible: number | undefined,
	fixed: number,
	observations: Calibration["observations"],
	approximate?: Approximation,
): { value: number; gain: number; valid: boolean; pending?: number[]; joint?: boolean } | undefined {
	if (!u) return;
	const forecast = predict(prior, local);
	const tolerance = Math.min(4096, Math.max(1024, Math.round(forecast * 0.02), 2 * uncertainty(prior)));
	const matches = (n: number) =>
		Math.abs(n - forecast) <= tolerance && Math.abs(n - local - (prior?.origin ?? 0)) <= Math.max(2048, tolerance);
	if (approximate) return approximateReading(prior, local, u.prompt, approximate, forecast, tolerance, matches(u.prompt));
	const witness = visible === undefined ? undefined : scaled(u, visible);
	const corrected =
		witness?.input !== undefined &&
		witness.gain !== 1 &&
		!matches(u.prompt) &&
		(matches(witness.input) || !!templateOffset(prior, witness.input - local, fixed));
	// The output can be distorted even when the reported prompt looks fine.
	// Leave a margin for differences in tool framing and argument serialization.
	if (
		!corrected &&
		visible !== undefined &&
		u.reasoning !== undefined &&
		Math.abs(u.output - u.reasoning - visible) > Math.max(32, visible * 0.2)
	)
		return;
	if (!corrected && local > 0) {
		const learned = stableScale(observations);
		observations.push([local, u.prompt]);
		if (
			learned &&
			Math.abs(u.prompt / learned - local) <= tolerance &&
			Math.abs(u.prompt - local) > Math.abs(u.prompt / learned - local)
		)
			return { value: Math.round(u.prompt / learned), gain: learned, valid: true };
	}
	const value = corrected ? witness.input! : u.prompt;
	const gain = corrected ? witness.gain : 1;
	const aligned = matches(value);
	const candidate = aligned ? undefined : templateOffset(prior, value - local, fixed);
	return { value, gain, valid: aligned || !!candidate?.confirmed, pending: candidate?.pending, joint: corrected };
}

export function observe(
	previous: Calibration | undefined,
	local: number,
	usage: unknown,
	visible?: number,
	fixed = 0,
	approximate?: Approximation,
): Calibration {
	const forecast = predict(previous, local);
	const errors = previous?.errors ?? [];
	const observations = previous?.observations.slice(-15) ?? [];
	const u = counters(usage);
	const sample = reading(previous, local, u, visible, fixed, observations, approximate);
	const good = sample?.valid ? (previous?.good ?? 0) + 1 : 0;
	const collecting = sample?.pending && sample.pending.length < 3;
	const faults = (previous?.faults ?? 0) + (sample?.valid || collecting ? 0 : 1);
	const isolated = faults >= 3;
	const recovering = faults > 0 && good < (isolated ? 5 : 3);
	const accepted = sample?.valid && !recovering ? sample : undefined;
	const input = accepted?.value ?? forecast;
	const gain = accepted?.gain ?? 1;
	const state = recovering
		? isolated
			? "untrusted"
			: "watch"
		: gain !== 1
			? "calibrated"
			: good >= 2
				? "aligned"
				: "learning";
	return {
		state,
		local,
		input,
		gain,
		raw: !!accepted && gain === 1,
		good,
		faults: recovering ? faults : 0,
		origin: previous?.origin ?? (accepted ? input - local : undefined),
		pending: accepted ? undefined : sample?.pending,
		output:
			u && accepted && (gain === 1 || accepted.joint)
				? {
						total: Math.round(u.output / gain),
						reasoning: u.reasoning === undefined ? undefined : Math.round(u.reasoning / gain),
					}
				: undefined,
		errors:
			accepted && previous && good > 1 && previous.gain === gain
				? [...errors.slice(-23), Math.abs(input - forecast)]
				: errors,
		observations,
	};
}

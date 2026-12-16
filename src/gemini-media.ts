/** Effective image budgets. No provider config, pixel data or prompt text in a checkpoint. */
import type { MessageLike } from "./entries.ts";
import { digest } from "./journal.ts";

const tiers = [280, 560, 1120, 2240];
const initialTier = 1120;

type Sample = { count: number; clipped: number[]; residual: number };
type Profile = { tier: number; recent: Sample[] };
export type MediaState = Profile & { charges: [string, number][] };

type Batch = { key: string; tiles: number[] };

function tileCost(size?: [number, number]) {
	if (!size || size.some(n => n < 1 || n > 65535)) return Infinity;
	const [w, h] = size;
	if (Math.max(w, h) <= 384) return 258;
	const unit = Math.max(1, Math.floor(Math.min(w, h) / 1.5));
	return 258 * Math.ceil(w / unit) * Math.ceil(h / unit);
}

function cost(batch: Batch, tier: number, clip: boolean) {
	return batch.tiles.reduce((sum, tile) => sum + (clip || tile === 258 ? Math.min(tile, tier) : tier), 0);
}

function error(s: Sample, tier: number, clip: boolean) {
	return s.residual - (clip ? s.clipped[tiers.indexOf(tier)] : s.count * tier);
}

function candidates(rows: Sample[], tolerance: number, broad: number) {
	return tiers.filter(b => [true, false].some(clip => {
		const errors = rows.map(s => error(s, b, clip));
		if (Math.abs(errors.at(-1)!) > broad || errors.filter(n => Math.abs(n) <= broad).length <= rows.length / 2)
			return false;
		return Math.abs(errors.sort((a, b) => a - b)[Math.floor(rows.length / 2)]) <= tolerance;
	}));
}

function forecast({ tier, recent }: Profile, noise: number) {
	const last = recent.at(-1);
	if (last) {
		const options = candidates([last], noise, noise);
		if (!options.includes(tier)) {
			const distance = (b: number) => Math.min(Math.abs(error(last, b, false)), Math.abs(error(last, b, true)));
			const best = Math.min(...options.map(distance));
			const closest = options.filter(b => distance(b) === best);
			if (closest.length === 1 && Math.abs(error(last, closest[0], false)) <= noise) tier = closest[0];
		}
	}
	const clip = recent.length >= 2 && recent.slice(-2).every(s =>
		Math.abs(error(s, tier, true)) <= noise && Math.abs(error(s, tier, false)) > noise);
	return { tier, clip };
}

function update(profile: Profile, sample: Sample, noise: number): Profile {
	const choices = (row: Sample) => candidates([row], noise, noise);
	const now = choices(sample);
	const last = profile.recent.at(-1);
	const recent = [...profile.recent.slice(-4), sample];
	if (now.length === 1 && last && choices(last).length === 1 && choices(last)[0] === now[0])
		return { tier: now[0], recent };
	if (recent.length === 5) {
		const stable = candidates(recent, Math.round(noise * 0.21), noise);
		if (stable.length === 1) return { tier: stable[0], recent };
	}
	return { tier: profile.tier, recent };
}

// Reuse the exact charge of a previously sent message. A change of resolution
// affects future images only. Include identity and bytes, but not tool labels.
export function geminiImages(
	dimensions: (data: string) => [number, number] | undefined,
	prior?: MediaState,
	history: Iterable<[string, number]> = [],
	noise = 304,
) {
	const charges = new Map(history);
	const cache = new WeakMap<MessageLike, Batch>();
	const profile = prior ?? { tier: initialTier, recent: [] };
	const prediction = forecast(profile, noise);
	function batch(m: MessageLike) {
		if (!Array.isArray(m.content)) return;
		const known = cache.get(m);
		if (known) return known;
		const images = m.content.filter(p => p.type === "image");
		if (!images.length) return;
		const key = digest([m.role, m.timestamp, m.toolCallId, images]);
		const tiles = images.map(p => tileCost(typeof p.data === "string" ? dimensions(p.data) : undefined));
		const result = { key, tiles };
		cache.set(m, result);
		return result;
	}
	const estimate = (b: Batch) => cost(b, prediction.tier, prediction.clip);
	function price(m: MessageLike) {
		const b = batch(m);
		return b ? charges.get(b.key) ?? estimate(b) : 0;
	}
	function pending(messages: MessageLike[]) {
		const added: Batch[] = [];
		for (const m of messages) {
			const b = batch(m);
			if (b && !charges.has(b.key)) added.push(b);
		}
		const amount = (b: number, clip: boolean) => added.reduce((n, a) => n + cost(a, b, clip), 0);
		const tiles = added.flatMap(a => a.tiles);
		const count = tiles.filter(t => t !== 258).length;
		const small = (tiles.length - count) * 258;
		const predicted = added.reduce((n, a) => n + estimate(a), 0);
		function proposal(eligible: boolean, delta?: number) {
			let next: Profile = eligible ? profile : { tier: profile.tier, recent: [] };
			if (eligible && count && delta !== undefined) {
				const residual = predicted + delta - small;
				const clipped = tiers.map(b => amount(b, true) - small);
				next = residual >= clipped[0] - noise && residual <= count * 2240 + noise
					? update(profile, { count, clipped, residual }, noise)
					: { tier: profile.tier, recent: [] };
			}
			const choice = forecast(next, noise);
			// Reconcile only this batch and only against a fitting candidate.
			// The measured anchor already contains its images.
			const revised = amount(choice.tier, choice.clip);
			const adjust = eligible && delta !== undefined && Math.abs(predicted + delta - revised) <= noise;
			const media: MediaState = {
				tier: next.tier, recent: next.recent,
				charges: added.map(b => [b.key, adjust ? cost(b, choice.tier, choice.clip) : estimate(b)]),
			};
			return { media, adjustment: adjust ? revised - predicted : 0 };
		}
		// Independent, pre-response bound. Permit a six-image batch to move
		// from HIGH to ULTRA_HIGH; very large swings require more evidence.
		const swing = Math.max(predicted - small - count * tiers[0], count * tiers.at(-1)! + small - predicted);
		const allowance = count ? Math.min(8192, swing + noise) : 0;
		return { count: tiles.length, allowance, proposal };
	}
	return { price, pending, prediction };
}

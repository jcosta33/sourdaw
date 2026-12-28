import { type AutomationPoint } from '../../models/Automation';

/**
 * Leftmost UNCLAIMED index in `sorted` whose ORIGINAL beat falls in the open
 * window `(beat - mergeEpsilon, beat + mergeEpsilon)`, or -1 if none does.
 * "Unclaimed" skips any index an earlier incoming point in this batch has
 * already overwritten — those are matched separately, against their CURRENT
 * value, by `findClaimedMatchIndex`, since their beat may have drifted away
 * from (or into) this window.
 *
 * `sorted` must be ascending by beat. Local lane writers preserve this order,
 * and the store sanitizer restores it on hydration.
 */
function findLeftmostUnclaimedIndex(
    sorted: readonly AutomationPoint[],
    claims: ReadonlyMap<number, AutomationPoint>,
    beat: number,
    options: { mergeEpsilon: number; protectedIndices?: ReadonlySet<number> }
): number {
    const mergeEpsilon = options.mergeEpsilon;
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sorted[mid]!.beat <= beat - mergeEpsilon) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    let index = lo;
    while (index < sorted.length && sorted[index]!.beat < beat + mergeEpsilon) {
        if (!claims.has(index) && !options.protectedIndices?.has(index)) {
            return index;
        }
        index += 1;
    }
    return -1;
}

/**
 * Lowest original-array index among slots an earlier incoming point in this
 * batch has already claimed whose CURRENT (overwritten) value matches `beat`.
 *
 * `claims` is bounded by the incoming batch size, not by the lane's point
 * count, so this linear scan does not reintroduce the O(n) cost the binary
 * search above replaces — it is the same complexity trade the `pending` scan
 * below already makes for incoming-vs-incoming collisions.
 */
function findClaimedMatchIndex(
    claims: ReadonlyMap<number, AutomationPoint>,
    beat: number,
    mergeEpsilon: number
): number {
    let best = -1;
    for (const [index, claimedPoint] of claims) {
        if (Math.abs(claimedPoint.beat - beat) >= mergeEpsilon) {
            continue;
        }
        if (best === -1 || index < best) {
            best = index;
        }
    }
    return best;
}

/**
 * Merge incoming points into an existing lane while carrying each output
 * point's original-slot provenance. `null` means the batch changed nothing.
 *
 * An incoming point that claims an existing slot inherits that slot's origin;
 * an incoming-only point has no origin. This is the same claim/pending order
 * as {@link mergeAutomationPointBatch}, with origins kept aligned through the
 * final beat sort. An existing index named in `protectedIndices` is never a
 * claim target: an incoming point that would collide with it becomes a new
 * tied point after it instead of overwriting it.
 */
export function mergeAutomationPointBatchWithOrigins(
    existing: readonly AutomationPoint[],
    existingOrigins: readonly (number | null)[],
    incoming: readonly AutomationPoint[],
    options: { mergeEpsilon: number; protectedIndices?: ReadonlySet<number> }
): { points: AutomationPoint[]; origins: Array<number | null> } | null {
    // Two small pools track this batch's own effect on the merge, each bounded
    // by the incoming batch size rather than by the lane's point count:
    //  - `claims`: existing-array slots an incoming point has already
    //    overwritten, keyed by their ORIGINAL index so a later point matching
    //    that slot keeps the same priority relative to every other existing
    //    point that the old lowest-index-first scan gave it once `existing`
    //    was sorted.
    //  - `pending`: incoming points that matched neither the existing set nor
    //    a claim.
    // A later incoming point can collide with EITHER pool: a claimed slot (a
    // chain of near-identical incoming points must still collapse onto one
    // output point) or a pending point. Without matching against `claims`, an
    // epsilon-chain could dodge the original existing beat by a hair while
    // staying within `mergeEpsilon` of each other, and emit a near-duplicate.
    const claims = new Map<number, AutomationPoint>();
    const pending: AutomationPoint[] = [];
    const mergeEpsilon = options.mergeEpsilon;

    for (const point of incoming) {
        const claimedIndex = findClaimedMatchIndex(claims, point.beat, mergeEpsilon);
        const unclaimedIndex = findLeftmostUnclaimedIndex(existing, claims, point.beat, options);

        let targetIndex: number;
        if (claimedIndex !== -1 && unclaimedIndex !== -1) {
            targetIndex = Math.min(claimedIndex, unclaimedIndex);
        } else if (claimedIndex !== -1) {
            targetIndex = claimedIndex;
        } else {
            targetIndex = unclaimedIndex;
        }

        if (targetIndex !== -1) {
            claims.set(targetIndex, point);
            continue;
        }

        const pendingIndex = pending.findIndex((pt) => Math.abs(pt.beat - point.beat) < mergeEpsilon);
        if (pendingIndex >= 0) {
            pending[pendingIndex] = point;
        } else {
            pending.push(point);
        }
    }

    if (claims.size === 0 && pending.length === 0) {
        return null;
    }

    const merged = existing.map((point, index) => claims.get(index) ?? point);
    const origins: Array<number | null> = [...existingOrigins];
    for (let index = 0; index < pending.length; index += 1) {
        origins.push(null);
    }
    merged.push(...pending);

    const order = merged.map((_, index) => index);
    order.sort((left, right) => merged[left]!.beat - merged[right]!.beat);
    return {
        points: order.map((index) => merged[index]!),
        origins: order.map((index) => origins[index]!),
    };
}

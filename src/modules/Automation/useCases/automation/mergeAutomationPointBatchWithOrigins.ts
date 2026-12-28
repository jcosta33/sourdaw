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
        const middlePoint = sorted[mid];
        if (middlePoint === undefined) {
            return -1;
        }
        if (middlePoint.beat <= beat - mergeEpsilon) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    let index = lo;
    while (index < sorted.length) {
        const candidate = sorted[index];
        if (candidate === undefined || candidate.beat >= beat + mergeEpsilon) {
            break;
        }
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

function selectTargetIndex(claimedIndex: number, unclaimedIndex: number): number {
    if (claimedIndex !== -1 && unclaimedIndex !== -1) {
        return Math.min(claimedIndex, unclaimedIndex);
    }
    if (claimedIndex !== -1) {
        return claimedIndex;
    }
    return unclaimedIndex;
}

type MergeEntriesInput<Origin> = {
    existing: readonly AutomationPoint[];
    existingOrigins: readonly Origin[];
    claims: ReadonlyMap<number, AutomationPoint>;
    claimOrigins: ReadonlyMap<number, Origin>;
    pending: ReadonlyArray<{ point: AutomationPoint; origin: Origin }>;
};

function orderMergedEntries<Origin>({
    existing,
    existingOrigins,
    claims,
    claimOrigins,
    pending,
}: MergeEntriesInput<Origin>): Array<{ point: AutomationPoint; origin: Origin }> {
    const entries: Array<{ point: AutomationPoint; origin: Origin }> = [];
    for (const [index, point] of existing.entries()) {
        const origin = claimOrigins.get(index) ?? existingOrigins[index];
        if (origin === undefined) {
            throw new Error('merge origin missing for existing point');
        }
        entries.push({ point: claims.get(index) ?? point, origin });
    }
    entries.push(...pending);
    entries.sort((left, right) => left.point.beat - right.point.beat);
    return entries;
}

/**
 * Merge incoming points into an existing lane while carrying each point's
 * provenance. This is the same claim/pending order as
 * {@link mergeAutomationPointBatch}, with origins kept aligned through the
 * final beat sort.
 *
 * For every incoming point, `incomingOrigin` receives the origin of the
 * existing slot it actually claimed, or `undefined` when the point is new.
 * `incomingTargets` records that claimed existing index (or `null`) for each
 * incoming point in input order. An existing index named in `protectedIndices`
 * is never a claim target: an incoming point that would collide with it becomes
 * a new tied point after it instead of overwriting it.
 */
export function mergeAutomationPointBatchWithOrigins<Origin>(
    existing: readonly AutomationPoint[],
    existingOrigins: readonly Origin[],
    incoming: readonly AutomationPoint[],
    options: {
        mergeEpsilon: number;
        protectedIndices?: ReadonlySet<number>;
        incomingOrigin: (claimedOrigin: Origin | undefined, incomingIndex: number) => Origin;
    }
): { points: AutomationPoint[]; origins: Origin[]; incomingTargets: Array<number | null> } | null {
    if (existingOrigins.length !== existing.length) {
        throw new Error('merge origins must align with existing points');
    }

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
    const claimOrigins = new Map<number, Origin>();
    const pending: Array<{ point: AutomationPoint; origin: Origin }> = [];
    const incomingTargets: Array<number | null> = incoming.map(() => null);
    const mergeEpsilon = options.mergeEpsilon;

    for (const [incomingIndex, point] of incoming.entries()) {
        const claimedIndex = findClaimedMatchIndex(claims, point.beat, mergeEpsilon);
        const unclaimedIndex = findLeftmostUnclaimedIndex(existing, claims, point.beat, options);
        const targetIndex = selectTargetIndex(claimedIndex, unclaimedIndex);

        if (targetIndex !== -1) {
            const claimedOrigin = claimOrigins.get(targetIndex) ?? existingOrigins[targetIndex];
            claims.set(targetIndex, point);
            claimOrigins.set(targetIndex, options.incomingOrigin(claimedOrigin, incomingIndex));
            incomingTargets[incomingIndex] = targetIndex;
            continue;
        }

        const origin = options.incomingOrigin(undefined, incomingIndex);
        const pendingIndex = pending.findIndex(
            (candidate) => Math.abs(candidate.point.beat - point.beat) < mergeEpsilon
        );
        if (pendingIndex >= 0) {
            pending[pendingIndex] = { point, origin };
        } else {
            pending.push({ point, origin });
        }
    }

    if (claims.size === 0 && pending.length === 0) {
        return null;
    }

    const entries = orderMergedEntries({ existing, existingOrigins, claims, claimOrigins, pending });
    return {
        points: entries.map((entry) => entry.point),
        origins: entries.map((entry) => entry.origin),
        incomingTargets,
    };
}

/**
 * Why a control of an engine has no effect on the sound now, each null while it has one. Read from `fm.rs`
 * and `additive.rs`.
 */
import { engineCount } from '../../models/FermenterEngineCount';
import { engineSelector } from '../../models/FermenterEngineSelector';
import { FM_ALGORITHM_NAMES } from '../../models/FermenterPatch';

/** The algorithm whose four operators are all carriers, with no route between them. */
const UNROUTED_ALGORITHM = 3;
const MAX_PARTIALS = 64;

export function fmDepthReason(algorithm: number): string | null {
    if (engineSelector(algorithm, FM_ALGORITHM_NAMES.length - 1) !== UNROUTED_ALGORITHM) {
        return null;
    }
    return 'Depth has no effect when no operator modulates another.';
}

/** The number of partials the engine plays for a stored count. */
export const playedPartials = (partials: number): number => engineCount(partials, MAX_PARTIALS);

export function additiveTiltReason(partials: number): string | null {
    // The tilt follows `log2(number - 1)`, which leaves the first two partials at their plain level.
    return playedPartials(partials) < 3 ? 'Tilt needs at least 3 partials.' : null;
}

export function additiveOddReason(partials: number): string | null {
    // Odd turns the even partials down, and the first of them is the second partial.
    return playedPartials(partials) < 2 ? 'Odd needs at least 2 partials.' : null;
}

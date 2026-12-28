import { digest } from '#/utils/canonicalDigest';

import { type VibeRunValueChoiceTier } from '../models/VibeRunPlan';

/**
 * The one plan digest, planner and stored-plan reader alike. Optional planning fields are bound
 * only when present so plans stored before they existed keep the digest they were written with.
 */
export function digestScheduledVibeRunPlan(input: {
    briefRevision: number;
    batches: unknown;
    initialDigest: string;
    valueChoiceTier?: VibeRunValueChoiceTier;
    unmatchedQualities?: readonly string[];
}): string {
    const { valueChoiceTier, unmatchedQualities, ...base } = input;
    const extras: { valueChoiceTier?: VibeRunValueChoiceTier; unmatchedQualities?: readonly string[] } = {};
    if (valueChoiceTier !== undefined) {
        extras.valueChoiceTier = valueChoiceTier;
    }
    if (unmatchedQualities !== undefined) {
        extras.unmatchedQualities = unmatchedQualities;
    }
    return Object.keys(extras).length === 0 ? digest(base) : digest({ ...base, ...extras });
}

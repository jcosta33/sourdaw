import type { ManifestLegatoTransition, ManifestZone } from './sampleManifest';

// ---------------------------------------------------------------------------
// LOD configuration
// ---------------------------------------------------------------------------

export type SampleLodConfig = {
    /** Maximum mic positions to load (0 = all). */
    maxMics: number;
    /** Maximum round-robin groups (0 = all). */
    maxRoundRobins: number;
};

export const WEB_LOD: SampleLodConfig = {
    maxMics: 2,
    maxRoundRobins: 3,
};

/** Whether a load plays a recorded slur: one tagged for a microphone needs that microphone to have notes. */
export function isTransitionPlayable(
    { micId }: ManifestLegatoTransition,
    playableMicIds: ReadonlySet<number>
): boolean {
    return micId === undefined || playableMicIds.has(micId);
}

/** Whether a load at this level of detail keeps the zone. */
export function isZoneWithinLod({ micId, rrPos }: ManifestZone, { maxMics, maxRoundRobins }: SampleLodConfig): boolean {
    if (maxMics > 0 && micId >= maxMics) {
        return false;
    }
    return maxRoundRobins <= 0 || rrPos < maxRoundRobins;
}
